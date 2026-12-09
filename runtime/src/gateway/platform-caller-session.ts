/**
 * Session-store helpers for software platform callers (D-1126, T-b491e53fd0ad).
 *
 * Kept separate from `gateway/platform-caller.ts` so the auth/policy leaf imported by
 * `gateway/auth.ts` (and therefore `browser/control-auth.ts`) never statically pulls
 * `gateway/session-utils.ts` and the agent/tool graph into the browser bundle.
 */

import { randomUUID } from "node:crypto";
import type { PlayerOneConfig } from "../config/config.js";
import { mergeSessionEntry, updateSessionStoreKeys, type SessionEntry } from "../config/sessions.js";
import { READ_SCOPE, resolveRequiredOperatorScopeForMethod } from "./method-scopes.js";
import {
  checkPlatformCallerSessionReadAccess,
  isPlatformCallerSessionKeyNamespace,
  MANAGE_IS_A_PERSONS_MESSAGE,
  PLATFORM_CALLER_EVENT_POLICY,
  PLATFORM_CALLER_OWN_SESSION_READ_REFUSAL_MESSAGE,
  PLATFORM_CALLER_READ_METHOD_POLICY,
  platformCallerManageWsError,
  platformCallerSessionStarter,
  type PlatformCallerMarkedClient,
} from "./platform-caller.js";
import type { ErrorShape } from "./protocol/index.js";
import {
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  resolveGatewaySessionStoreTarget,
} from "./session-utils.js";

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
