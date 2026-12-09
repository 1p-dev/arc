/**
 * Runtime seam for software callers presenting exchanged platform tokens (D-1126, T-b491e53fd0ad).
 *
 * The hosting operator extension (`player-one-cloud`) registers one checker through
 * `player-one/plugin-sdk/host-apps` (`registerPlatformCallerChecker`). Self-hosted installations
 * register none, so exchanged tokens are refused exactly as before.
 *
 * Three invariants enforced here before and around the checker:
 * 1. Manage calls (admin, approvals, pairing) and any method or HTTP route in no tier are refused
 *    with `manage-is-a-persons` BEFORE the checker is called. The operator write-scope default
 *    never applies to software callers.
 * 2. An unreachable or throwing checker answers `503 access-unavailable` with `Retry-After` /
 *    `retryAfterMs` — never an allow, never a cached yes.
 * 3. Tokens are never logged, echoed in errors, or stored as readable properties on client state.
 */

import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  APP_REFUSED_PARAMS,
  APP_STAMPED_PARAMS,
  type AppParamRule,
  type AppRefusedParam,
} from "../apps/permissions/index.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  mergeSessionEntry,
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  updateSessionStoreKeys,
  type SessionEntry,
} from "../config/sessions.js";
import {
  consumeOutsideAgentTurnBudget,
  peekOutsideAgentTurnBudget,
  type OutsideAgentTurnBudgetResult,
} from "../infra/outside-turn-limit.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type {
  PlatformCallerCheckInput,
  PlatformCallerCheckResult,
  PlatformCallerChecker,
  PlatformCallerCheckerRegisterResult,
  PlatformCallerRefusalCode,
  PlatformCallerTier,
} from "../plugins/host-apps-bridge.js";
import { buildAgentMainSessionKey, normalizeMainKey, parseAgentSessionKey } from "../routing/session-key.js";
import { wrapExternalContent } from "../security/external-content.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { type HttpApiSourceChannel, sanitizeHttpApiAppName } from "../sessions/remote-author.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { sendJson } from "./http-common.js";
import { READ_SCOPE, WRITE_SCOPE, resolveRequiredOperatorScopeForMethod, type OperatorScope } from "./method-scopes.js";
import { platformTokenDeadlineMs } from "./platform-token.js";
import { ConnectErrorDetailCodes } from "./protocol/connect-error-details.js";
import { ErrorCodes, errorShape, type ErrorShape } from "./protocol/index.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
} from "./session-utils.js";

const log = createSubsystemLogger("gateway/platform-caller");

export const MANAGE_IS_A_PERSONS_CODE = "manage-is-a-persons" as const;
export const MANAGE_IS_A_PERSONS_MESSAGE =
  "Managing an installation is kept for a person. Software may see and use it, not manage it.";
export const ACCESS_UNAVAILABLE_CODE = "access-unavailable" as const;
export const CHECK_FAILED_CODE = "check-failed" as const;
export const CHECK_FAILED_MESSAGE = "The access check could not be made.";
export const PLATFORM_TOKEN_INVALID_REASON = "platform-token-invalid" as const;
export const PLATFORM_TOKEN_INVALID_MESSAGE = "This platform token isn't valid for this installation.";
export const DEFAULT_UNAVAILABLE_RETRY_AFTER_MS = 5_000;
/** Source channel stamped on WS turns and queued rows initiated by a software platform caller. */
export const PLATFORM_CALLER_SOURCE_CHANNEL = "platform-caller" as const;
/**
 * Uniform refusal message for every software session-read denial — identical whether the session
 * is missing, outside `agent:<id>:software:*`, operator-owned, or started by another software actor,
 * so reads never act as a session-existence oracle (D-1126).
 */
export const PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE =
  "Software callers may only read sessions they started." as const;

/** Maximum character length accepted for an actor subject returned by a checker. */
const MAX_ACTOR_CHARS = 256;
/** `setTimeout` caps delays at signed 32-bit ms; longer deadlines re-arm in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Compact JWS shape (`header.payload.signature`, three non-empty base64url segments). */
const COMPACT_JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set<PlatformCallerRefusalCode>([
  "invalid_token",
  "manage-is-a-persons",
  "no-access",
  "view-only",
  "check-failed",
]);

export type RegisteredPlatformCallerChecker = {
  readonly pluginId: string;
  readonly checker: PlatformCallerChecker;
};

type CheckerState = {
  entry: RegisteredPlatformCallerChecker | undefined;
};

const CHECKER_STATE_KEY = Symbol.for("player-one.gateway.platform-caller-checker");

const checkerState = resolveGlobalSingleton<CheckerState>(CHECKER_STATE_KEY, () => ({ entry: undefined }));

/** Register the single active platform caller checker for an already-verified operator extension. */
export function registerPlatformCallerCheckerFor(
  pluginId: string,
  checker: PlatformCallerChecker,
): PlatformCallerCheckerRegisterResult {
  if (!checker || typeof checker !== "object" || typeof checker.check !== "function") {
    return {
      ok: false,
      code: "invalid_params",
      message: "checker must be an object with a check(input) function.",
    };
  }
  if (checkerState.entry) {
    return {
      ok: false,
      code: "already_registered",
      message: `A platform caller checker is already registered by "${checkerState.entry.pluginId}".`,
    };
  }
  const entry: RegisteredPlatformCallerChecker = { pluginId, checker };
  checkerState.entry = entry;
  log.info(`evt=platform-caller-checker-registered plugin=${pluginId}`);
  return {
    ok: true,
    unregister: () => {
      if (checkerState.entry === entry) {
        checkerState.entry = undefined;
        log.info(`evt=platform-caller-checker-unregistered plugin=${pluginId}`);
      }
    },
  };
}

/** The active registered platform caller checker, or `undefined` on self-hosted gateways. */
export function getPlatformCallerChecker(): RegisteredPlatformCallerChecker | undefined {
  return checkerState.entry;
}

/** Clear the process checker singleton. For unit tests only. */
export function clearPlatformCallerCheckerForTest(): void {
  checkerState.entry = undefined;
}

/** True when `token` has the three-segment compact JWS syntax of a platform JWT. */
export function looksLikePlatformJwt(token: string | undefined): token is string {
  return typeof token === "string" && token.length <= 16_384 && COMPACT_JWT_RE.test(token);
}

/**
 * Explicit allow-list of `WRITE_SCOPE` gateway methods reachable by software callers with Use (D-1126).
 *
 * Every other `WRITE_SCOPE` method in `method-scopes.ts` (including pools, operator config, onboarding,
 * webhooks, providers, memory accounts, agent deletion, gateway restart, etc.) is refused with
 * `manage-is-a-persons` BEFORE the registered checker is called. New WRITE methods default to refused
 * until explicitly reviewed and added here.
 */
export const PLATFORM_CALLER_WRITE_METHODS: ReadonlySet<string> = new Set([
  // Start an agent turn as a non-owner `"api"` caller (platform-caller-seam.md).
  "agent",
  // Wait for completion of an agent turn started via `agent`.
  "agent.wait",
  // Abort an in-flight chat turn in a session.
  "chat.abort",
  // Send a chat message as a non-owner `"api"` caller (platform-caller-seam.md).
  "chat.send",
  // Abort an in-flight turn in a session (companion to `sessions.send`).
  "sessions.abort",
  // Send into a session via `chat.send` with non-owner `"api"` provenance (platform-caller-seam.md).
  "sessions.send",
  // Enqueue a wake system event stamped `origin: "api"` and rendered `System (untrusted):` (platform-caller-seam.md).
  "wake",
]);

/**
 * Gateway methods refused to software callers by name BEFORE the registered checker is called.
 *
 * - Push registrations & incoming calls (`push.*`): act on the calling connection's paired phone
 *   or send device pushes; software has no paired device.
 * - Paired-node execution (`node.invoke`, `node.pending.enqueue`): drive the operator's paired
 *   computers; software "Use" does not run commands on paired machines.
 * - Belt-and-braces device/node/approval methods (also unreachable via operator role / approvals scope):
 *   `node.invoke.result`, `node.event`, `node.pending.drain`, `node.pending.pull`, `node.pending.ack`,
 *   `node.unpair.self`, and `exec.approval.*`.
 * - Diagnostic/debug methods (`debug.*` prefix, enforced in `isPlatformCallerRefusedMethod`): kept off
 *   software across every tier (including `debug.session.read` at READ tier).
 */
export const PLATFORM_CALLER_REFUSED_METHODS: ReadonlySet<string> = new Set([
  "push.register",
  "push.unregister",
  "push.selfTest",
  "push.test",
  "push.declineCall",
  "node.invoke",
  "node.pending.enqueue",
  "node.invoke.result",
  "node.event",
  "node.pending.drain",
  "node.pending.pull",
  "node.pending.ack",
  "node.unpair.self",
  "exec.approval.list",
  "exec.approval.request",
  "exec.approval.waitDecision",
  "exec.approval.resolve",
]);

/** True when a WS method is refused to software callers by name or prefix before calling the checker. */
export function isPlatformCallerRefusedMethod(method: string): boolean {
  return (
    PLATFORM_CALLER_REFUSED_METHODS.has(method) || method.startsWith("exec.approval.") || method.startsWith("debug.")
  );
}

/**
 * Map a `method-scopes.ts` scope to the platform caller tier, or `null` when software is refused.
 * Never falls back to `write` for unclassified methods or routes.
 */
export function resolvePlatformCallerTier(scope: OperatorScope | undefined): PlatformCallerTier | null {
  if (scope === READ_SCOPE) {
    return "read";
  }
  if (scope === WRITE_SCOPE) {
    return "write";
  }
  return null;
}

/**
 * Exhaustive software-caller policy for every `READ_SCOPE` WS method in `method-scopes.ts` (D-1126).
 *
 * Software sees installation state and its own conversations only:
 * - `"keep"`: installation state carrying no conversation content.
 * - `"own-session"`: session-bound read/subscription; every named session key must already exist in
 *   `agent:<id>:software:*` with `messageOrigin: "api"` and `startedBy: "software:<actor>"`
 *   (enforced centrally in `handleGatewayRequest` via `platformCallerReadRefusal`).
 * - `"refuse"`: cross-session, operator-conversation, transcript-adjacent, or private-content read;
 *   refused `manage-is-a-persons` BEFORE the registered checker is called.
 *
 * Any future `READ_SCOPE` method absent from this table defaults to refused (fail-closed) and fails
 * the exhaustive table test in `platform-caller.history-reads.test.ts`.
 */
export type PlatformCallerReadMethodRule =
  | { readonly decision: "keep" }
  | {
      readonly decision: "own-session";
      /** String session-key parameter names checked on this method. */
      readonly sessionKeyParams?: readonly string[];
      /** Array session-key parameter names checked on this method. */
      readonly sessionKeyArrayParams?: readonly string[];
      /** Parameter names refused to software callers on this method (e.g. non-key lookup params). */
      readonly refusedParams?: readonly string[];
    }
  | { readonly decision: "refuse" };

const KEEP_READ: PlatformCallerReadMethodRule = { decision: "keep" };
const REFUSE_READ: PlatformCallerReadMethodRule = { decision: "refuse" };

export const PLATFORM_CALLER_READ_METHOD_POLICY: Readonly<Record<string, PlatformCallerReadMethodRule>> = {
  // --- Installation state (no conversation content): KEEP ---
  "agent.examplePrompts": KEEP_READ,
  "agent.identity.get": KEEP_READ,
  "agents.list": KEEP_READ,
  "apikeys.list": KEEP_READ,
  "backup.export.counts": KEEP_READ,
  "backup.export.list": KEEP_READ,
  "backup.export.status": KEEP_READ,
  "backup.import.status": KEEP_READ,
  "backup.move.availability": KEEP_READ,
  "backup.move.status": KEEP_READ,
  "backup.pull.status": KEEP_READ,
  "channels.ingress.check": KEEP_READ,
  "channels.status": KEEP_READ,
  "chatMeaning.status": KEEP_READ,
  "config.schema.lookup": KEEP_READ,
  "connections.catalogue": KEEP_READ,
  "connections.list": KEEP_READ,
  "connections.requirements": KEEP_READ,
  "connections.status": KEEP_READ,
  "cooldowns.list": KEEP_READ,
  "cron.status": KEEP_READ,
  "endpoints.list": KEEP_READ,
  "fold_sources.list": KEEP_READ,
  "gateway.identity.get": KEEP_READ,
  "harnesses.pool.get": KEEP_READ,
  health: KEEP_READ,
  "instance.overview": KEEP_READ,
  "instructions.limits": KEEP_READ,
  "maintenance.tasks.list": KEEP_READ,
  "memory_accounts.copy_status": KEEP_READ,
  "memory_accounts.list": KEEP_READ,
  "memory_systems.global_access_get": KEEP_READ,
  "models.get": KEEP_READ,
  "models.list": KEEP_READ,
  "models.news": KEEP_READ,
  "models.purposes": KEEP_READ,
  "models.rankingSources": KEEP_READ,
  "node.describe": KEEP_READ,
  "node.list": KEEP_READ,
  "notifications.channels.list": KEEP_READ,
  "platform.upgrade.status": KEEP_READ,
  "pools.list": KEEP_READ,
  "project.get": KEEP_READ,
  "project.list": KEEP_READ,
  "providers.available": KEEP_READ,
  "providers.discover": KEEP_READ,
  "providers.get": KEEP_READ,
  "providers.health": KEEP_READ,
  "providers.list": KEEP_READ,
  "providers.test": KEEP_READ,
  "providers.usedFor": KEEP_READ,
  "routing.flagships": KEEP_READ,
  "routing.get": KEEP_READ,
  "routing.profiles.list": KEEP_READ,
  "routing.providers": KEEP_READ,
  "routing.test": KEEP_READ,
  "sessions.cache_status": KEEP_READ,
  // Subscribes the connection to session-change events; delivery is fenced in `server-broadcast.ts`
  // (`platformCallerHearsEvent`) so software receives `sessions.changed` / `session.tool` only for
  // its own software-started sessions.
  "sessions.subscribe": KEEP_READ,
  "sessions.unsubscribe": KEEP_READ,
  "signedRequests.status": KEEP_READ,
  "skills.status": KEEP_READ,
  status: KEEP_READ,
  "system-presence": KEEP_READ,
  "system.queues.status": KEEP_READ,
  // `topProcesses[].owner` and `execReservations[].owner` are redacted for software callers.
  "system.resources.events": KEEP_READ,
  "system.resources.history": KEEP_READ,
  "system.resources.status": KEEP_READ,
  "talk.config": KEEP_READ,
  "teams.get": KEEP_READ,
  "teams.list": KEEP_READ,
  "tools.catalog": KEEP_READ,
  "tts.providers": KEEP_READ,
  "tts.status": KEEP_READ,
  "usage.apiKeys": KEEP_READ,
  "usage.clients": KEEP_READ,
  "usage.cost": KEEP_READ,
  "usage.status": KEEP_READ,
  "usage.summary": KEEP_READ,
  "voice.models": KEEP_READ,
  "voicewake.get": KEEP_READ,

  // --- Own-session reads/subscriptions: OWN-SESSION ---
  "chat.activity": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "chat.deliveryStatus": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "chat.history": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "chat.history.page": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "chat.reports.list": {
    decision: "own-session",
    sessionKeyParams: ["sessionKey"],
    refusedParams: ["cursor", "limit"],
  },
  "cron.callbacks": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "panels.get": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "pins.list": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "routing.session.get": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "session_group.get": { decision: "own-session", sessionKeyParams: ["key"] },
  "session_team.get": { decision: "own-session", sessionKeyParams: ["sessionKey", "key"] },
  "session_team.tree": { decision: "own-session", sessionKeyParams: ["rootKey", "sessionKey", "key"] },
  "sessions.compaction.get": { decision: "own-session", sessionKeyParams: ["key"] },
  "sessions.get": { decision: "own-session", sessionKeyParams: ["key", "sessionKey"] },
  "sessions.messages.open": { decision: "own-session", sessionKeyParams: ["key"] },
  "sessions.messages.subscribe": { decision: "own-session", sessionKeyParams: ["key"] },
  "sessions.messages.unsubscribe": { decision: "own-session", sessionKeyParams: ["key"] },
  "sessions.preview": { decision: "own-session", sessionKeyArrayParams: ["keys"] },
  "sessions.resolve": {
    decision: "own-session",
    sessionKeyParams: ["key"],
    refusedParams: ["sessionId", "label", "spawnedBy", "includeGlobal", "includeUnknown"],
  },
  "sessions.usage.logs": { decision: "own-session", sessionKeyParams: ["key"] },
  "sessions.usage.timeseries": { decision: "own-session", sessionKeyParams: ["key"] },
  "ui.cards.get": { decision: "own-session", sessionKeyParams: ["sessionKey"] },
  "ui.cards.list": { decision: "own-session", sessionKeyParams: ["sessionKey"] },

  // --- Cross-session / operator conversation / log / memory / share / arc / config / debug reads: REFUSE ---
  "agents.files.get": REFUSE_READ,
  "agents.files.list": REFUSE_READ,
  "arc.records.list": REFUSE_READ,
  "arc.target": REFUSE_READ,
  "arc.tree": REFUSE_READ,
  "arc.waiting": REFUSE_READ,
  "auth.renew": REFUSE_READ,
  "backup.audit.list": REFUSE_READ,
  "backup.export.notes": REFUSE_READ,
  "backup.import.items": REFUSE_READ,
  "channels.inbound.get": REFUSE_READ,
  "config.get": REFUSE_READ,
  "context_connections.entity_projects": REFUSE_READ,
  "context_connections.inspect": REFUSE_READ,
  "context_connections.preview": REFUSE_READ,
  "cron.list": REFUSE_READ,
  "cron.runs": REFUSE_READ,
  "debug.eventloop": REFUSE_READ,
  "debug.forge_search": REFUSE_READ,
  "debug.meminfo": REFUSE_READ,
  "debug.session.list": REFUSE_READ,
  "debug.session.read": REFUSE_READ,
  "debug.session.tokenUsage": REFUSE_READ,
  "engram.coordinator.status": REFUSE_READ,
  "engram.queue.list": REFUSE_READ,
  "engram.runs.list": REFUSE_READ,
  "inbox.read": REFUSE_READ,
  "instructions.get": REFUSE_READ,
  "journal.query": REFUSE_READ,
  "last-sentry": REFUSE_READ,
  "locks.status": REFUSE_READ,
  "logs.tail": REFUSE_READ,
  "project.links.list": REFUSE_READ,
  "project.members.list": REFUSE_READ,
  "project.membership.get": REFUSE_READ,
  "sessions.active": REFUSE_READ,
  "sessions.list": REFUSE_READ,
  "sessions.usage": REFUSE_READ,
  "shares.get": REFUSE_READ,
  "shares.list": REFUSE_READ,
  "shares.readonly.signin": REFUSE_READ,
  "shares.requests.list": REFUSE_READ,
  "shares.sends.list": REFUSE_READ,
  "sidebar.chats.list": REFUSE_READ,
  "skills.notes": REFUSE_READ,
  "ui.prefs.get": REFUSE_READ,
  "usage.log": REFUSE_READ,
};

/**
 * Exhaustive software-caller policy for every gateway WebSocket broadcast event (D-1126).
 *
 * - `"keep"`: installation/ambient event carrying no conversation content.
 * - `"own-session"`: session-bound event delivered ONLY when `payload.sessionKey` names an existing
 *   session started by this software actor (`checkPlatformCallerSessionReadAccess`).
 * - `"fence"`: operator/conversation/private/manage event always withheld from software callers.
 *
 * Any event absent from this table is withheld by default (fail-closed) and fails the exhaustive
 * event table test in `platform-caller.history-reads.test.ts`.
 */
export type PlatformCallerEventDecision = "keep" | "own-session" | "fence";

export const PLATFORM_CALLER_EVENT_POLICY: Readonly<Record<string, PlatformCallerEventDecision>> = {
  // --- Ambient & non-content installation events: KEEP ---
  "connect.challenge": "keep",
  "cooldowns.changed": "keep",
  health: "keep",
  "instance.overview.changed": "keep",
  "platform.upgrade.changed": "keep",
  presence: "keep",
  shutdown: "keep",
  "system.resources.posture": "keep",
  // `snapshot.topProcesses[].owner` is redacted for software callers in `server-broadcast.ts`.
  "system.resources.pressure": "keep",
  "teams.changed": "keep",
  tick: "keep",
  "update.available": "keep",

  // --- Session-bound events: OWN-SESSION ---
  agent: "own-session",
  chat: "own-session",
  "chat.side_result": "own-session",
  "panels.changed": "own-session",
  "session.message": "own-session",
  "session.participants.changed": "own-session",
  "session.tool": "own-session",
  "sessions.changed": "own-session",
  "ui.cards.changed": "own-session",

  // --- Operator / conversation-adjacent / private / manage events: FENCE ---
  "apikeys.changed": "fence",
  "apps.changed": "fence",
  "arc.changed": "fence",
  "config.changed": "fence",
  "contacts.changed": "fence",
  "contacts.modes.changed": "fence",
  cron: "fence",
  "device.pair.requested": "fence",
  "device.pair.resolved": "fence",
  "engram.coordinator.updated": "fence",
  "exec.approval.requested": "fence",
  "exec.approval.resolved": "fence",
  "node.invoke.request": "fence",
  "node.pair.requested": "fence",
  "node.pair.resolved": "fence",
  "notification.web.alert": "fence",
  "projects.updated": "fence",
  "routing.event": "fence",
  sentry: "fence",
  "shares.changed": "fence",
  "talk.mode": "fence",
  "ui.prefs.updated": "fence",
  "voice.config.changed": "fence",
  "voice.dictation.event": "fence",
  "voicewake.changed": "fence",
};

/**
 * Resolve the platform caller tier for one WS method, or `null` when refused before the checker.
 *
 * - Methods on `PLATFORM_CALLER_REFUSED_METHODS` or matching `exec.approval.*` / `debug.*` are always refused.
 * - `READ_SCOPE` methods map to `"read"` ONLY when `PLATFORM_CALLER_READ_METHOD_POLICY[method]` is
 *   `"keep"` or `"own-session"`; `"refuse"` and unclassified READ methods return `null`.
 * - `WRITE_SCOPE` methods map to `"write"` ONLY when explicitly listed in `PLATFORM_CALLER_WRITE_METHODS`.
 * - Manage scopes (`ADMIN_SCOPE`, `APPROVALS_SCOPE`, `PAIRING_SCOPE`), node-only methods, and unclassified
 *   methods always return `null`.
 */
export function resolvePlatformCallerMethodTier(method: string): PlatformCallerTier | null {
  if (isPlatformCallerRefusedMethod(method)) {
    return null;
  }
  const scope = resolveRequiredOperatorScopeForMethod(method);
  if (scope === READ_SCOPE) {
    const rule = Object.hasOwn(PLATFORM_CALLER_READ_METHOD_POLICY, method)
      ? PLATFORM_CALLER_READ_METHOD_POLICY[method]
      : undefined;
    if (!rule || rule.decision === "refuse") {
      return null;
    }
    return "read";
  }
  if (scope === WRITE_SCOPE) {
    return PLATFORM_CALLER_WRITE_METHODS.has(method) ? "write" : null;
  }
  return null;
}

export type NormalizedPlatformCallerOutcome =
  | { outcome: "allow"; actor: string; expiresAtMs: number }
  | { outcome: "refuse"; code: PlatformCallerRefusalCode; message: string }
  | { outcome: "unavailable"; retryAfterMs: number; retryAfterSeconds: number; message: string };

function unavailableOutcome(retryAfterMsRaw: unknown, messageRaw?: unknown): NormalizedPlatformCallerOutcome {
  const retryAfterMs =
    typeof retryAfterMsRaw === "number" && Number.isFinite(retryAfterMsRaw) && retryAfterMsRaw > 0
      ? Math.max(1_000, Math.round(retryAfterMsRaw))
      : DEFAULT_UNAVAILABLE_RETRY_AFTER_MS;
  const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const message =
    typeof messageRaw === "string" && messageRaw.trim().length > 0
      ? messageRaw.trim()
      : `The platform couldn't be asked just now. Try again in ${retryAfterSeconds} seconds.`;
  return { outcome: "unavailable", retryAfterMs, retryAfterSeconds, message };
}

function checkFailedOutcome(reason: string, target: string): NormalizedPlatformCallerOutcome {
  log.error(`evt=platform-caller-check-failed reason=${reason} target=${target}`);
  return { outcome: "refuse", code: CHECK_FAILED_CODE, message: CHECK_FAILED_MESSAGE };
}

function describeInputTarget(input: PlatformCallerCheckInput): string {
  return input.transport === "ws" ? `ws:${input.method}` : `http:${input.route}`;
}

/**
 * Invoke the registered checker for one call and normalize its answer fail-closed.
 * Never caches, never logs the token, and turns unexpected exceptions into retryable `unavailable`.
 */
export async function runPlatformCallerCheck(
  checker: PlatformCallerChecker,
  input: PlatformCallerCheckInput,
): Promise<NormalizedPlatformCallerOutcome> {
  const target = describeInputTarget(input);
  let raw: PlatformCallerCheckResult;
  try {
    raw = await checker.check(input);
  } catch (error) {
    // Log only the error class name so no token or upstream detail can ride on the exception message.
    const name = error instanceof Error ? error.name : "Error";
    log.warn(`evt=platform-caller-checker-threw target=${target} tier=${input.tier} error=${name}`);
    return unavailableOutcome(DEFAULT_UNAVAILABLE_RETRY_AFTER_MS);
  }
  if (!raw || typeof raw !== "object") {
    return checkFailedOutcome("non-object-result", target);
  }
  if (raw.outcome === "allow") {
    const actor = typeof raw.actor === "string" ? raw.actor.trim() : "";
    if (!actor || actor.length > MAX_ACTOR_CHARS) {
      return checkFailedOutcome("invalid-actor", target);
    }
    if (typeof raw.expiresAtMs !== "number" || !Number.isFinite(raw.expiresAtMs) || raw.expiresAtMs <= 0) {
      return checkFailedOutcome("invalid-expiresAtMs", target);
    }
    return { outcome: "allow", actor, expiresAtMs: raw.expiresAtMs };
  }
  if (raw.outcome === "refuse") {
    if (typeof raw.code !== "string" || !KNOWN_REFUSAL_CODES.has(raw.code)) {
      return checkFailedOutcome("unknown-refusal-code", target);
    }
    const code = raw.code;
    const message =
      typeof raw.message === "string" && raw.message.trim().length > 0
        ? raw.message.trim()
        : defaultMessageForRefusalCode(code);
    if (code === CHECK_FAILED_CODE) {
      log.error(`evt=platform-caller-check-rejected target=${target} tier=${input.tier}`);
    }
    return { outcome: "refuse", code, message };
  }
  if (raw.outcome === "unavailable") {
    return unavailableOutcome(raw.retryAfterMs, raw.message);
  }
  return checkFailedOutcome("unknown-outcome", target);
}

function defaultMessageForRefusalCode(code: PlatformCallerRefusalCode): string {
  switch (code) {
    case "invalid_token":
      return PLATFORM_TOKEN_INVALID_MESSAGE;
    case "manage-is-a-persons":
      return MANAGE_IS_A_PERSONS_MESSAGE;
    case "no-access":
      return "This software has not been given View on this installation.";
    case "view-only":
      return "This software may see this installation but has not been given Use.";
    case "check-failed":
      return CHECK_FAILED_MESSAGE;
  }
}

export type PlatformCallerHttpError = {
  status: 401 | 403 | 500 | 503;
  code: string;
  type: "authentication_error" | "permission_error" | "api_error" | "service_unavailable";
  message: string;
  retryAfterSeconds?: number;
};

/** Pre-checker HTTP 403 refusal for Manage or unclassified routes. */
export function platformCallerManageHttpError(message = MANAGE_IS_A_PERSONS_MESSAGE): PlatformCallerHttpError {
  return {
    status: 403,
    code: MANAGE_IS_A_PERSONS_CODE,
    type: "permission_error",
    message,
  };
}

/** Convert a non-allow checker outcome into the exact HTTP status, headers, and error body. */
export function platformCallerOutcomeToHttpError(
  outcome: Exclude<NormalizedPlatformCallerOutcome, { outcome: "allow" }>,
): PlatformCallerHttpError {
  if (outcome.outcome === "unavailable") {
    return {
      status: 503,
      code: ACCESS_UNAVAILABLE_CODE,
      type: "service_unavailable",
      message: outcome.message,
      retryAfterSeconds: outcome.retryAfterSeconds,
    };
  }
  switch (outcome.code) {
    case "invalid_token":
      return {
        status: 401,
        code: "invalid_token",
        type: "authentication_error",
        message: outcome.message,
      };
    case "manage-is-a-persons":
    case "no-access":
    case "view-only":
      return {
        status: 403,
        code: outcome.code,
        type: "permission_error",
        message: outcome.message,
      };
    case "check-failed":
      return {
        status: 500,
        code: CHECK_FAILED_CODE,
        type: "api_error",
        message: outcome.message,
      };
  }
}

/** Pre-checker WebSocket error shape for Manage or unclassified methods (or non-operator role). */
export function platformCallerManageWsError(message = MANAGE_IS_A_PERSONS_MESSAGE): ErrorShape {
  return errorShape(ErrorCodes.INVALID_REQUEST, message, {
    details: { code: MANAGE_IS_A_PERSONS_CODE, reason: MANAGE_IS_A_PERSONS_CODE },
    retryable: false,
  });
}

/** Convert a non-allow checker outcome into the exact WebSocket connect or method error shape. */
export function platformCallerOutcomeToWsError(
  outcome: Exclude<NormalizedPlatformCallerOutcome, { outcome: "allow" }>,
  phase: "connect" | "method",
): ErrorShape {
  if (outcome.outcome === "unavailable") {
    return errorShape(ErrorCodes.UNAVAILABLE, outcome.message, {
      retryable: true,
      retryAfterMs: outcome.retryAfterMs,
      details: { code: ACCESS_UNAVAILABLE_CODE, reason: ACCESS_UNAVAILABLE_CODE },
    });
  }
  if (outcome.code === "invalid_token") {
    const code = phase === "connect" ? ConnectErrorDetailCodes.PLATFORM_TOKEN_INVALID : PLATFORM_TOKEN_INVALID_REASON;
    return errorShape(ErrorCodes.INVALID_REQUEST, outcome.message, {
      retryable: false,
      details: { code, reason: PLATFORM_TOKEN_INVALID_REASON },
    });
  }
  if (outcome.code === "check-failed") {
    return errorShape(ErrorCodes.UNAVAILABLE, outcome.message, {
      retryable: false,
      details: { code: CHECK_FAILED_CODE, reason: CHECK_FAILED_CODE },
    });
  }
  return errorShape(ErrorCodes.INVALID_REQUEST, outcome.message, {
    retryable: false,
    details: { code: outcome.code, reason: outcome.code },
  });
}

/**
 * Live WebSocket state for a software caller authenticated through the registered checker.
 * The raw token is held strictly inside a closure (never exposed on the object) and wiped on `end()`.
 */
export type PlatformCallerConnection = {
  /** Verified software actor (`act.sub`, e.g. `product:fold` or `instance:<id>`). */
  readonly actor: string;
  /** Token expiry in epoch milliseconds (`exp * 1000`). */
  expiresAtMs(): number;
  /** Re-check this connection's token for one method frame; refuses Manage/no-tier before calling the checker. */
  checkMethod(method: string): Promise<{ ok: true } | { ok: false; error: ErrorShape }>;
  /** Stop the expiry timer and wipe the closed-over token on socket close. */
  end(): void;
};

export function openPlatformCallerConnection(params: {
  actor: string;
  expiresAtMs: number;
  token: string;
  checker: PlatformCallerChecker;
  onExpired: () => void;
  now?: () => number;
}): PlatformCallerConnection {
  const now = params.now ?? Date.now;
  const expiresAtMs = params.expiresAtMs;
  let heldToken = params.token;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;

  const checkExpiry = () => {
    timer = undefined;
    if (ended) {
      return;
    }
    if (now() >= platformTokenDeadlineMs(expiresAtMs)) {
      ended = true;
      heldToken = "";
      params.onExpired();
      return;
    }
    arm();
  };

  const arm = () => {
    if (timer) {
      clearTimeout(timer);
    }
    const remainingMs = Math.max(0, platformTokenDeadlineMs(expiresAtMs) - now());
    timer = setTimeout(checkExpiry, Math.min(remainingMs, MAX_TIMER_DELAY_MS));
    timer.unref?.();
  };
  arm();

  return {
    actor: params.actor,
    expiresAtMs: () => expiresAtMs,
    async checkMethod(method: string): Promise<{ ok: true } | { ok: false; error: ErrorShape }> {
      // Rule 1: refuse device-bound methods by name, Manage (admin, approvals, pairing), and unclassified
      // methods BEFORE calling the checker.
      const tier = resolvePlatformCallerMethodTier(method);
      if (!tier) {
        return { ok: false, error: platformCallerManageWsError() };
      }
      if (ended || !heldToken || now() >= platformTokenDeadlineMs(expiresAtMs)) {
        return {
          ok: false,
          error: errorShape(ErrorCodes.INVALID_REQUEST, PLATFORM_TOKEN_INVALID_MESSAGE, {
            retryable: false,
            details: { code: PLATFORM_TOKEN_INVALID_REASON, reason: PLATFORM_TOKEN_INVALID_REASON },
          }),
        };
      }
      const outcome = await runPlatformCallerCheck(params.checker, {
        token: heldToken,
        transport: "ws",
        method,
        tier,
      });
      if (outcome.outcome === "allow") {
        return { ok: true };
      }
      return { ok: false, error: platformCallerOutcomeToWsError(outcome, "method") };
    },
    end() {
      ended = true;
      heldToken = "";
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/**
 * Unverified JWT payload pre-filter for device-shaped platform tokens (Sidekick person tokens carry
 * `device_id` and `client_id: "sidekick"`). Never used for trust — only to keep person device tokens
 * off the software-caller checker path so an invalid/expired device token fails on the device path.
 */
export function isDeviceShapedPlatformJwt(token: string): boolean {
  if (!COMPACT_JWT_RE.test(token)) {
    return false;
  }
  const payloadSegment = token.split(".")[1];
  if (!payloadSegment) {
    return false;
  }
  try {
    const decoded = Buffer.from(payloadSegment, "base64url").toString("utf8");
    const payload = JSON.parse(decoded) as Record<string, unknown>;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return false;
    }
    const deviceId = payload.device_id;
    if (typeof deviceId === "string" && deviceId.trim().length > 0) {
      return true;
    }
    return payload.client_id === "sidekick";
  } catch {
    return false;
  }
}

export type PlatformCallerMarkedClient =
  | {
      internal?: {
        platformCaller?: PlatformCallerConnection | null;
      } | null;
    }
  | null
  | undefined;

/** True when this WebSocket connection was authenticated through the software platform-caller seam. */
export function isPlatformCallerClient(client: PlatformCallerMarkedClient): boolean {
  return client?.internal?.platformCaller !== undefined;
}

/**
 * Provenance stamped by the runtime on every WS turn and queued input row started by a software
 * platform caller. Always carries `origin: "api"`, so Frank's one owner flag (`#1081`,
 * `TurnOrigin.origin === "operator"`) is never set for software on any path.
 */
export function platformCallerInputProvenance(): {
  readonly kind: "external_user";
  readonly sourceChannel: typeof PLATFORM_CALLER_SOURCE_CHANNEL;
  readonly origin: "api";
} {
  return {
    kind: "external_user",
    sourceChannel: PLATFORM_CALLER_SOURCE_CHANNEL,
    origin: "api",
  } as const;
}

/**
 * Provenance stamped on `/v1/chat/completions` and `/v1/responses` turns authenticated as a software
 * platform caller. Always stamps `origin: "api"` (never bypassed by `hasActiveVoiceCall`) and names
 * the verified actor as display-only app attribution.
 */
export function resolvePlatformCallerHttpInputProvenance(params: {
  surface: HttpApiSourceChannel;
  actor: string;
}): InputProvenance {
  const appName = sanitizeHttpApiAppName(params.actor);
  return {
    kind: "external_user",
    sourceChannel: params.surface,
    origin: "api",
    ...(appName ? { app: { name: appName } } : {}),
  };
}

/** Whether a turn's provenance allows its text to be parsed as a slash command or inline directive. */
export function platformCallerProvenanceMayCommand(provenance: unknown): boolean {
  const value = provenance as { kind?: unknown; sourceChannel?: unknown } | null | undefined;
  return !(value?.kind === "external_user" && value.sourceChannel === PLATFORM_CALLER_SOURCE_CHANNEL);
}

export type PlatformCallerSenderFields = {
  /** Spread into `resolveSessionOwnerAuthority` / `connectionCarriesOwnerAuthority`. */
  ownerConnection: { fromSoftware?: true };
  /** Spread last into `MsgContext` (`chat.send` -> `auto-reply/command-auth.ts` and `agent-runner.ts`). */
  messageContext: { CommandAuthorized?: false; SessionOwnerAuthority?: undefined; SenderIsSoftware?: true };
  /** Spread into a durable queued turn (`chat.appendMessage` with `startTurn: true`). */
  queuedInput: { inputProvenance?: ReturnType<typeof platformCallerInputProvenance> };
  /** Provenance stamped on a turn the software caller starts now (`agent`, `chat.send`). */
  turnProvenance: InputProvenance | undefined;
  /** Software text is never parsed as a slash command or inline directive. */
  textMayCommand: boolean;
};

/**
 * Non-owner sender fields for a software platform caller (empty / permissive for all other clients).
 * Mirrors `appSenderFields` (`apps/permissions/sender.ts`) so every WS door enforces one rule:
 * software is never the owner, never inherits a session's owner stamp, never runs slash commands,
 * never steers into a running operator turn, and always stamps its turn `origin: "api"`.
 */
export function platformCallerSenderFields(client: PlatformCallerMarkedClient): PlatformCallerSenderFields {
  if (!isPlatformCallerClient(client)) {
    return {
      ownerConnection: {},
      messageContext: {},
      queuedInput: {},
      turnProvenance: undefined,
      textMayCommand: true,
    };
  }
  const provenance = platformCallerInputProvenance();
  return {
    ownerConnection: { fromSoftware: true },
    messageContext: { CommandAuthorized: false, SessionOwnerAuthority: undefined, SenderIsSoftware: true },
    queuedInput: { inputProvenance: provenance },
    turnProvenance: { ...provenance },
    textMayCommand: false,
  };
}

/**
 * Allow-listed keys for an inline software attachment (`ChatAttachment` in `chat-attachments.ts`).
 * Any other key (including `workspaceId`, `path`, `size`, or future reference fields) is refused
 * so software can never pull operator workspace or host files into an outside turn.
 */
export const PLATFORM_CALLER_INLINE_ATTACHMENT_KEYS: ReadonlySet<string> = new Set([
  "type",
  "mimeType",
  "fileName",
  "content",
]);

/**
 * Per-method parameter allow-list for every method on `PLATFORM_CALLER_WRITE_METHODS`.
 *
 * Any parameter present (`value !== undefined`) that is NOT on the method's allow-list is refused
 * with `manage-is-a-persons` before the handler runs, so any parameter added to a method's schema
 * later defaults to refused for software callers until explicitly reviewed and added here.
 */
export const PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS: Readonly<Record<string, ReadonlySet<string>>> = {
  // AgentParamsSchema: inline-only attachments, no routing/account/delivery/provenance/prompt/internalEvent overrides.
  agent: new Set([
    "message",
    "agentId",
    "sessionKey",
    "sessionId",
    "attachments",
    "idempotencyKey",
    "thinking",
    "timeout",
  ]),
  // AgentWaitParamsSchema: run id and wait timeout only.
  "agent.wait": new Set(["runId", "timeoutMs"]),
  // ChatSendParamsSchema: inline-only attachments, no deliver/provenance/prompt/uiResponse overrides.
  "chat.send": new Set(["sessionKey", "message", "attachments", "idempotencyKey", "timeoutMs", "thinking"]),
  // SessionsSendParamsSchema: delegates to chat.send with inline-only attachments (`key` is the schema name).
  "sessions.send": new Set(["key", "message", "thinking", "attachments", "timeoutMs", "idempotencyKey"]),
  // ChatAbortParamsSchema: sessionKey and optional runId only.
  "chat.abort": new Set(["sessionKey", "runId"]),
  // SessionsAbortParamsSchema: `key` (schema name) and optional runId only.
  "sessions.abort": new Set(["key", "runId"]),
  // WakeParamsSchema: mode and text only.
  wake: new Set(["mode", "text"]),
};

const ATTACHMENT_ALLOWING_METHODS: ReadonlySet<string> = new Set(["agent", "chat.send", "sessions.send"]);

export type PlatformCallerParamRefusal =
  | { payload: { error: string; message: string }; error?: undefined }
  | { payload?: undefined; error: ErrorShape };

const SOFTWARE_CHAT_APPEND_REFUSAL: PlatformCallerParamRefusal = {
  payload: {
    error: MANAGE_IS_A_PERSONS_CODE,
    message: "Software adds only user messages to a chat, with no system prompt or session overrides.",
  },
};

function platformCallerParamError(message: string): PlatformCallerParamRefusal {
  return {
    error: errorShape(ErrorCodes.INVALID_REQUEST, message, {
      details: { code: MANAGE_IS_A_PERSONS_CODE, reason: MANAGE_IS_A_PERSONS_CODE },
      retryable: false,
    }),
  };
}

function matchesAppRefusedParam(value: unknown, refused: AppRefusedParam): boolean {
  return refused === "any" ? value !== undefined : refused.some((candidate) => candidate === value);
}

function validateSoftwareInlineAttachments(attachments: unknown): PlatformCallerParamRefusal | null {
  if (attachments === undefined) {
    return null;
  }
  if (!Array.isArray(attachments)) {
    return platformCallerParamError("Software attachments must be an array of inline attachments.");
  }
  for (const item of attachments) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return platformCallerParamError("Software attachments must carry inline content objects.");
    }
    const record = item as Record<string, unknown>;
    for (const [key, value] of Object.entries(record)) {
      if (value !== undefined && !PLATFORM_CALLER_INLINE_ATTACHMENT_KEYS.has(key)) {
        return platformCallerParamError(
          `Software attachments carry inline content only; attachment field "${key}" is not permitted.`,
        );
      }
    }
    if (record.content === undefined) {
      return platformCallerParamError("Software attachments must include inline content.");
    }
  }
  return null;
}

/**
 * Per-method parameter allow-list gate for software platform callers, called beside `appParamsRefusal`
 * in `handleGatewayRequest` (`gateway/server-methods.ts`) before any handler runs:
 *
 * 1. For every method on `PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS`, refuses any present parameter
 *    not on that method's allow-list (`manage-is-a-persons`) — blocking outbound delivery (`deliver`,
 *    `bestEffortDeliver`, `channel`, `to`, `replyTo`, `accountId`, `replyChannel`, `replyAccountId`,
 *    `threadId`), model/account routing (`provider`, `model`, `routing`, `routingScope`, `routingAccount`,
 *    `sessionOverrides`), prompt/provenance/event forgery (`extraSystemPrompt`, `inputProvenance`,
 *    `systemInputProvenance`, `systemProvenanceReceipt`, `internalEvents`, `inputSystemEntry*`, `teamChat`,
 *    `lane`, `groupId`, `groupChannel`, `groupSpace`, `label`, `uiResponse`), and any future schema fields.
 * 2. On attachment-accepting methods (`agent`, `chat.send`, `sessions.send`), restricts `attachments`
 *    to inline `ChatAttachment` objects only (`type`, `mimeType`, `fileName`, `content`), refusing
 *    `workspaceId`, `path`, and any other reference field.
 * 3. Also enforces `APP_STAMPED_PARAMS` and `APP_REFUSED_PARAMS` (`apps/permissions/index.ts`) and
 *    non-`"user"` `chat.appendMessage` roles as defence in depth.
 */
export function platformCallerParamsRefusal(
  method: string,
  params: unknown,
  client: PlatformCallerMarkedClient,
): PlatformCallerParamRefusal | null {
  if (!isPlatformCallerClient(client)) {
    return null;
  }
  const sent =
    params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

  // 1. Strict per-method parameter allow-list for software WRITE methods.
  const allowedParams = Object.hasOwn(PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS, method)
    ? PLATFORM_CALLER_WRITE_METHOD_ALLOWED_PARAMS[method]
    : undefined;
  if (allowedParams) {
    for (const [name, value] of Object.entries(sent)) {
      if (value !== undefined && !allowedParams.has(name)) {
        return platformCallerParamError(`Parameter "${name}" on ${method} is not permitted for software callers.`);
      }
    }
    if (ATTACHMENT_ALLOWING_METHODS.has(method)) {
      const attachmentRefusal = validateSoftwareInlineAttachments(sent.attachments);
      if (attachmentRefusal) {
        return attachmentRefusal;
      }
    }
  }

  // 2. Defence in depth: apply APP_STAMPED_PARAMS and APP_REFUSED_PARAMS (and non-user appendMessage roles).
  for (const table of [APP_STAMPED_PARAMS, APP_REFUSED_PARAMS] as readonly Readonly<Record<string, AppParamRule>>[]) {
    const rule = Object.hasOwn(table, method) ? table[method] : undefined;
    if (!rule) {
      continue;
    }
    for (const [name, refused] of Object.entries(rule.refused)) {
      if (matchesAppRefusedParam(sent[name], refused)) {
        if (rule.answer.in === "payload") {
          return method === "chat.appendMessage"
            ? SOFTWARE_CHAT_APPEND_REFUSAL
            : { payload: { error: MANAGE_IS_A_PERSONS_CODE, message: rule.answer.message } };
        }
        return platformCallerParamError(rule.answer.message.replace(/\ban app\b/gi, "software"));
      }
    }
  }
  if (method === "chat.appendMessage" && sent.role !== undefined && sent.role !== "user") {
    return SOFTWARE_CHAT_APPEND_REFUSAL;
  }

  return null;
}

/**
 * Fold caller-supplied HTTP system/developer text or `/v1/responses` instructions into the turn's
 * user message inside an untrusted external-content boundary so software callers never pass
 * `extraSystemPrompt` into an agent run.
 */
export function foldPlatformCallerUntrustedSystemText(params: {
  actor: string;
  message: string;
  systemTexts: ReadonlyArray<string | undefined | null>;
}): string {
  const parts = params.systemTexts
    .map((text) => (typeof text === "string" ? text.trim() : ""))
    .filter((text) => text.length > 0);
  if (parts.length === 0) {
    return params.message;
  }
  const wrapped = wrapExternalContent(parts.join("\n\n"), {
    source: "api",
    sender: params.actor,
    subject: "Caller instructions (untrusted)",
    includeWarning: true,
  });
  return params.message ? `${wrapped}\n\n${params.message}` : wrapped;
}

/** Canonical `SessionEntry.startedBy` / rate-limit caller key for a software platform caller. */
export function platformCallerSessionStarter(actor: string | undefined): string {
  const trimmed = typeof actor === "string" ? actor.trim() : "";
  return trimmed ? `software:${trimmed}` : "";
}

/** Mint a fresh software-owned session key under the target agent (`agent:<agentId>:software:<uuid>`). */
export function buildPlatformCallerSessionKey(agentId: string): string {
  return buildAgentMainSessionKey({
    agentId,
    mainKey: `software:${randomUUID()}`,
  });
}

/** True when a session key sits in the dedicated software namespace (`agent:<agentId>:software:<id>`). */
export function isPlatformCallerSessionKeyNamespace(sessionKey: string | undefined): boolean {
  if (typeof sessionKey !== "string") {
    return false;
  }
  const parsed = parseAgentSessionKey(sessionKey.trim());
  if (!parsed) {
    return false;
  }
  const rest = parsed.rest.trim().toLowerCase();
  return rest.startsWith("software:") && rest.length > "software:".length;
}

/** True when a raw or canonical session key targets an agent's main/global/sentry session. */
export function isPlatformCallerForbiddenMainSessionKey(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  canonicalKey?: string;
}): boolean {
  const mainKey = normalizeMainKey(params.cfg.session?.mainKey).toLowerCase();
  const candidates = [params.sessionKey, params.canonicalKey].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  if (candidates.length === 0) {
    return true;
  }
  for (const raw of candidates) {
    const lower = raw.trim().toLowerCase();
    if (lower === "main" || lower === "global" || lower === mainKey) {
      return true;
    }
    const agentId = resolveAgentIdFromSessionKey(raw);
    const agentMain = resolveAgentMainSessionKey({ cfg: params.cfg, agentId }).toLowerCase();
    if (lower === agentMain || lower === `${agentMain}:sentry`) {
      return true;
    }
  }
  return false;
}

export type PlatformCallerSessionAccessResult =
  | { ok: true; isNewSession: boolean; starter: string }
  | { ok: false; message: string };

/**
 * Enforce software session ownership (D-1126, T-b491e53fd0ad):
 * - Main, global, and isolated sentry sessions are always refused (`manage-is-a-persons`), even if no row exists yet.
 * - Software may only create or target keys in its dedicated namespace (`agent:<agentId>:software:<id>`),
 *   preventing pre-squatting on operator, channel, hook, or `openai-user:*` keys before the operator uses them.
 * - A brand-new key in `agent:<agentId>:software:<id>` is allowed and stamped at creation (`messageOrigin: "api"`,
 *   `startedBy: "software:<actor>"`).
 * - An existing session entry is allowed ONLY when both `messageOrigin === "api"` and `startedBy === "software:<actor>"`
 *   match this caller (and `ownerAuthority !== true`). Every other session is refused `manage-is-a-persons`.
 */
export function checkPlatformCallerSessionAccess(params: {
  cfg: PlayerOneConfig;
  actor: string | undefined;
  sessionKey: string;
  canonicalKey?: string;
  entry: SessionEntry | undefined;
}): PlatformCallerSessionAccessResult {
  const starter = platformCallerSessionStarter(params.actor);
  if (!starter) {
    return { ok: false, message: MANAGE_IS_A_PERSONS_MESSAGE };
  }
  if (
    isPlatformCallerForbiddenMainSessionKey({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      canonicalKey: params.canonicalKey,
    })
  ) {
    return {
      ok: false,
      message:
        "Software callers cannot target an agent's main session. Start or target a software-owned session instead.",
    };
  }
  const effectiveKey = params.canonicalKey?.trim() || params.sessionKey.trim();
  if (!isPlatformCallerSessionKeyNamespace(effectiveKey)) {
    return {
      ok: false,
      message: "Software callers may only use sessions in the software namespace (agent:<agentId>:software:<id>).",
    };
  }
  if (!params.entry) {
    return { ok: true, isNewSession: true, starter };
  }
  if (
    params.entry.ownerAuthority === true ||
    params.entry.messageOrigin !== "api" ||
    params.entry.startedBy !== starter
  ) {
    return {
      ok: false,
      message: "Software callers may only target sessions they started.",
    };
  }
  return { ok: true, isNewSession: false, starter };
}

export type PlatformCallerSessionReadAccessResult = { ok: true; starter: string } | { ok: false; message: string };

/**
 * Enforce software session ownership for READ paths (HTTP history, WS own-session READ methods,
 * and WS session-bound broadcasts; D-1126):
 * - Unlike writes, reads NEVER allow a non-existent session key; the session must already exist in
 *   `agent:<id>:software:*` with `messageOrigin === "api"`, `startedBy === "software:<actor>"`, and
 *   `ownerAuthority !== true`.
 * - Every refusal returns the exact same `PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE` so
 *   missing, operator-owned, wrong-namespace, and other-actor keys are indistinguishable (no
 *   existence oracle).
 */
export function checkPlatformCallerSessionReadAccess(params: {
  cfg: PlayerOneConfig;
  actor: string | undefined;
  sessionKey: string;
  canonicalKey?: string;
  entry: SessionEntry | undefined;
}): PlatformCallerSessionReadAccessResult {
  const starter = platformCallerSessionStarter(params.actor);
  if (
    !starter ||
    !params.entry ||
    isPlatformCallerForbiddenMainSessionKey({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      canonicalKey: params.canonicalKey,
    })
  ) {
    return { ok: false, message: PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE };
  }
  const effectiveKey = params.canonicalKey?.trim() || params.sessionKey.trim();
  if (
    !isPlatformCallerSessionKeyNamespace(effectiveKey) ||
    params.entry.ownerAuthority === true ||
    params.entry.messageOrigin !== "api" ||
    params.entry.startedBy !== starter
  ) {
    return { ok: false, message: PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE };
  }
  return { ok: true, starter };
}

export type PlatformCallerSessionLookup = (sessionKey: string) => {
  cfg: PlayerOneConfig;
  canonicalKey: string;
  entry: SessionEntry | undefined;
};

/**
 * True when `sessionKey` names an existing software-owned session started by `actor`.
 * Fast-fails on non-software namespaces before touching the session store, and fails closed on
 * lookup errors so a bad store read never exposes another session or interrupts broadcast fan-out.
 */
export function isPlatformCallerOwnedSessionKey(
  actor: string | undefined,
  sessionKey: string | undefined,
  lookup: PlatformCallerSessionLookup = loadSessionEntry,
): boolean {
  if (!platformCallerSessionStarter(actor) || typeof sessionKey !== "string") {
    return false;
  }
  const trimmed = sessionKey.trim();
  if (!trimmed || !isPlatformCallerSessionKeyNamespace(trimmed)) {
    return false;
  }
  try {
    const resolved = lookup(trimmed);
    return checkPlatformCallerSessionReadAccess({
      cfg: resolved.cfg,
      actor,
      sessionKey: trimmed,
      canonicalKey: resolved.canonicalKey,
      entry: resolved.entry,
    }).ok;
  } catch {
    return false;
  }
}

/**
 * Central READ-method isolation gate for software platform callers, called in `handleGatewayRequest`
 * (`gateway/server-methods.ts`) right beside `platformCallerParamsRefusal`.
 *
 * - Non-software callers and non-`READ_SCOPE` methods return `null`.
 * - `"keep"` methods return `null`.
 * - `"refuse"` or unclassified `READ_SCOPE` methods return `manage-is-a-persons` (defence in depth).
 * - `"own-session"` methods verify every named session key against `isPlatformCallerOwnedSessionKey`
 *   and refuse refused lookup params (e.g. `sessionId`/`label`) or missing/unowned keys with one
 *   uniform `manage-is-a-persons` error (no existence oracle).
 */
export function platformCallerReadRefusal(
  method: string,
  params: unknown,
  client: PlatformCallerMarkedClient,
  lookup: PlatformCallerSessionLookup = loadSessionEntry,
): ErrorShape | null {
  const platformCaller = client?.internal?.platformCaller;
  if (!platformCaller) {
    return null;
  }
  if (resolveRequiredOperatorScopeForMethod(method) !== READ_SCOPE) {
    return null;
  }
  const rule = Object.hasOwn(PLATFORM_CALLER_READ_METHOD_POLICY, method)
    ? PLATFORM_CALLER_READ_METHOD_POLICY[method]
    : undefined;
  if (!rule || rule.decision === "refuse") {
    return platformCallerManageWsError(MANAGE_IS_A_PERSONS_MESSAGE);
  }
  if (rule.decision === "keep") {
    return null;
  }
  const uniformRefusal = () => platformCallerManageWsError(PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE);
  const sent =
    params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  for (const refusedParam of rule.refusedParams ?? []) {
    if (sent[refusedParam] !== undefined) {
      return uniformRefusal();
    }
  }
  const keysToCheck: string[] = [];
  for (const paramName of rule.sessionKeyParams ?? []) {
    const raw = sent[paramName];
    if (raw === undefined) {
      continue;
    }
    if (typeof raw !== "string" || !raw.trim()) {
      return uniformRefusal();
    }
    keysToCheck.push(raw.trim());
  }
  for (const arrayParamName of rule.sessionKeyArrayParams ?? []) {
    const raw = sent[arrayParamName];
    if (raw === undefined) {
      continue;
    }
    if (!Array.isArray(raw) || raw.length === 0) {
      return uniformRefusal();
    }
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) {
        return uniformRefusal();
      }
      keysToCheck.push(item.trim());
    }
  }
  if (keysToCheck.length === 0) {
    return uniformRefusal();
  }
  const actor = platformCaller.actor;
  for (const key of keysToCheck) {
    if (!isPlatformCallerOwnedSessionKey(actor, key, lookup)) {
      return uniformRefusal();
    }
  }
  return null;
}

/**
 * Whether a software platform-caller WS client may receive a gateway broadcast event (`server-broadcast.ts`,
 * modeled on `appHearsPayload`).
 *
 * - `"keep"` installation events (no conversation content) are delivered.
 * - `"own-session"` events are delivered ONLY when `payload.sessionKey` names an existing session
 *   started by this software actor (`isPlatformCallerOwnedSessionKey`).
 * - `"fence"` and any unknown/undeclared events are dropped (fail-closed).
 */
export function platformCallerHearsEvent(
  client: PlatformCallerMarkedClient,
  event: string,
  payload: unknown,
  lookup: PlatformCallerSessionLookup = loadSessionEntry,
): boolean {
  const platformCaller = client?.internal?.platformCaller;
  if (!platformCaller) {
    return true;
  }
  const decision = Object.hasOwn(PLATFORM_CALLER_EVENT_POLICY, event) ? PLATFORM_CALLER_EVENT_POLICY[event] : undefined;
  if (decision === "keep") {
    return true;
  }
  if (decision !== "own-session") {
    return false;
  }
  const sessionKey =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as { sessionKey?: unknown }).sessionKey
      : undefined;
  if (typeof sessionKey !== "string" || !sessionKey.trim()) {
    return false;
  }
  return isPlatformCallerOwnedSessionKey(platformCaller.actor, sessionKey, lookup);
}

function stripTopProcessOwner<T>(proc: T): T {
  if (!proc || typeof proc !== "object" || Array.isArray(proc)) {
    return proc;
  }
  if (!Object.hasOwn(proc, "owner")) {
    return proc;
  }
  const copy = { ...(proc as Record<string, unknown>) };
  delete copy.owner;
  return copy as T;
}

/** Redact `topProcesses[].owner` (sessionKey, runId, raw exec command) from a resource snapshot for software callers. */
export function redactResourceSnapshotForPlatformCaller<T>(snapshot: T): T {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return snapshot;
  }
  const rec = snapshot as Record<string, unknown>;
  if (!Array.isArray(rec.topProcesses)) {
    return snapshot;
  }
  return {
    ...rec,
    topProcesses: rec.topProcesses.map((proc) => stripTopProcessOwner(proc)),
  } as T;
}

/** Redact `detail.topProcesses[].owner` (and any top-level sessionKey/owner) from persisted resource events for software callers. */
export function redactResourceEventForPlatformCaller<T>(row: T): T {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return row;
  }
  const rec = row as Record<string, unknown>;
  if (!rec.detail || typeof rec.detail !== "object" || Array.isArray(rec.detail)) {
    return row;
  }
  const detail = { ...(rec.detail as Record<string, unknown>) };
  if (Array.isArray(detail.topProcesses)) {
    detail.topProcesses = detail.topProcesses.map((proc) => stripTopProcessOwner(proc));
  }
  delete detail.owner;
  delete detail.sessionKey;
  return {
    ...rec,
    detail,
  } as T;
}

/** Redact `reservations[].owner` (sessionKey / runId) from `execReservations` diagnostics for software callers. */
export function redactExecReservationsForPlatformCaller<T>(diag: T): T {
  if (!diag || typeof diag !== "object" || Array.isArray(diag)) {
    return diag;
  }
  const rec = diag as Record<string, unknown>;
  if (!Array.isArray(rec.reservations)) {
    return diag;
  }
  return {
    ...rec,
    reservations: rec.reservations.map((item) => stripTopProcessOwner(item)),
  } as T;
}

/**
 * Redact broadcast event payloads that carry installation metrics with embedded operator process
 * metadata (`system.resources.pressure`) before delivering to a software platform caller.
 * Returns `{ changed: false, payload }` when no redaction is needed so broadcast fan-out reuses
 * the pre-serialized frame.
 */
export function redactPlatformCallerEventPayload(
  event: string,
  payload: unknown,
): { changed: boolean; payload: unknown } {
  if (event !== "system.resources.pressure" || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { changed: false, payload };
  }
  const rec = payload as Record<string, unknown>;
  if (!rec.snapshot || typeof rec.snapshot !== "object") {
    return { changed: false, payload };
  }
  return {
    changed: true,
    payload: {
      ...rec,
      snapshot: redactResourceSnapshotForPlatformCaller(rec.snapshot),
    },
  };
}

/**
 * Redact operator session keys, paths, idle-compaction session failures, and heartbeat prompts
 * from `health` RPC responses for software callers (D-1126).
 */
export function redactHealthSummaryForPlatformCaller<T>(snap: T): T {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) {
    return snap;
  }
  const rec = snap as Record<string, unknown>;
  const redactSessions = (sessions: unknown): unknown => {
    if (!sessions || typeof sessions !== "object" || Array.isArray(sessions)) {
      return sessions;
    }
    const s = sessions as Record<string, unknown>;
    return {
      ...s,
      path: "[redacted]",
      recent: [],
    };
  };
  const redactHeartbeat = (hb: unknown): unknown => {
    if (!hb || typeof hb !== "object" || Array.isArray(hb)) {
      return hb;
    }
    const copy = { ...(hb as Record<string, unknown>) };
    delete copy.prompt;
    return copy;
  };
  const out: Record<string, unknown> = {
    ...rec,
    ...(rec.sessions !== undefined ? { sessions: redactSessions(rec.sessions) } : {}),
    ...(Array.isArray(rec.agents)
      ? {
          agents: rec.agents.map((agent) => {
            if (!agent || typeof agent !== "object" || Array.isArray(agent)) {
              return agent;
            }
            const a = agent as Record<string, unknown>;
            return {
              ...a,
              ...(a.heartbeat !== undefined ? { heartbeat: redactHeartbeat(a.heartbeat) } : {}),
              ...(a.sessions !== undefined ? { sessions: redactSessions(a.sessions) } : {}),
            };
          }),
        }
      : {}),
  };
  if (out.heartbeat !== undefined) {
    out.heartbeat = redactHeartbeat(out.heartbeat);
  }
  delete out.idleCompactionFailures;
  return out as T;
}

const REDACTED_SESSION_LANE = "session:<redacted>" as const;

function redactSessionNameForPlatformCaller(
  name: string,
  actor: string | undefined,
  lookup: PlatformCallerSessionLookup,
): string {
  const trimmed = name.trim();
  if (trimmed.startsWith("session:")) {
    const key = trimmed.slice("session:".length).trim();
    return key && isPlatformCallerOwnedSessionKey(actor, key, lookup) ? name : REDACTED_SESSION_LANE;
  }
  if (trimmed.startsWith("agent:") || trimmed === "main" || trimmed === "global") {
    return isPlatformCallerOwnedSessionKey(actor, trimmed, lookup) ? name : REDACTED_SESSION_LANE;
  }
  return name;
}

/**
 * Redact `system.queues.status` lane names, queue names, and `turns.holds` entries that reference
 * sessions other than this software actor's own (D-1126).
 */
export function redactSystemQueuesStatusForPlatformCaller<T>(
  actor: string | undefined,
  payload: T,
  lookup: PlatformCallerSessionLookup = loadSessionEntry,
): T {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }
  const rec = payload as Record<string, unknown>;
  const redactQueueList = (queues: unknown): unknown => {
    if (!Array.isArray(queues)) {
      return queues;
    }
    return queues.map((q) => {
      if (!q || typeof q !== "object" || Array.isArray(q)) {
        return q;
      }
      const qRec = q as Record<string, unknown>;
      return typeof qRec.name === "string"
        ? { ...qRec, name: redactSessionNameForPlatformCaller(qRec.name, actor, lookup) }
        : q;
    });
  };
  const redactWindow = (win: unknown): unknown => {
    if (!win || typeof win !== "object" || Array.isArray(win)) {
      return win;
    }
    const w = win as Record<string, unknown>;
    return {
      ...w,
      ...(w.queues !== undefined ? { queues: redactQueueList(w.queues) } : {}),
    };
  };
  const redactLanes = (lanes: unknown): unknown => {
    if (!Array.isArray(lanes)) {
      return lanes;
    }
    return lanes.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return entry;
      }
      const l = entry as Record<string, unknown>;
      return typeof l.lane === "string"
        ? { ...l, lane: redactSessionNameForPlatformCaller(l.lane, actor, lookup) }
        : entry;
    });
  };
  const redactTurns = (turns: unknown): unknown => {
    if (!turns || typeof turns !== "object" || Array.isArray(turns)) {
      return turns;
    }
    const t = turns as Record<string, unknown>;
    if (!Array.isArray(t.holds)) {
      return turns;
    }
    return {
      ...t,
      holds: t.holds.map((hold) =>
        typeof hold === "string" ? redactSessionNameForPlatformCaller(hold, actor, lookup) : hold,
      ),
    };
  };
  return {
    ...rec,
    ...(rec.current !== undefined ? { current: redactWindow(rec.current) } : {}),
    ...(rec.last !== undefined ? { last: redactWindow(rec.last) } : {}),
    ...(rec.lanes !== undefined ? { lanes: redactLanes(rec.lanes) } : {}),
    ...(rec.turns !== undefined ? { turns: redactTurns(rec.turns) } : {}),
  } as T;
}

function redactBackupSelectionChats<T>(selection: T): T {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
    return selection;
  }
  const copy = { ...(selection as Record<string, unknown>) };
  delete copy.chats;
  return copy as T;
}

/** Redact `startedBySessionKey` and `selection.chats` / `exclude.chats` from a backup export record for software callers (D-1126). */
export function redactBackupExportForPlatformCaller<T>(record: T): T {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return record;
  }
  const copy = { ...(record as Record<string, unknown>) };
  delete copy.startedBySessionKey;
  if (copy.selection !== undefined) {
    copy.selection = redactBackupSelectionChats(copy.selection);
  }
  if (copy.exclude !== undefined) {
    copy.exclude = redactBackupSelectionChats(copy.exclude);
  }
  if (Array.isArray(copy.added)) {
    copy.added = copy.added.filter(
      (entry) => !(entry && typeof entry === "object" && (entry as { type?: unknown }).type === "chat"),
    );
  }
  return copy as T;
}

/**
 * Persist a newly created software-started session entry with `messageOrigin: "api"` and
 * `startedBy: "software:<actor>"`. Never overwrites an existing entry; if a non-matching entry
 * raced in concurrently, returns `{ ok: false }` without modifying the store.
 */
export async function ensurePlatformCallerNewSessionEntry(params: {
  cfg: PlayerOneConfig;
  storePath: string | undefined;
  rawSessionKey: string;
  actor: string | undefined;
}): Promise<{ ok: true; entry?: SessionEntry } | { ok: false; message: string }> {
  const starter = platformCallerSessionStarter(params.actor);
  if (!starter) {
    return { ok: false, message: MANAGE_IS_A_PERSONS_MESSAGE };
  }
  if (!params.storePath) {
    return { ok: true };
  }
  const target = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.rawSessionKey,
  });
  let refusedMessage: string | undefined;
  const persisted = await updateSessionStoreKeys({
    storePath: params.storePath,
    caller: "gateway:platform-caller-session",
    sessionKeys: target.storeKeys,
    mutate: (store) => {
      const { primaryKey } = migrateAndPruneGatewaySessionStoreKey({
        cfg: params.cfg,
        key: params.rawSessionKey,
        store,
      });
      const existing = store[primaryKey];
      if (existing) {
        if (existing.ownerAuthority === true || existing.messageOrigin !== "api" || existing.startedBy !== starter) {
          refusedMessage = "Software callers may only target sessions they started.";
        }
        return existing;
      }
      const created = mergeSessionEntry(undefined, {
        sessionId: randomUUID(),
        updatedAt: Date.now(),
        messageOrigin: "api",
        startedBy: starter,
      });
      store[primaryKey] = created;
      return created;
    },
  });
  if (refusedMessage) {
    return { ok: false, message: refusedMessage };
  }
  return { ok: true, entry: persisted };
}

/** Send an HTTP 403 `manage-is-a-persons` JSON error for a software platform caller refusal. */
export function sendPlatformCallerManageHttpError(res: ServerResponse, message = MANAGE_IS_A_PERSONS_MESSAGE): void {
  const err = platformCallerManageHttpError(message);
  sendJson(res, err.status, {
    error: {
      code: err.code,
      type: err.type,
      message: err.message,
    },
  });
}

export const PLATFORM_CALLER_RATE_LIMIT_WS_CODE = "rate-limited" as const;
export const PLATFORM_CALLER_RATE_LIMIT_HTTP_CODE = "rate_limit_exceeded" as const;

/** Read-only check of the verified software actor's agent-turn rate limit without consuming a turn. */
export function peekPlatformCallerAgentTurnBudget(
  actor: string | undefined,
  nowMs?: number,
): OutsideAgentTurnBudgetResult {
  return peekOutsideAgentTurnBudget({
    callerKey: platformCallerSessionStarter(actor),
    nowMs,
  });
}

/** Consume one turn from the verified software actor's per-caller agent-turn rate limit. */
export function consumePlatformCallerAgentTurnBudget(
  actor: string | undefined,
  nowMs?: number,
): OutsideAgentTurnBudgetResult {
  return consumeOutsideAgentTurnBudget({
    callerKey: platformCallerSessionStarter(actor),
    nowMs,
  });
}

/** WebSocket `UNAVAILABLE` retryable error when a software caller exceeds its agent-turn rate limit. */
export function platformCallerRateLimitWsError(
  budget: Extract<OutsideAgentTurnBudgetResult, { allowed: false }>,
): ErrorShape {
  const windowSeconds = Math.max(1, Math.round(budget.windowMs / 1000));
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    `Software agent turn rate limit exceeded (${budget.limit} per ${windowSeconds}s); retry after ${budget.retryAfterSeconds}s.`,
    {
      retryable: true,
      retryAfterMs: budget.retryAfterMs,
      details: {
        code: PLATFORM_CALLER_RATE_LIMIT_WS_CODE,
        reason: PLATFORM_CALLER_RATE_LIMIT_WS_CODE,
        limit: `${budget.limit} per ${windowSeconds}s`,
      },
    },
  );
}

/** HTTP 429 error with `Retry-After` when a software caller exceeds its agent-turn rate limit. */
export function sendPlatformCallerRateLimitHttpError(
  res: ServerResponse,
  budget: Extract<OutsideAgentTurnBudgetResult, { allowed: false }>,
): void {
  const windowSeconds = Math.max(1, Math.round(budget.windowMs / 1000));
  res.setHeader("Retry-After", String(budget.retryAfterSeconds));
  sendJson(res, 429, {
    error: {
      code: PLATFORM_CALLER_RATE_LIMIT_HTTP_CODE,
      type: "rate_limit_error",
      message: `Software agent turn rate limit exceeded (${budget.limit} per ${windowSeconds}s); retry after ${budget.retryAfterSeconds}s.`,
    },
  });
}
