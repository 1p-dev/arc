import { setImmediate as setImmediatePromise } from "node:timers/promises";
import {
  readHarnessAgentRows,
  readUnavailableHarnessNotices,
  registeredExecutionKind,
  rosterHarnessOf,
} from "../agents/agent-harness/execution-kind.js";
import { getAgentHarness } from "../agents/agent-harness/store.js";
import { agentNameFrom } from "../agents/agent-name.js";
import { isBootstrapAgentRegistration, listAgentIds, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { resolveContextTokensForModel } from "../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import { sessionEffortOf } from "../agents/harness-chat-model/chat-efforts.js";
import { ownModelRefOf } from "../agents/harness-chat-model/own-chat-models.js";
import { lastOwnOfferedModels } from "../agents/harness-chat-model/own-offered-models.js";
import {
  isOwnSignInHarnessMeta,
  recordedHarnessModelRef,
  recordedHarnessOwnModelRef,
  recordedHarnessRequestedModelRef,
} from "../agents/harness-chat-model/recorded-model.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import {
  inferUniqueProviderFromConfiguredModels,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveDefaultModelForAgent,
  type ThinkLevel,
} from "../agents/model-selection.js";
import { sessionRowAccountInput } from "../agents/routing/chat-context.js";
import { deriveRoutingContextFromSessionKey } from "../agents/routing/providers.js";
import { resolveRoute } from "../agents/routing/router.js";
import type { SubagentRunLookup, SubagentRunRelationshipIndex } from "../agents/subagent-registry-state.js";
import {
  getSubagentRegistryStateRevision,
  getSubagentRunByChildSessionKey,
  getSubagentRunRelationshipIndex,
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
  listSubagentRunsForController,
  resolveSubagentSessionStatus,
} from "../agents/subagent-registry.js";
import { resolveAttemptThinking } from "../agents/thinking-resolution.js";
import { type AgentExecutionKind, DEFAULT_AGENT_EXECUTION_KIND } from "../canon/agent-execution-kind.js";
import { harnessDefinitionOf, harnessOwnDefaultModel } from "../canon/harnesses/index.js";
import type { ThinkingSource } from "../canon/thinking-precedence.js";
import { sessionKeysMatchingFirstText } from "../chat-catalog/first-text-search.js";
import { type PlayerOneConfig, loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import {
  buildGroupDisplayName,
  canListCombinedSessionEntries,
  countCombinedSessionEntries,
  findChildKeysByParents,
  listCombinedSessionEntriesChunk,
  type SessionCombinedCursor,
  loadSessionStore,
  resolveAllAgentSessionStoreTargetsSync,
  resolveFreshSessionTotalTokens,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
  type SessionStoreTarget,
  type SessionScope,
  sessionUsageOnAccountPlan,
} from "../config/sessions.js";
import { shownChatFastMode } from "../config/sessions/chat-fast-mode.js";
import { getSessionsDbGroupRevision } from "../config/sessions/sessions-db.js";
import { readAgentCardNames } from "../flowdown/runtime/agent-card-names.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { withTimeout } from "../infra/timeout.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getTurnHoldForSession, type TurnPauseReason } from "../process/turn-budget.js";
import { normalizeAgentId, normalizeMainKey, parseAgentSessionKey } from "../routing/session-key.js";
import { readHarnessChosenBy } from "../sessions/harness-chosen-by.js";
import { redactScheduledTaskFailureTextForNonOwner } from "../sessions/owner-failure-redaction.js";
import { resolveSessionAccount } from "../sessions/session-account.js";
import { isAcpSessionKey, isCronRunSessionKey } from "../sessions/session-key-utils.js";
import { leadKeyOf, leadLinkOf } from "../sessions/session-lineage.js";
import { readSessionTarget } from "../sessions/session-target.js";
import { yieldTurnIfDue } from "../shared/event-loop-turns.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { getTrashedChatCurrentSessionIds, trashStoreRevision } from "../trash/store.js";
import { normalizeSessionDeliveryFields } from "../utils/delivery-context.js";
import { estimateUsageCost, resolveModelCostConfig } from "../utils/usage-format.js";
import type { TranscriptReadBudget } from "./session-transcript-usage.js";
import { readLatestSessionUsageFromTranscript, readSessionTitleFieldsFromTranscript } from "./session-utils.fs.js";
import {
  canonicalizeSessionKeyForAgent,
  canonicalizeSpawnedByForAgent,
  isStorePathTemplate,
  loadSessionEntry,
  resolveDefaultStoreAgentId,
  resolveGatewaySessionStoreLookup,
  resolveSessionStoreAgentId,
  resolveSessionStoreKey,
} from "./session-utils.lookup.js";
import type {
  GatewayAgentRow,
  GatewaySessionRow,
  GatewaySessionTargetView,
  GatewaySessionsDefaults,
  SessionsListResult,
} from "./session-utils.types.js";
import {
  decodeSessionsListCursor,
  encodeSessionsListCursor,
  resolveSessionsListLimit,
  SESSIONS_LIST_USAGE_READS_PER_PAGE,
  type SessionsListPosition,
} from "./sessions-list-paging.js";

// The lookup cluster lives in its own leaf so that writers needing only
// `loadSessionEntry` (system-entry above all) do not pull this hub's listing and
// group machinery, and with it the subagent registry, the agent runner and every
// channel extension. Re-exported here so the hub's consumers are unchanged.
export {
  canonicalizeSpawnedByForAgent,
  findStoreKeysIgnoreCase,
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  pruneLegacyStoreKeys,
  resolveGatewaySessionStoreTarget,
  resolveSessionStoreKey,
} from "./session-utils.lookup.js";
export {
  archiveFileOnDisk,
  archiveSessionTranscripts,
  listSessionTranscriptVariants,
  purgeSessionTranscripts,
  restoreDeletedSessionTranscript,
  attachPlayerOneTranscriptMeta,
  capArrayByJsonBytes,
  readFirstUserMessageFromTranscript,
  readLastMessagePreviewFromTranscript,
  readLatestSessionUsageFromTranscript,
  readSessionTitleFieldsFromTranscript,
  readSessionPreviewItemsFromTranscript,
  readSessionMessages,
  readSessionMessagesAsync,
  resolveSessionTranscriptCandidates,
} from "./session-utils.fs.js";
export type {
  GatewayAgentRow,
  GatewaySessionRow,
  GatewaySessionTargetView,
  GatewaySessionsDefaults,
  SessionsListResult,
  SessionsPatchResult,
  SessionsPreviewEntry,
  SessionsPreviewResult,
} from "./session-utils.types.js";

const DERIVED_TITLE_MAX_LEN = 60;

function formatSessionIdPrefix(sessionId: string, updatedAt?: number | null): string {
  const prefix = sessionId.slice(0, 8);
  if (updatedAt && updatedAt > 0) {
    const d = new Date(updatedAt);
    const date = d.toISOString().slice(0, 10);
    return `${prefix} (${date})`;
  }
  return prefix;
}

function truncateTitle(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  const cut = text.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > maxLen * 0.6) {
    return cut.slice(0, lastSpace) + "…";
  }
  return cut + "…";
}

export function deriveSessionTitle(
  entry: SessionEntry | undefined,
  firstUserMessage?: string | null,
): string | undefined {
  if (!entry) {
    return undefined;
  }

  if (entry.displayName?.trim()) {
    return entry.displayName.trim();
  }

  if (entry.subject?.trim()) {
    return entry.subject.trim();
  }

  if (firstUserMessage?.trim()) {
    const normalized = firstUserMessage.replace(/\s+/g, " ").trim();
    return truncateTitle(normalized, DERIVED_TITLE_MAX_LEN);
  }

  if (entry.sessionId) {
    return formatSessionIdPrefix(entry.sessionId, entry.updatedAt);
  }

  return undefined;
}

function resolveSessionRuntimeMs(
  run: {
    startedAt?: number;
    endedAt?: number;
    accumulatedRuntimeMs?: number;
  } | null,
  now: number,
) {
  return getSubagentSessionRuntimeMs(run, now);
}

function resolvePositiveNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveNonNegativeNumber(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function resolveEstimatedSessionCostUsd(params: {
  cfg: PlayerOneConfig;
  provider?: string;
  model?: string;
  entry?: Pick<
    SessionEntry,
    | "estimatedCostUsd"
    | "inputTokens"
    | "outputTokens"
    | "cacheRead"
    | "cacheWrite"
    | "usageAccountPlan"
    | "usageModelProvider"
  >;
  explicitCostUsd?: number;
}): number | undefined {
  const explicitCostUsd = resolveNonNegativeNumber(params.explicitCostUsd ?? params.entry?.estimatedCostUsd);
  if (explicitCostUsd !== undefined) {
    return explicitCostUsd;
  }
  const input = resolvePositiveNumber(params.entry?.inputTokens);
  const output = resolvePositiveNumber(params.entry?.outputTokens);
  const cacheRead = resolvePositiveNumber(params.entry?.cacheRead);
  const cacheWrite = resolvePositiveNumber(params.entry?.cacheWrite);
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) {
    return undefined;
  }
  const cost = resolveModelCostConfig({
    provider: params.provider,
    model: params.model,
    config: params.cfg,
    accountPlan: sessionUsageOnAccountPlan(params.entry, params.provider),
  });
  if (!cost) {
    return undefined;
  }
  const estimated = estimateUsageCost({
    usage: {
      ...(input !== undefined ? { input } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    },
    cost,
  });
  return resolveNonNegativeNumber(estimated);
}

/**
 * Precomputed relationship lookups for building many session rows over one
 * store snapshot. Without it, every row paid a full scan of the session store
 * (children) plus two full copies and scans of the subagent-runs snapshot,
 * which is quadratic in the row count -- the core of the sessions.list
 * event-loop stall in issue #372. Built once per listing; single-row callers
 * keep the direct per-key lookups.
 */
export type SessionRelationshipIndex = SubagentRunRelationshipIndex & {
  storeChildrenByParent: Map<string, string[]>;
};

/** One pass over the store, replicating the per-row scan in resolveChildSessionKeys. */
function buildStoreChildrenByParent(store: Record<string, SessionEntry>): Map<string, string[]> {
  const byParent = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(store)) {
    if (!entry) {
      continue;
    }
    // The one reader of who is above a row, as the per-row scan reads it.
    const parent = leadKeyOf(entry);
    if (!parent || parent === key) {
      continue;
    }
    const bucket = byParent.get(parent);
    if (bucket) {
      bucket.push(key);
    } else {
      byParent.set(parent, [key]);
    }
  }
  return byParent;
}

export function buildSessionRelationshipIndex(store: Record<string, SessionEntry>): SessionRelationshipIndex {
  const runs = getSubagentRunRelationshipIndex();
  return {
    runsByController: runs.runsByController,
    runByChildSessionKey: runs.runByChildSessionKey,
    storeChildrenByParent: buildStoreChildrenByParent(store),
  };
}

function resolveChildSessionKeys(
  controllerSessionKey: string,
  store: Record<string, SessionEntry>,
  relationshipIndex?: SessionRelationshipIndex,
): string[] | undefined {
  const controllerRuns = relationshipIndex
    ? (relationshipIndex.runsByController.get(controllerSessionKey) ?? [])
    : listSubagentRunsForController(controllerSessionKey);
  const childSessionKeys = new Set(
    controllerRuns
      .map((entry) => entry.childSessionKey)
      .filter((value) => typeof value === "string" && value.trim().length > 0),
  );
  if (relationshipIndex) {
    for (const key of relationshipIndex.storeChildrenByParent.get(controllerSessionKey) ?? []) {
      if (key !== controllerSessionKey) {
        childSessionKeys.add(key);
      }
    }
  } else {
    for (const [key, entry] of Object.entries(store)) {
      if (!entry || key === controllerSessionKey) {
        continue;
      }
      if (leadKeyOf(entry) === controllerSessionKey) {
        childSessionKeys.add(key);
      }
    }
  }
  // One rule for the whole array: ascending by key. The registry's runs used to
  // land in front of the store's children and the store's children in
  // store-iteration order, so the result was two incidental orders concatenated.
  const childSessions = Array.from(childSessionKeys).toSorted();
  return childSessions.length > 0 ? childSessions : undefined;
}

function resolveTranscriptUsageFallback(params: {
  cfg: PlayerOneConfig;
  key: string;
  entry?: SessionEntry;
  storePath: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  budget?: TranscriptReadBudget;
  /** The row's cost is unknown, so the transcript may be summed off the loop for it. */
  scan?: boolean;
}): {
  modelProvider?: string;
  model?: string;
  estimatedCostUsd?: number;
  totalTokens?: number;
  totalTokensFresh?: boolean;
  contextTokens?: number;
} | null {
  const entry = params.entry;
  if (!entry?.sessionId) {
    return null;
  }
  const parsed = parseAgentSessionKey(params.key);
  const agentId = parsed?.agentId ? normalizeAgentId(parsed.agentId) : resolveDefaultAgentId(params.cfg);
  const snapshot = readLatestSessionUsageFromTranscript(entry.sessionId, params.storePath, entry.sessionFile, agentId, {
    budget: params.budget,
    scan: params.scan,
  });
  if (!snapshot) {
    return null;
  }
  const modelProvider = snapshot.modelProvider ?? params.fallbackProvider;
  const model = snapshot.model ?? params.fallbackModel;
  const contextTokens = resolveContextTokensForModel({
    cfg: params.cfg,
    provider: modelProvider,
    model,
  });
  const estimatedCostUsd = resolveEstimatedSessionCostUsd({
    cfg: params.cfg,
    provider: modelProvider,
    model,
    explicitCostUsd: snapshot.costUsd,
    entry: {
      inputTokens: snapshot.inputTokens,
      outputTokens: snapshot.outputTokens,
      cacheRead: snapshot.cacheRead,
      cacheWrite: snapshot.cacheWrite,
    },
  });
  return {
    ...(snapshot.modelProvider ? { modelProvider: snapshot.modelProvider } : {}),
    ...(snapshot.model ? { model: snapshot.model } : {}),
    totalTokens: resolvePositiveNumber(snapshot.totalTokens),
    totalTokensFresh: snapshot.totalTokensFresh === true,
    contextTokens: resolvePositiveNumber(contextTokens),
    estimatedCostUsd,
  };
}

export function classifySessionKey(key: string, entry?: SessionEntry): GatewaySessionRow["kind"] {
  if (key === "global") {
    return "global";
  }
  if (key === "unknown") {
    return "unknown";
  }
  if (entry?.chatType === "group" || entry?.chatType === "channel") {
    return "group";
  }
  if (key.includes(":group:") || key.includes(":channel:")) {
    return "group";
  }
  return "direct";
}

export function parseGroupKey(key: string): { channel?: string; kind?: "group" | "channel"; id?: string } | null {
  const agentParsed = parseAgentSessionKey(key);
  const rawKey = agentParsed?.rest ?? key;
  const parts = rawKey.split(":").filter(Boolean);
  if (parts.length >= 3) {
    const [channel, kind, ...rest] = parts;
    if (kind === "group" || kind === "channel") {
      const id = rest.join(":");
      return { channel, kind, id };
    }
  }
  return null;
}

export function listAgentsForGateway(cfg: PlayerOneConfig): {
  defaultId: string;
  mainKey: string;
  scope: SessionScope;
  agents: GatewayAgentRow[];
} {
  const defaultId = normalizeAgentId(resolveDefaultAgentId(cfg));
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const scope = cfg.session?.scope ?? "per-sender";
  const configuredById = new Map<
    string,
    {
      theme?: string;
      executionKind?: AgentExecutionKind;
      harness?: GatewayAgentRow["harness"];
      unavailableHarnessNotice?: string;
    }
  >();
  // Every agent's card in one read: its name, emoji and picture live there
  // (`agents/agent-name.ts`, `agents/agent-emoji.ts`, `agents/identity-avatar.ts`),
  // local or imported. The theme is still the registration's.
  const cards = readAgentCardNames();
  // A harness agent is `acp` by its row of agent_harness, not by its entry.
  const harnessAgents = readHarnessAgentRows();
  const unavailableHarnessNotices = readUnavailableHarnessNotices();
  for (const entry of cfg.agents?.list ?? []) {
    if (!entry?.id) {
      continue;
    }
    const id = normalizeAgentId(entry.id);
    const harnessRow = harnessAgents.get(id);
    const unavailableNotice = harnessRow ? undefined : unavailableHarnessNotices.get(id);
    configuredById.set(id, {
      theme: entry.identity?.theme?.trim() || undefined,
      // Undefined when the entry names a kind this build does not know. The
      // roster then shows no execution badge rather than the wrong one, and a
      // consumer deciding on dispatch has to ask the service, not the roster.
      executionKind:
        registeredExecutionKind(entry.runtime, harnessRow !== undefined || unavailableNotice !== undefined) ??
        undefined,
      ...(harnessRow ? { harness: rosterHarnessOf(harnessRow) } : {}),
      ...(unavailableNotice ? { unavailableHarnessNotice: unavailableNotice } : {}),
    });
  }
  // The ONE id that exists with no entry behind it: an installation that has
  // registered nothing of its own still answers with the platform's bootstrap
  // `main`, and that agent runs here. Any OTHER id with no readable entry is an
  // id this projection cannot describe, and describing it as local is the
  // permissive answer -- the same field decides the roster badge, the controls
  // the detail page withholds and whether the composer says a message leaves
  // this instance. An unclassifiable id reports no kind and every reader fails
  // closed on it.
  const bootstrapOnly = isBootstrapAgentRegistration(cfg);
  const agents = listAgentIds(cfg).map((id) => {
    const meta = configuredById.get(id);
    const card = cards.get(id);
    // `identity.avatar` (the old workspace file name) is no longer sent: the
    // picture is the card's, a bare path this instance serves, re-encoded.
    const identity = {
      ...(meta?.theme ? { theme: meta.theme } : {}),
      ...(card?.emoji ? { emoji: card.emoji } : {}),
      ...(card?.avatarRef ? { avatarUrl: card.avatarRef } : {}),
    };
    return {
      id,
      // The card's name, the one the agent's own prompt carries too; the main
      // agent nobody has named yet shows as Ready (operator ruling, 2026-10-16).
      name: agentNameFrom({ agentId: id, card }),
      ...(card ? { contactId: card.contactId } : {}),
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
      executionKind: meta ? meta.executionKind : bootstrapOnly ? DEFAULT_AGENT_EXECUTION_KIND : undefined,
      ...(meta?.harness ? { harness: meta.harness } : {}),
      ...(meta?.unavailableHarnessNotice ? { unavailableHarnessNotice: meta.unavailableHarnessNotice } : {}),
    };
  });
  return { defaultId, mainKey, scope, agents };
}

// Merge with existing entry based on latest timestamp to ensure data consistency and avoid overwriting with less complete data.
function mergeSessionEntryIntoCombined(params: {
  cfg: PlayerOneConfig;
  combined: Record<string, SessionEntry>;
  entry: SessionEntry;
  agentId: string;
  canonicalKey: string;
}) {
  const { cfg, combined, entry, agentId, canonicalKey } = params;
  const existing = combined[canonicalKey];

  if (existing && (existing.updatedAt ?? 0) > (entry.updatedAt ?? 0)) {
    combined[canonicalKey] = {
      ...entry,
      ...existing,
      spawnedBy: canonicalizeSpawnedByForAgent(cfg, agentId, existing.spawnedBy ?? entry.spawnedBy),
      // The place is a spawn-path key as spawnedBy is, so whole-map readers see it the same way.
      reportsTo: canonicalizeSpawnedByForAgent(cfg, agentId, existing.reportsTo ?? entry.reportsTo),
    };
  } else {
    combined[canonicalKey] = {
      ...existing,
      ...entry,
      spawnedBy: canonicalizeSpawnedByForAgent(cfg, agentId, entry.spawnedBy ?? existing?.spawnedBy),
      reportsTo: canonicalizeSpawnedByForAgent(cfg, agentId, entry.reportsTo ?? existing?.reportsTo),
    };
  }
}

/**
 * Every agent's sessions, canonicalised into one map. Whoever calls this reads
 * and JSON-parses EVERY row of `sessions.db` (about 600 ms at 7,000 sessions on
 * tenant-1a2b3c4e, synchronously on the shared event loop) -- so the question is
 * always "does this caller need every session, or does it need one?".
 *
 * After #727 there are exactly two kinds of caller left, and a third that is not
 * allowed:
 *
 *  - **The degraded branch of a converted reader.** `listSessionsPageCooperatively`
 *    falls back here when SQLite cannot serve the page. Slow and correct beats
 *    failing, which is the session store's standing fail-open posture.
 *  - **A reader that genuinely has no key and no index to use.**
 *    `resolveSessionKeyForTranscriptFile` is the one: it matches a transcript
 *    PATH against every session, and there is no index on the path. Nothing on a
 *    turn reaches it any more -- only a
 *    listener handed no session key, and every emitter now names one.
 *  - **NOT a gateway session RPC.** `sessions.list`, `sessions.resolve` and
 *    `sessions.usage` each answer with a page or one row, and every question
 *    they ask has a point query or an index behind it. That is enforced, not
 *    asked for: `NO_WHOLE_STORE_FILES` in
 *    `scripts/check-turn-path-whole-reads.mjs` refuses a whole-store call in
 *    those files, with no annotation available to excuse it.
 *
 * The point-query surface, in `config/sessions/store.ts`: `getSessionEntry` /
 * `resolveSessionEntryByKey` for one key, `getManySessionEntries` for a bounded
 * set, `findSessionEntriesBySessionId` / `findSessionEntriesByLabel` /
 * `findSessionEntriesByCanonicalKey` for a lookup, `findChildKeysByParents`
 * for relationships, and `listCombinedSessionEntriesChunk` for a page.
 */
export function loadCombinedSessionStoreForGateway(
  cfg: PlayerOneConfig,
  caller: string,
): {
  storePath: string;
  store: Record<string, SessionEntry>;
} {
  const storeConfig = cfg.session?.store;
  if (storeConfig && !isStorePathTemplate(storeConfig)) {
    const storePath = resolveStorePath(storeConfig);
    const defaultAgentId = normalizeAgentId(resolveDefaultAgentId(cfg));
    // turn-path: whole-read allowed because this function IS the combined-store
    // materialiser; it cannot be judged at its own call site. What is judged is
    // every caller of `loadCombinedSessionStoreForGateway` that sits on the turn
    // path, and the check reaches all of them.
    const store = loadSessionStore(storePath, `combined:${caller}`);
    const combined: Record<string, SessionEntry> = {};
    for (const [key, entry] of Object.entries(store)) {
      const canonicalKey = canonicalizeSessionKeyForAgent(defaultAgentId, key);
      mergeSessionEntryIntoCombined({
        cfg,
        combined,
        entry,
        agentId: defaultAgentId,
        canonicalKey,
      });
    }
    return { storePath, store: combined };
  }

  const targets = resolveAllAgentSessionStoreTargetsSync(cfg);
  const combined: Record<string, SessionEntry> = {};
  for (const target of targets) {
    const agentId = target.agentId;
    const storePath = target.storePath;
    // turn-path: whole-read allowed because it is the same materialiser as
    // above, over the per-agent stores rather than the one configured store.
    const store = loadSessionStore(storePath, `combined:${caller}`);
    for (const [key, entry] of Object.entries(store)) {
      const canonicalKey = canonicalizeSessionKeyForAgent(agentId, key);
      mergeSessionEntryIntoCombined({
        cfg,
        combined,
        entry,
        agentId,
        canonicalKey,
      });
    }
  }

  const storePath = typeof storeConfig === "string" && storeConfig.trim() ? storeConfig.trim() : "(multiple)";
  return { storePath, store: combined };
}

export function getSessionDefaults(cfg: PlayerOneConfig): GatewaySessionsDefaults {
  // No default model (no provider connected): the defaults say so with nulls.
  const resolved = resolveConfiguredModelRef({ cfg });
  const contextTokens =
    cfg.agents?.defaults?.contextTokens ??
    (resolved
      ? resolveContextTokensForModel({ cfg, provider: resolved.provider, model: resolved.model })
      : undefined) ??
    DEFAULT_CONTEXT_TOKENS;
  return {
    modelProvider: resolved?.provider ?? null,
    model: resolved?.model ?? null,
    contextTokens: contextTokens ?? null,
  };
}

/**
 * Per-listing cache of each agent's routed default model (`agentId -> ModelRef | undefined`).
 * Scoped strictly to a single `sessions.list` call so a multi-row page resolves
 * each agent's default route at most once without retaining cross-request state
 * across routing table or pool updates.
 */
export type AgentDefaultModelCache = Map<string, { provider: string; model: string } | undefined>;

function resolveCachedDefaultModelForAgent(
  cfg: PlayerOneConfig,
  agentId: string | undefined,
  cache: AgentDefaultModelCache | undefined,
): { provider: string; model: string } | undefined {
  if (!agentId) {
    return resolveConfiguredModelRef({ cfg });
  }
  if (!cache) {
    return resolveDefaultModelForAgent({ cfg, agentId });
  }
  if (cache.has(agentId)) {
    return cache.get(agentId);
  }
  const resolved = resolveDefaultModelForAgent({ cfg, agentId });
  cache.set(agentId, resolved);
  return resolved;
}

export function resolveSessionModelRef(
  cfg: PlayerOneConfig,
  entry?: SessionEntry | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride">,
  agentId?: string,
  /**
   * What a turn would run when the session has recorded no model and pinned
   * none: the session's route primary, as the runner resolves it. Without it
   * the agent's configured default stands in, which is a different model
   * whenever a rule or chain routes this session elsewhere (GitHub #721).
   */
  routed?: { provider: string; model: string },
  defaultModelCache?: AgentDefaultModelCache,
): { provider?: string; model?: string } {
  // Undefined when nothing routes (no provider connected); the session's own
  // runtime record or pin may still name the model.
  const resolved = routed ?? resolveCachedDefaultModelForAgent(cfg, agentId, defaultModelCache);

  // Prefer the last runtime model recorded on the session entry.
  // This is the actual model used by the latest run and must win over defaults.
  let provider = resolved?.provider;
  let model = resolved?.model;
  const runtimeModel = entry?.model?.trim();
  const runtimeProvider = entry?.modelProvider?.trim();
  if (runtimeModel) {
    if (runtimeProvider) {
      // Provider is explicitly recorded — use it directly. Re-parsing the
      // model string through parseModelRef would incorrectly split OpenRouter
      // vendor-prefixed model names (e.g. model="anthropic/<model>"
      // with provider="openrouter") into { provider: "anthropic" }, discarding
      // the stored OpenRouter provider and causing direct API calls to a
      // provider the user has no credentials for.
      return { provider: runtimeProvider, model: runtimeModel };
    }
    const parsedRuntime = parseModelRef(runtimeModel, provider, cfg);
    if (parsedRuntime) {
      provider = parsedRuntime.provider;
      model = parsedRuntime.model;
    } else {
      model = runtimeModel;
    }
    return { provider, model };
  }

  // Fall back to explicit per-session override (set at spawn/model-patch time),
  // then finally to configured defaults.
  const storedModelOverride = entry?.modelOverride?.trim();
  if (storedModelOverride) {
    const overrideProvider = entry?.providerOverride?.trim() || provider;
    const parsedOverride = parseModelRef(storedModelOverride, overrideProvider, cfg);
    if (parsedOverride) {
      provider = parsedOverride.provider;
      model = parsedOverride.model;
    } else {
      provider = overrideProvider;
      model = storedModelOverride;
    }
  }
  return { provider, model };
}

export type SessionThinkingState = {
  /** The level the winning source names, before the model clamp (what the chip shows). */
  level: string;
  /** The chat set its own level (tier "session" of the ladder). */
  isOverride: boolean;
  /** Which tier of the ladder answered (canon/thinking-precedence.ts). */
  source: ThinkingSource;
  /** When the level came from a chain entry on a rule: that rule. */
  ruleId?: string;
  /**
   * The session's route's per-entry levels keyed by model, so the composer can
   * show each picker row the level it would land on without a second call.
   */
  routeThinking?: Record<string, string>;
};

/**
 * The effort state behind the composer chip, `whoami` and `sessions.patch`:
 * the same ladder every attempt runs (agents/thinking-resolution.ts), with the
 * chat's own level as the session input and the session's route resolved the
 * way the runner resolves it, so a chain entry's level shows before it runs.
 *
 * The model the ladder is asked about is the one the next turn would run: the
 * recorded model, else the pin, else the route's primary. It used to fall back
 * to the agent's configured default instead of the route, so a session whose
 * rule or chain chose another model (a job worker, say) had its per-model
 * default looked up against the wrong model, missed, and showed the global
 * default while the transcript ran at the per-model one (GitHub #721).
 *
 * A coding-harness chat's own effort is on its ACP record, where its harness is sent it from, and no tier of this
 * ladder knows it: a recorded one is the answer.
 */
export function resolveSessionThinkingState(params: {
  cfg: PlayerOneConfig;
  entry?: SessionEntry;
  agentId?: string;
  catalog?: ModelCatalogEntry[];
  /** The session key, for the route: per-chat routes, activations and the key's scope. */
  sessionKey?: string;
}): SessionThinkingState {
  const harnessEffort = sessionEffortOf(params.entry?.acp);
  if (harnessEffort) {
    const fromAgent = params.entry?.acp?.effortFromAgentDefault === true;
    return { level: harnessEffort, isOverride: !fromAgent, source: fromAgent ? "agent-default" : "session" };
  }
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
      agentId: params.agentId,
      sessionId: params.sessionKey,
      ...deriveRoutingContextFromSessionKey(params.sessionKey),
      ...sessionRowAccountInput(params.entry),
    },
  });
  const { provider, model } = resolveSessionModelRef(params.cfg, params.entry, params.agentId, route.primary);
  if (!provider || !model) {
    // No model (no provider connected, nothing pinned): no ladder to read.
    // The chat's own level still shows when it set one.
    const sessionLevel = params.entry?.thinkingLevel;
    return sessionLevel
      ? { level: sessionLevel, isOverride: true, source: "session" }
      : { level: "off", isOverride: false, source: "catalogue" };
  }
  const resolved = resolveAttemptThinking({
    cfg: params.cfg,
    provider,
    model,
    catalog: params.catalog,
    route,
    agentId: params.agentId,
    session: params.entry?.thinkingLevel as ThinkLevel | undefined,
  });
  return {
    level: resolved.requested ?? resolved.level,
    isOverride: resolved.source === "session",
    source: resolved.source,
    ...(resolved.ruleId ? { ruleId: resolved.ruleId } : {}),
    ...(route.thinking ? { routeThinking: route.thinking } : {}),
  };
}

function splitModelRef(ref: string): { provider: string; model: string } {
  const slash = ref.indexOf("/");
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

function resolveModelIdentityFromRaw(
  cfg: PlayerOneConfig,
  rawModel: string | undefined,
  rawProvider?: string,
): { provider?: string; model?: string } | undefined {
  const model = rawModel?.trim();
  const provider = rawProvider?.trim();
  if (!model) {
    return undefined;
  }
  if (provider) {
    return { provider, model };
  }
  const inferredProvider = inferUniqueProviderFromConfiguredModels({ cfg, model });
  if (inferredProvider) {
    return { provider: inferredProvider, model };
  }
  if (model.includes("/")) {
    const parsed = parseModelRef(model, undefined, cfg);
    if (parsed) {
      return { provider: parsed.provider, model: parsed.model };
    }
    const slash = model.indexOf("/");
    if (slash > 0 && slash < model.length - 1) {
      return splitModelRef(model);
    }
  }
  return { model };
}

function resolveRequestedSessionModelRef(
  cfg: PlayerOneConfig,
  entry?:
    | SessionEntry
    | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride" | "acp" | "harnessSubagent">,
  fallbackModelRef?: string,
): { provider?: string; model?: string } | undefined {
  if (entry?.acp) {
    const acpRequested = recordedHarnessRequestedModelRef(entry.acp);
    if (acpRequested) {
      return splitModelRef(acpRequested);
    }
    const rawAcpModel = entry.acp.runtimeOptions?.model?.trim();
    if (rawAcpModel) {
      return resolveModelIdentityFromRaw(cfg, rawAcpModel);
    }
  }
  const overrideModel = entry?.modelOverride?.trim();
  if (overrideModel) {
    const overrideProvider = entry?.providerOverride?.trim();
    if (entry?.acp) {
      const ownRef = recordedHarnessOwnModelRef(
        entry.acp,
        overrideProvider ? `${overrideProvider}/${overrideModel}` : overrideModel,
      );
      if (ownRef) {
        return splitModelRef(ownRef);
      }
    }
    return resolveModelIdentityFromRaw(cfg, overrideModel, overrideProvider);
  }
  const fallback = fallbackModelRef?.trim();
  if (fallback) {
    if (entry?.acp) {
      const ownRef = recordedHarnessOwnModelRef(entry.acp, fallback);
      if (ownRef) {
        return splitModelRef(ownRef);
      }
    }
    return resolveModelIdentityFromRaw(cfg, fallback);
  }
  return undefined;
}

function differingRequestedModel(
  actual: { provider?: string; model?: string },
  requested: { provider?: string; model?: string } | undefined,
): string | undefined {
  const actualModel = actual.model?.trim();
  const requestedModel = requested?.model?.trim();
  if (!actualModel || !requestedModel) {
    return undefined;
  }
  const actualProvider = actual.provider?.trim();
  const requestedProvider = requested?.provider?.trim();
  const sameModel = actualModel.toLowerCase() === requestedModel.toLowerCase();
  const sameProvider =
    !actualProvider || !requestedProvider || actualProvider.toLowerCase() === requestedProvider.toLowerCase();
  if (sameModel && sameProvider) {
    return undefined;
  }
  return requestedProvider ? `${requestedProvider}/${requestedModel}` : requestedModel;
}

function resolveHarnessDefaultModelRef(
  cfg: PlayerOneConfig,
  agentId: string | undefined,
  acpAgent: string | undefined,
): { provider?: string; model?: string } {
  const normalizedAgentId = agentId?.trim() || undefined;
  let row: ReturnType<typeof getAgentHarness>;
  if (normalizedAgentId) {
    try {
      row = getAgentHarness(normalizedAgentId);
    } catch {
      row = undefined;
    }
  }
  const harnessId =
    acpAgent?.trim() ||
    row?.harness?.trim() ||
    (normalizedAgentId && harnessDefinitionOf(normalizedAgentId) ? normalizedAgentId : undefined);
  const definition = harnessDefinitionOf(harnessId);
  const configuredModel = row?.model?.trim();
  if (configuredModel) {
    if (definition?.models.own) {
      const ownRef = ownModelRefOf(definition, configuredModel);
      if (ownRef) {
        return splitModelRef(ownRef);
      }
    } else {
      const parsed = resolveModelIdentityFromRaw(cfg, configuredModel);
      if (parsed) {
        return parsed;
      }
    }
  }
  if (definition?.models.own) {
    const offered =
      (normalizedAgentId ? lastOwnOfferedModels(normalizedAgentId)?.available : undefined) ??
      definition.models.own.known.map((model) => model.value);
    const defaultValue = harnessOwnDefaultModel(definition, offered);
    const defaultRef = ownModelRefOf(definition, defaultValue);
    if (defaultRef) {
      return splitModelRef(defaultRef);
    }
  }
  return {};
}

export function resolveSessionModelIdentityRef(
  cfg: PlayerOneConfig,
  entry?:
    | SessionEntry
    | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride" | "acp" | "harnessSubagent">,
  agentId?: string,
  fallbackModelRef?: string,
  defaultModelCache?: AgentDefaultModelCache,
  transcriptModel?: { provider?: string; model?: string },
  sessionKey?: string,
): { provider?: string; model?: string } {
  const fromTranscript = resolveModelIdentityFromRaw(cfg, transcriptModel?.model, transcriptModel?.provider);
  const fromEntry = resolveModelIdentityFromRaw(cfg, entry?.model, entry?.modelProvider);

  // A coding-harness chat's turns write the actual ran model to its transcript on every step, never to `entry.model`,
  // and `acp.currentModel` may not yet be persisted (or may lag a mid-turn switch). Prefer the latest turn's transcript
  // model first, then `entry.model`, then the ACP record (`currentModel`, else `runtimeOptions.model`), then the
  // harness's own default model (from its agent_harness row or definition), and never fall through to the instance's
  // embedded route default — a model an ACP harness session never ran. Guard on `isAcpSessionKey(sessionKey)` too so
  // even an `:acp:` row lacking `entry.acp` never inherits the gateway's chat default.
  const isAcpSession = Boolean(entry?.acp || isAcpSessionKey(sessionKey));
  if (isAcpSession) {
    const ownSignIn = isOwnSignInHarnessMeta(entry?.acp);
    if (fromTranscript) {
      if (!fromTranscript.provider && ownSignIn && entry?.acp) {
        const ownRef = recordedHarnessOwnModelRef(entry.acp, fromTranscript.model);
        if (ownRef) {
          return splitModelRef(ownRef);
        }
      }
      return fromTranscript;
    }
    if (fromEntry) {
      return fromEntry;
    }
    if (entry?.acp) {
      const harnessRef = recordedHarnessModelRef(entry.acp);
      if (harnessRef) {
        return splitModelRef(harnessRef);
      }
    }
    const overrideModel = entry?.modelOverride?.trim();
    if (overrideModel) {
      const overrideProvider = entry?.providerOverride?.trim();
      if (entry?.acp) {
        const ownRef = recordedHarnessOwnModelRef(
          entry.acp,
          overrideProvider ? `${overrideProvider}/${overrideModel}` : overrideModel,
        );
        if (ownRef) {
          return splitModelRef(ownRef);
        }
      }
      if (!ownSignIn) {
        const parsedOverride = resolveModelIdentityFromRaw(cfg, overrideModel, overrideProvider);
        if (parsedOverride) {
          return parsedOverride;
        }
      }
    }
    const fallbackRef = fallbackModelRef?.trim();
    if (fallbackRef) {
      if (entry?.acp) {
        const ownRef = recordedHarnessOwnModelRef(entry.acp, fallbackRef);
        if (ownRef) {
          return splitModelRef(ownRef);
        }
      }
      if (!ownSignIn) {
        const parsedFallback = resolveModelIdentityFromRaw(cfg, fallbackRef);
        if (parsedFallback) {
          return parsedFallback;
        }
      }
    }
    return resolveHarnessDefaultModelRef(cfg, agentId, entry?.acp?.agent);
  }

  if (fromEntry) {
    return fromEntry;
  }
  if (fromTranscript) {
    return fromTranscript;
  }
  // A coding harness's own subagent runs where its harness puts it, not on Arc's route: one that runs on its parent's
  // model has it written on its row (`harness-subagent-session.ts`, read above), and any other names none. The route
  // default is a model it never ran, so it lists no model; its row still names its harness (`harnessSubagent`).
  if (entry?.harnessSubagent) {
    return {};
  }
  const fallbackRef = fallbackModelRef?.trim();
  if (fallbackRef) {
    const parsedFallback = parseModelRef(fallbackRef, undefined, cfg);
    if (parsedFallback) {
      return { provider: parsedFallback.provider, model: parsedFallback.model };
    }
    const inferredProvider = inferUniqueProviderFromConfiguredModels({
      cfg,
      model: fallbackRef,
    });
    if (inferredProvider) {
      return { provider: inferredProvider, model: fallbackRef };
    }
    return { model: fallbackRef };
  }
  const resolved = resolveSessionModelRef(cfg, entry, agentId, undefined, defaultModelCache);
  return { provider: resolved.provider, model: resolved.model };
}

function projectGatewaySessionTarget(
  sessionKey: string,
  entry: SessionEntry | undefined,
): GatewaySessionTargetView | undefined {
  const read = readSessionTarget({ sessionKey, entry });
  if (read.status === "absent") {
    return undefined;
  }
  if (read.status === "invalid") {
    return { kind: "unreadable" };
  }
  if (read.target.kind === "native") {
    return { kind: "native", harness: read.target.harness };
  }
  if (read.target.place.kind === "gateway") {
    return {
      kind: "harness",
      harness: read.target.harness,
      place: "gateway",
    };
  }
  return {
    kind: "harness",
    harness: read.target.harness,
    place: "sidekick",
    computer: {
      name: read.target.place.name,
      nodeId: read.target.place.nodeId,
    },
    ...(read.target.signIn?.home ? { signInHome: read.target.signIn.home } : {}),
  };
}

export function buildGatewaySessionRow(params: {
  cfg: PlayerOneConfig;
  storePath: string;
  store: Record<string, SessionEntry>;
  key: string;
  entry?: SessionEntry;
  now?: number;
  includeDerivedTitles?: boolean;
  includeLastMessage?: boolean;
  includeRelationships?: boolean;
  includeTranscriptUsageFallback?: boolean;
  /**
   * Shared by every row of one listing, so the call as a whole parses at most
   * this many uncached transcripts for the usage fallback.
   */
  transcriptUsageBudget?: TranscriptReadBudget;
  /**
   * Let a row whose cost is stored nowhere have its transcript summed off the
   * event loop, for a later call to show. For listings, which run on demand. A
   * broadcast leaves it off: it fires on every patch and turn start.
   */
  sumTranscriptUsage?: boolean;
  /** Bulk callers pass this to avoid per-row store and runs-snapshot scans. */
  relationshipIndex?: SessionRelationshipIndex;
  /**
   * Per-listing cache of each agent's routed default model, created fresh for
   * each listing call so multi-row listings never re-run `resolveRoute` per row.
   */
  agentDefaultModelCache?: AgentDefaultModelCache;
}): GatewaySessionRow {
  const { cfg, storePath, store, key, entry } = params;
  const now = params.now ?? Date.now();
  const updatedAt = entry?.updatedAt ?? null;
  const parsed = parseGroupKey(key);
  const channel = entry?.channel ?? parsed?.channel;
  const subject = entry?.subject;
  const groupChannel = entry?.groupChannel;
  const space = entry?.space;
  const id = parsed?.id;
  const origin = entry?.origin;
  const originLabel = origin?.label;
  const displayName =
    entry?.displayName ??
    (channel
      ? buildGroupDisplayName({
          provider: channel,
          subject,
          groupChannel,
          space,
          id,
          key,
        })
      : undefined) ??
    entry?.label ??
    originLabel;
  const deliveryFields = normalizeSessionDeliveryFields(entry);
  const parsedAgent = parseAgentSessionKey(key);
  const sessionAgentId = normalizeAgentId(parsedAgent?.agentId ?? resolveDefaultAgentId(cfg));
  const subagentRun =
    params.includeRelationships === false
      ? undefined
      : params.relationshipIndex
        ? (params.relationshipIndex.runByChildSessionKey.get(key) ?? null)
        : getSubagentRunByChildSessionKey(key);
  const subagentStatus = subagentRun ? resolveSubagentSessionStatus(subagentRun) : undefined;
  const subagentStartedAt = subagentRun ? getSubagentSessionStartedAt(subagentRun) : undefined;
  const subagentEndedAt = subagentRun ? subagentRun.endedAt : undefined;
  const subagentRuntimeMs = subagentRun ? resolveSessionRuntimeMs(subagentRun, now) : undefined;
  const initialModel = resolveSessionModelIdentityRef(
    cfg,
    entry,
    sessionAgentId,
    subagentRun?.model,
    params.agentDefaultModelCache,
    undefined,
    key,
  );
  const needsTranscriptModel = Boolean((entry?.acp || isAcpSessionKey(key)) && !entry?.model?.trim());
  const needsTranscriptCost =
    resolveEstimatedSessionCostUsd({
      cfg,
      provider: initialModel.provider,
      model: initialModel.model,
      entry,
    }) === undefined;
  const transcriptUsage =
    params.includeTranscriptUsageFallback !== false &&
    (needsTranscriptModel ||
      resolvePositiveNumber(resolveFreshSessionTotalTokens(entry)) === undefined ||
      resolvePositiveNumber(entry?.contextTokens) === undefined ||
      needsTranscriptCost)
      ? resolveTranscriptUsageFallback({
          cfg,
          key,
          entry,
          storePath,
          fallbackProvider: initialModel.provider,
          fallbackModel: initialModel.model,
          budget: params.transcriptUsageBudget,
          // The cost is the only figure of a row that needs the whole file.
          scan: params.sumTranscriptUsage === true && needsTranscriptCost,
        })
      : null;
  const resolvedModel = transcriptUsage?.model
    ? resolveSessionModelIdentityRef(
        cfg,
        entry,
        sessionAgentId,
        subagentRun?.model,
        params.agentDefaultModelCache,
        {
          provider: transcriptUsage.modelProvider,
          model: transcriptUsage.model,
        },
        key,
      )
    : initialModel;
  const modelProvider = resolvedModel.provider;
  const model = resolvedModel.model;
  const requestedModel = differingRequestedModel(
    resolvedModel,
    resolveRequestedSessionModelRef(cfg, entry, subagentRun?.model),
  );
  const totalTokens =
    resolvePositiveNumber(resolveFreshSessionTotalTokens(entry)) ?? resolvePositiveNumber(transcriptUsage?.totalTokens);
  const totalTokensFresh =
    typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0
      ? true
      : transcriptUsage?.totalTokensFresh === true;
  const childSessions =
    params.includeRelationships === false ? undefined : resolveChildSessionKeys(key, store, params.relationshipIndex);
  const estimatedCostUsd =
    resolveEstimatedSessionCostUsd({
      cfg,
      provider: modelProvider,
      model,
      entry,
    }) ?? resolveNonNegativeNumber(transcriptUsage?.estimatedCostUsd);
  const contextTokens =
    resolvePositiveNumber(entry?.contextTokens) ??
    resolvePositiveNumber(transcriptUsage?.contextTokens) ??
    resolvePositiveNumber(
      resolveContextTokensForModel({
        cfg,
        provider: modelProvider,
        model,
      }),
    );

  let derivedTitle: string | undefined;
  let lastMessagePreview: string | undefined;
  if (entry?.sessionId && (params.includeDerivedTitles || params.includeLastMessage)) {
    const fields = readSessionTitleFieldsFromTranscript(entry.sessionId, storePath, entry.sessionFile, sessionAgentId);
    if (params.includeDerivedTitles) {
      derivedTitle = deriveSessionTitle(entry, fields.firstUserMessage);
    }
    if (params.includeLastMessage && fields.lastMessagePreview) {
      lastMessagePreview = fields.lastMessagePreview;
    }
  }

  const turnHold = getTurnHoldForSession(key);
  const sessionTarget = projectGatewaySessionTarget(key, entry);
  const harnessChosenBy =
    sessionTarget && sessionTarget.kind !== "unreadable" ? readHarnessChosenBy(entry?.harnessChosenBy) : undefined;
  return {
    key,
    spawnedBy: entry?.spawnedBy,
    kind: classifySessionKey(key, entry),
    label: entry?.label,
    title: entry?.title,
    titleSource: entry?.titleSource,
    titleUpdatedAt: entry?.titleUpdatedAt,
    displayName,
    derivedTitle,
    lastMessagePreview,
    channel,
    subject,
    groupChannel,
    space,
    chatType: entry?.chatType,
    origin,
    updatedAt,
    sessionId: entry?.sessionId,
    playerOneSessionVersion: entry?.playerOneSessionVersion,
    systemSent: entry?.systemSent,
    abortedLastRun: entry?.abortedLastRun,
    thinkingLevel: entry?.thinkingLevel,
    fastMode: shownChatFastMode(entry),
    verboseLevel: entry?.verboseLevel,
    reasoningLevel: entry?.reasoningLevel,
    elevatedLevel: entry?.elevatedLevel,
    sendPolicy: entry?.sendPolicy,
    inputTokens: entry?.inputTokens,
    outputTokens: entry?.outputTokens,
    totalTokens,
    totalTokensFresh,
    estimatedCostUsd,
    status: turnHold
      ? "paused"
      : entry?.status === "waiting" && entry.waiting && entry.waiting.until > Date.now()
        ? "waiting"
        : subagentRun
          ? subagentStatus
          : entry?.status,
    ...(turnHold ? { pauseReason: turnHold.pauseReason } : {}),
    startedAt: subagentRun ? subagentStartedAt : entry?.startedAt,
    endedAt: subagentRun ? subagentEndedAt : entry?.endedAt,
    runtimeMs: subagentRun ? subagentRuntimeMs : entry?.runtimeMs,
    // Who is above this session NOW, from the one reader of it (`leadKeyOf`): a moved or
    // reparented session reports to its new manager, while `spawnedBy` above stays as
    // history, who started it. The stored `parentSessionKey` field is one input to the
    // lead, so a dashboard child still reads its parent here.
    parentSessionKey: leadKeyOf(entry) ?? undefined,
    childSessions,
    responseUsage: entry?.responseUsage,
    modelProvider,
    model,
    ...(requestedModel ? { requestedModel } : {}),
    contextTokens,
    deliveryContext: deliveryFields.deliveryContext,
    lastChannel: deliveryFields.lastChannel ?? entry?.lastChannel,
    lastTo: deliveryFields.lastTo ?? entry?.lastTo,
    lastAccountId: deliveryFields.lastAccountId ?? entry?.lastAccountId,
    // Whichever provider it was on: a harness session's row model is its harness's, not its pin's provider. The
    // account that served the last turn comes first, with the override beside it when a fallback or a limit moved it.
    providerAccount: resolveSessionAccount(entry),
    // The chat's own pool, only when it has one: the row then says what was stored, never what is in force.
    ...(entry?.poolId ? { poolId: entry.poolId } : {}),
    ...(entry?.poolId && entry.poolAssignedBy ? { poolAssignedBy: entry.poolAssignedBy } : {}),
    ...(entry?.poolId && entry.poolCoversChildren !== undefined
      ? { poolCoversChildren: entry.poolCoversChildren }
      : {}),
    loadedTools: entry?.loadedTools,
    loadedSkills: entry?.loadedSkills,
    ...(sessionTarget ? { sessionTarget } : {}),
    ...(harnessChosenBy ? { harnessChosenBy } : {}),
  };
}

export function loadGatewaySessionRow(
  sessionKey: string,
  options?: {
    includeDerivedTitles?: boolean;
    includeLastMessage?: boolean;
    includeRelationships?: boolean;
    includeTranscriptUsageFallback?: boolean;
    now?: number;
  },
): GatewaySessionRow | null {
  const { cfg, storePath, store, entry, canonicalKey } = loadSessionEntry(sessionKey);
  if (!entry) {
    return null;
  }
  return buildGatewaySessionRow({
    cfg,
    storePath,
    store,
    key: canonicalKey,
    entry,
    now: options?.now,
    includeDerivedTitles: options?.includeDerivedTitles,
    includeLastMessage: options?.includeLastMessage,
    includeRelationships: options?.includeRelationships,
    includeTranscriptUsageFallback: options?.includeTranscriptUsageFallback,
  });
}

export interface SessionGroupMember {
  key: string;
  sessionId?: string;
  agentId: string;
  parentKey?: string;
  parentRelation?: "spawnedBy" | "parentSessionKey";
  childKeys: string[];
  role: "root" | "child";
  depth: number;
  label?: string;
  displayName?: string;
  /** One sentence saying what this chat is for, from the agent that spawned
   * it. Shown under the name on every team surface; absent when nobody
   * described the chat. */
  description?: string;
  /** The chat's own line about what it is doing now (arc); absent until it sets one. */
  statusLine?: string;
  /** A manager's stop halted this chat (arc): when, and who; absent otherwise. */
  haltedAt?: number;
  haltedBy?: string;
  /**
   * Arc's team id and the teams it leads (`sessions/arc-team.ts`), and the
   * chat's own role, free text (`SessionEntry.role`, `sessions/session-role.ts`),
   * named apart from `role` above, which is its place in this group; absent when none.
   */
  arcTeam?: string;
  sessionRole?: string;
  arcTeamsLed?: string[];
  /** The operator's go-ahead for the arc this chat leads (`sessions/arc-approval.ts`); absent when none. */
  arcApprovedAt?: number;
  /**
   * Whether this chat is an arc's main chat, only on a top row a team read
   * judged (`chat-catalog/session-team-arc-main.ts`); absent when the read did
   * not look, which says nothing either way.
   */
  arcMain?: boolean;
  task?: string;
  status?: string;
  pauseReason?: TurnPauseReason;
  startedAt?: number;
  endedAt?: number;
  /** Total time the member has been working, live for a running one (the
   * registry's accumulated runtime plus the current stretch), else the
   * timing persisted on the session entry. Feeds the strip's popups. */
  runtimeMs?: number;
  /** ACP coding-harness runtime facts for `agent:*:acp:*` members. Absent when
   * the session has no ACP runtime metadata (for example after `/acp close`
   * cleared it) -- the UI treats that absence as "session ended". A dead
   * queue owner is NOT ended: the meta persists and the next prompt revives
   * the session, so `state` alone never means unusable. */
  /** One of a coding harness's own subagents, run by the harness chat `parentSessionKey` names: read-only. */
  harnessSubagent?: { harness: string; parentSessionKey: string };
  acp?: {
    agent: string;
    mode: "persistent" | "oneshot";
    state: "idle" | "running" | "error";
    /** Session working directory (runtime-options override wins). Scalar for
     * the card subtitle; absent when the session has no recorded cwd. */
    cwd?: string;
    /** The model the harness reports as current, in its own namespace (not a
     * catalogue ref), as the ACP runtime last stated it (old tracker #852).
     * Absent when the harness names none. */
    currentModel?: string;
  };
}

export interface SessionGroupResult {
  rootKey: string;
  activeKey: string;
  members: SessionGroupMember[];
}

const MAX_SESSION_GROUP_MEMBERS = 10_000;
const DEFAULT_SESSION_GROUP_TIMEOUT_MS = 10_000;

export type SessionGroupTraversalProgress = {
  phase: "initial" | "ancestor" | "descendant";
  members: number;
};

export type SessionGroupOptions = {
  /**
   * Keep the chats in the Trash as well. Off by default: a chat in the Trash
   * has left its parent's live tree, so the tree the sidebar, the strip and a
   * move to the Trash read is the live one. Only a check that something still
   * EXISTS under a chat (permanent deletion, the purge's linked-child check, the
   * ghost-row proof, the UI's forced purge) asks for them.
   */
  includeTrashed?: boolean;
};

function resolveGroupParentKey(
  key: string,
  store: Record<string, SessionEntry>,
  runByChildSessionKey?: SubagentRunLookup,
): string | undefined {
  const storedParent = leadKeyOf(store[key]);
  if (storedParent) {
    return storedParent;
  }
  const run = runByChildSessionKey ? runByChildSessionKey.get(key.trim()) : getSubagentRunByChildSessionKey(key);
  return run?.requesterSessionKey?.trim() || undefined;
}

/**
 * Every agent store a combined gateway read spans: the one configured store
 * when `session.store` names a file, otherwise every discovered agent store.
 */
export function resolveGatewaySessionStoreTargets(cfg: PlayerOneConfig): SessionStoreTarget[] {
  const storeConfig = cfg.session?.store;
  if (storeConfig && !isStorePathTemplate(storeConfig)) {
    return [
      {
        agentId: resolveDefaultStoreAgentId(cfg),
        storePath: resolveStorePath(storeConfig),
      },
    ];
  }
  return resolveAllAgentSessionStoreTargetsSync(cfg);
}

const resolveSessionGroupStoreTargets = resolveGatewaySessionStoreTargets;

function loadSessionGroupEntry(params: {
  cfg: PlayerOneConfig;
  key: string;
  store: Record<string, SessionEntry>;
  misses: Set<string>;
}): SessionEntry | undefined {
  const canonicalKey = resolveSessionStoreKey({
    cfg: params.cfg,
    sessionKey: params.key,
  });
  if (params.store[canonicalKey]) {
    return params.store[canonicalKey];
  }
  if (params.misses.has(canonicalKey)) {
    return undefined;
  }
  const agentId = resolveSessionStoreAgentId(params.cfg, canonicalKey);
  const parsed = parseAgentSessionKey(canonicalKey);
  const lookupKeys = parsed?.rest ? [params.key, parsed.rest] : [params.key];
  for (const key of lookupKeys) {
    const { match } = resolveGatewaySessionStoreLookup({
      cfg: params.cfg,
      key,
      canonicalKey,
      agentId,
      pointQuery: true,
    });
    if (match) {
      mergeSessionEntryIntoCombined({
        cfg: params.cfg,
        combined: params.store,
        entry: match.entry,
        agentId,
        canonicalKey,
      });
      return params.store[canonicalKey];
    }
  }
  params.misses.add(canonicalKey);
  return undefined;
}

/**
 * The store entries for a BOUNDED set of chat keys, across the agents that own
 * them.
 *
 * One batched point query per agent store (`SessionStore.getMany`, an indexed
 * read of exactly the keys asked for), so this reads no more rows than it is
 * handed and never materialises an agent's map. Callers pass the keys they are
 * about to answer with: a team's lead chain plus one page of helpers, or one
 * page of catalogue rows.
 */
export function loadSessionEntriesForKeys(keys: readonly string[], cfg: PlayerOneConfig): Record<string, SessionEntry> {
  const byAgent = new Map<string, string[]>();
  for (const key of keys) {
    const agentId = parseAgentSessionKey(key)?.agentId;
    if (!agentId) {
      continue;
    }
    const list = byAgent.get(agentId);
    if (list) {
      list.push(key);
    } else {
      byAgent.set(agentId, [key]);
    }
  }
  const store: Record<string, SessionEntry> = {};
  for (const [agentId, agentKeys] of byAgent) {
    try {
      const storePath = resolveStorePath(cfg.session?.store, { agentId });
      for (const [key, entry] of SessionStore.getMany(storePath, agentKeys)) {
        store[key] = entry;
      }
    } catch {
      // A store we cannot read yields members without entry detail rather than
      // no answer at all.
    }
  }
  return store;
}

/**
 * What each of these chats is FOR, in one sentence, from the agent that spawned
 * it.
 *
 * The one source is the session entry's `description`, written through
 * `sessions.patch` by the three spawn paths and resolved by
 * `sessions/spawn-chat-identity.ts`. It is deliberately not a catalogue column,
 * so every surface that shows a description reads the entry: the team rows
 * through `buildSessionGroupMember` below, and `session_index.list` through
 * this function. Two readers, one fact, so a job chat can no longer carry a
 * description on `session_team.tree` and nothing on its catalogue row (0.3.244
 * shakedown, abnormality 11).
 *
 * A key with no description is absent from the map rather than present and
 * empty, so a caller can attach the field only where there is one. The caller
 * loads the entries, so a page that needs more of them reads them once.
 */
export function readChatDescriptions(entries: Record<string, SessionEntry>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, entry] of Object.entries(entries)) {
    const description = entry.description?.trim();
    if (description) {
      out.set(key, description);
    }
  }
  return out;
}

/**
 * Build one member row.
 *
 * Exported so `session_team.get` produces rows through the SAME builder as
 * `session_group.get`. The strip's status pills, timelines and ordering all
 * read these fields with a precedence (live run first, session entry second)
 * that is easy to re-derive slightly differently and impossible to notice: one
 * builder is the only way the two surfaces cannot drift.
 */
export function buildSessionGroupMember(params: {
  key: string;
  depth: number;
  parentKey: string | undefined;
  childKeys: string[];
  store: Record<string, SessionEntry>;
  cfg: PlayerOneConfig;
  runByChildSessionKey?: SubagentRunLookup;
}): SessionGroupMember {
  const { key, depth, parentKey, childKeys, store, cfg, runByChildSessionKey } = params;
  const entry = store[key];
  const run = runByChildSessionKey
    ? (runByChildSessionKey.get(key.trim()) ?? null)
    : getSubagentRunByChildSessionKey(key);
  const agentId = normalizeAgentId(parseAgentSessionKey(key)?.agentId ?? resolveDefaultAgentId(cfg));
  const turnHold = getTurnHoldForSession(key);
  return {
    key,
    sessionId: entry?.sessionId,
    agentId,
    parentKey,
    parentRelation: leadLinkOf(entry)?.relation ?? (run && parentKey ? "spawnedBy" : undefined),
    childKeys,
    role: depth === 0 ? "root" : "child",
    depth,
    label: entry?.label ?? run?.label,
    displayName: entry?.displayName,
    description: entry?.description,
    ...(entry?.statusLine ? { statusLine: entry.statusLine } : {}),
    ...(typeof entry?.haltedAt === "number" ? { haltedAt: entry.haltedAt, haltedBy: entry.haltedBy } : {}),
    ...(entry?.arcTeam ? { arcTeam: entry.arcTeam } : {}),
    ...(entry?.role ? { sessionRole: entry.role } : {}),
    ...(entry?.arcTeamsLed?.length ? { arcTeamsLed: entry.arcTeamsLed } : {}),
    ...(typeof entry?.arcApprovedAt === "number" ? { arcApprovedAt: entry.arcApprovedAt } : {}),
    task: run?.task,
    status: turnHold
      ? "paused"
      : entry?.status === "waiting" && entry.waiting && entry.waiting.until > Date.now()
        ? "waiting"
        : run
          ? resolveSubagentSessionStatus(run)
          : entry?.status,
    ...(turnHold ? { pauseReason: turnHold.pauseReason } : {}),
    startedAt: run ? getSubagentSessionStartedAt(run) : entry?.startedAt,
    endedAt: run ? run.endedAt : entry?.endedAt,
    runtimeMs: run ? resolveSessionRuntimeMs(run, Date.now()) : entry?.runtimeMs,
    ...(entry?.harnessSubagent ? { harnessSubagent: entry.harnessSubagent } : {}),
    ...(entry?.acp
      ? {
          acp: {
            agent: entry.acp.agent,
            mode: entry.acp.mode,
            state: entry.acp.state,
            // Working directory for the card subtitle (basename shown in the
            // UI). One scalar on the existing request/response row; the
            // runtime-options override wins, mirroring resolveAcpSessionCwd.
            ...(entry.acp.runtimeOptions?.cwd?.trim() || entry.acp.cwd?.trim()
              ? {
                  cwd: entry.acp.runtimeOptions?.cwd?.trim() || entry.acp.cwd?.trim(),
                }
              : {}),
            ...(entry.acp.currentModel ? { currentModel: entry.acp.currentModel } : {}),
          },
        }
      : {}),
  };
}

/**
 * Resolve the session-group tree for a key: walk up the parent link to the
 * root, then walk down through each node's forward children index (with the
 * subagent registry as backstop). Returns every node in the group with its
 * parent/child links so the UI can render the tree relative to `activeKey`.
 * Reads stored links only -- never scans transcripts.
 *
 * A chat in the Trash (its current generation captured there) is left out with
 * everything under it, unless `includeTrashed`: trashed on its own, a child
 * stays linked to its parent in the store, and the tree that kept it made every
 * later move of the parent name it (roll 53). The asked-for chat and the chain
 * above it always stay, so a trashed chat still answers its own group.
 * Restored, it is back, since the store link never went.
 */
function* traverseSessionGroup(
  sessionKey: string,
  options: SessionGroupOptions & {
    preloadedRunIndex?: ReturnType<typeof getSubagentRunRelationshipIndex>;
    preloadedStore?: Record<string, SessionEntry>;
    preloadedMisses?: Set<string>;
  } = {},
): Generator<SessionGroupTraversalProgress, SessionGroupResult | null, void> {
  const initStart = Date.now();
  const cfg = loadConfig();
  const activeKey = resolveSessionStoreKey({ cfg, sessionKey });
  const targets = resolveSessionGroupStoreTargets(cfg);
  // Build the subagent run relationship index once for the whole walk:
  // listSubagentRunsForController and getSubagentRunByChildSessionKey each take
  // a fresh snapshot of runs.json and scan it, turning a 500-member group into
  // 1,000+ full scans (T-f9d4bc7479f0).
  const runIndex = options.preloadedRunIndex ?? getSubagentRunRelationshipIndex();
  const store: Record<string, SessionEntry> = options.preloadedStore ?? {};
  const misses = options.preloadedMisses ?? new Set<string>();
  const dbChildrenByParent = new Map<string, string[]>();
  const childKeysByParent = new Map<string, string[]>();
  const getEntry = (key: string) => loadSessionGroupEntry({ cfg, key, store, misses });

  // Batch-load persisted children for one BFS level (or a single uncached key)
  // using a single `ensureSessionStoreMigrated` pass and chunked `IN (...)`
  // queries on `idx_sessions_lead` instead of one SQLite query per node.
  const fetchDbChildrenBatch = (parentKeys: readonly string[]): void => {
    const uncached = parentKeys.filter((key) => !dbChildrenByParent.has(key));
    if (uncached.length === 0) {
      return;
    }
    for (const key of uncached) {
      dbChildrenByParent.set(key, []);
    }
    const grouped = SessionStore.findChildrenBatch(targets, uncached);
    for (const [parentKey, children] of grouped) {
      const bucket = dbChildrenByParent.get(parentKey);
      if (!bucket) {
        continue;
      }
      for (const child of children) {
        const childKey = canonicalizeSessionKeyForAgent(child.agentId, child.sessionKey);
        mergeSessionEntryIntoCombined({
          cfg,
          combined: store,
          entry: child.entry,
          agentId: child.agentId,
          canonicalKey: childKey,
        });
        misses.delete(childKey);
        bucket.push(childKey);
      }
    }
  };

  const collectCandidateChildKeys = (key: string): string[] => {
    const cached = childKeysByParent.get(key);
    if (cached) {
      return cached;
    }
    const childKeys = new Set<string>();
    const entry = getEntry(key);
    if (entry && Array.isArray(entry.childSessionKeys)) {
      for (const childKey of entry.childSessionKeys) {
        if (typeof childKey === "string" && childKey.trim()) {
          const resolved = resolveSessionStoreKey({ cfg, sessionKey: childKey });
          // A child a move gave another manager may still be in this list: it
          // is in that manager's tree now, and goes with it, not with this one.
          const lead = leadKeyOf(getEntry(resolved));
          if (!lead || resolveSessionStoreKey({ cfg, sessionKey: lead }) === key) {
            childKeys.add(resolved);
          }
        }
      }
    }
    for (const run of runIndex.runsByController.get(key.trim()) ?? []) {
      if (typeof run.childSessionKey === "string" && run.childSessionKey.trim()) {
        childKeys.add(resolveSessionStoreKey({ cfg, sessionKey: run.childSessionKey }));
      }
    }
    for (const childKey of dbChildrenByParent.get(key) ?? []) {
      childKeys.add(childKey);
    }
    childKeys.delete(key);
    const resolved = [...childKeys];
    childKeysByParent.set(key, resolved);
    return resolved;
  };

  recordLoopHolder("rpc:session_group.get", Date.now() - initStart);
  // The RPC wrapper yields here and between graph levels. The synchronous
  // internal wrapper consumes the same traversal without yielding.
  yield { phase: "initial", members: 0 };

  const activeEntry = getEntry(activeKey);
  const activeRun = runIndex.runByChildSessionKey.get(activeKey.trim());
  if (!activeEntry && !activeRun) {
    fetchDbChildrenBatch([activeKey]);
    if (collectCandidateChildKeys(activeKey).length === 0) {
      return null;
    }
  }

  // Walk up to the group root via the child-side parent link.
  let rootKey = activeKey;
  let parentOf = resolveGroupParentKey(activeKey, store, runIndex.runByChildSessionKey);
  const ancestorSeen = new Set<string>([activeKey]);
  while (parentOf && !ancestorSeen.has(parentOf)) {
    ancestorSeen.add(parentOf);
    rootKey = parentOf;
    getEntry(parentOf);
    parentOf = resolveGroupParentKey(parentOf, store, runIndex.runByChildSessionKey);
    yield { phase: "ancestor", members: 0 };
  }

  // The asked-for chat and its chain stay, under either spelling of a stored
  // parent link. A chat that never had a generation is in the Trash when its
  // record captured none, as the catalogue's live-row rule reads it. A probe
  // that fails proves nothing, so the chat stays in the tree.
  const activePath = new Set(
    [...ancestorSeen].flatMap((key) => [key, resolveSessionStoreKey({ cfg, sessionKey: key })]),
  );

  // Walk down from the root level by level, batching both child-row SQLite
  // lookups and `trash_index` probes per BFS depth.
  const members: SessionGroupMember[] = [];
  const visited = new Set<string>();
  let currentLevel: Array<{ key: string; depth: number; parentKey?: string }> = [{ key: rootKey, depth: 0 }];
  const scheduled = new Set<string>([rootKey]);
  while (currentLevel.length > 0) {
    const levelNodes = currentLevel.filter((node) => !visited.has(node.key));
    if (levelNodes.length === 0) {
      break;
    }
    const levelStart = Date.now();
    for (const node of levelNodes) {
      visited.add(node.key);
    }
    fetchDbChildrenBatch(levelNodes.map((node) => node.key));
    const candidatesByNode = levelNodes.map((node) => ({
      node,
      candidates: collectCandidateChildKeys(node.key),
    }));

    let trashedSessionIdsByKey: Map<string, string> | null = null;
    if (!options.includeTrashed) {
      const keysToCheck: string[] = [];
      const seenKeys = new Set<string>();
      for (const { candidates } of candidatesByNode) {
        for (const childKey of candidates) {
          if (!activePath.has(childKey) && !seenKeys.has(childKey)) {
            seenKeys.add(childKey);
            keysToCheck.push(childKey);
          }
        }
      }
      if (keysToCheck.length > 0) {
        try {
          trashedSessionIdsByKey = getTrashedChatCurrentSessionIds(keysToCheck);
        } catch {
          trashedSessionIdsByKey = null;
        }
      }
    }

    const isChildTrashed = (childKey: string): boolean => {
      if (options.includeTrashed || activePath.has(childKey) || !trashedSessionIdsByKey) {
        return false;
      }
      const trashedSessionId = trashedSessionIdsByKey.get(childKey);
      if (trashedSessionId === undefined) {
        return false;
      }
      const sessionId = getEntry(childKey)?.sessionId?.trim();
      return sessionId ? trashedSessionId === sessionId : trashedSessionId.trim() === "";
    };

    const nextLevel: Array<{ key: string; depth: number; parentKey?: string }> = [];
    for (const { node, candidates } of candidatesByNode) {
      const childKeys = candidates.filter((childKey) => !isChildTrashed(childKey));
      members.push(
        buildSessionGroupMember({
          key: node.key,
          depth: node.depth,
          parentKey: node.parentKey,
          childKeys,
          store,
          cfg,
          runByChildSessionKey: runIndex.runByChildSessionKey,
        }),
      );
      for (const ck of childKeys) {
        if (scheduled.has(ck)) {
          continue;
        }
        if (scheduled.size >= MAX_SESSION_GROUP_MEMBERS) {
          throw new Error(`session group exceeds the safe traversal limit (${MAX_SESSION_GROUP_MEMBERS})`);
        }
        scheduled.add(ck);
        nextLevel.push({ key: ck, depth: node.depth + 1, parentKey: node.key });
      }
    }
    recordLoopHolder("rpc:session_group.get", Date.now() - levelStart);
    currentLevel = nextLevel;
    yield { phase: "descendant", members: members.length };
  }
  return { rootKey, activeKey, members };
}

export function loadSessionGroup(sessionKey: string, options: SessionGroupOptions = {}): SessionGroupResult | null {
  const traversal = traverseSessionGroup(sessionKey, options);
  let step = traversal.next();
  while (!step.done) {
    step = traversal.next();
  }
  return step.value;
}

const SESSION_GROUP_CACHE_TTL_MS = 2_000;
const SESSION_GROUP_CACHE_MAX_ENTRIES = 16;

type SessionGroupCacheEntry = {
  mutationStamp: string;
  cachedAtMs: number;
  result: SessionGroupResult | null;
  memberKeys: ReadonlySet<string> | null;
  scopeKey: string;
  rootKey: string;
  includeTrashed: boolean;
  isolated: boolean;
};

type SessionGroupInFlightEntry = {
  promise: Promise<SessionGroupResult | null>;
  progressListeners: Set<(progress: SessionGroupTraversalProgress) => void>;
};

type SessionGroupCacheState = {
  entries: Map<string, SessionGroupCacheEntry>;
  /**
   * Reverse index from `${scopeKey}\0${memberKey}\0${includeTrashed}` -> shared root cacheKey
   * for the current `mutationStamp`, so sequential queries for any sibling/descendant in a
   * cached group hit in O(1) with zero SQLite queries.
   */
  memberToCacheKey: Map<string, string>;
  memberIndexStamp: string;
  inFlight: Map<string, SessionGroupInFlightEntry>;
  traversalCount: number;
};

function sessionGroupCache(): SessionGroupCacheState {
  const cache = resolveGlobalSingleton<SessionGroupCacheState>(
    Symbol.for("player-one.gateway.session-group-cache"),
    () => ({
      entries: new Map<string, SessionGroupCacheEntry>(),
      memberToCacheKey: new Map<string, string>(),
      memberIndexStamp: "",
      inFlight: new Map<string, SessionGroupInFlightEntry>(),
      traversalCount: 0,
    }),
  );
  // Guard against a pre-existing singleton shape in tests or hot reload.
  if (!(cache.memberToCacheKey instanceof Map)) {
    cache.memberToCacheKey = new Map<string, string>();
    cache.memberIndexStamp = "";
  }
  return cache;
}

/** Test helper: clear the cooperative `session_group.get` cache and traversal counter. */
export function clearSessionGroupCacheForTests(): void {
  const cache = sessionGroupCache();
  cache.entries.clear();
  cache.memberToCacheKey.clear();
  cache.memberIndexStamp = "";
  cache.inFlight.clear();
  cache.traversalCount = 0;
}

/** Test/diagnostic helper: how many cooperative `session_group.get` traversals executed. */
export function getSessionGroupTraversalCountForTests(): number {
  return sessionGroupCache().traversalCount;
}

function sessionGroupScopeKey(cfg: PlayerOneConfig): string {
  return JSON.stringify([
    resolveStateDir(),
    cfg.session?.store ?? null,
    cfg.session?.mainKey ?? null,
    listAgentIds(cfg),
  ]);
}

function sessionGroupMutationStamp(): string {
  return `${getSessionsDbGroupRevision()}:${getSubagentRegistryStateRevision()}:${trashStoreRevision()}`;
}

function sessionGroupRootCacheKey(scopeKey: string, rootKey: string, includeTrashed: boolean): string {
  return `${scopeKey}\0root:${rootKey}\0${includeTrashed ? "1" : "0"}`;
}

function sessionGroupIsolatedCacheKey(scopeKey: string, activeKey: string, includeTrashed: boolean): string {
  return `${scopeKey}\0active:${activeKey}\0${includeTrashed ? "1" : "0"}`;
}

function sessionGroupMemberIndexKey(scopeKey: string, memberKey: string, includeTrashed: boolean): string {
  return `${scopeKey}\0${memberKey}\0${includeTrashed ? "1" : "0"}`;
}

function unindexCacheEntryMembers(
  cache: SessionGroupCacheState,
  cacheKey: string,
  entry: SessionGroupCacheEntry,
): void {
  if (entry.isolated || !entry.memberKeys) {
    return;
  }
  for (const memberKey of entry.memberKeys) {
    const idxKey = sessionGroupMemberIndexKey(entry.scopeKey, memberKey, entry.includeTrashed);
    if (cache.memberToCacheKey.get(idxKey) === cacheKey) {
      cache.memberToCacheKey.delete(idxKey);
    }
  }
}

function indexCacheEntryMembers(cache: SessionGroupCacheState, cacheKey: string, entry: SessionGroupCacheEntry): void {
  if (entry.isolated || !entry.memberKeys) {
    return;
  }
  cache.memberIndexStamp = entry.mutationStamp;
  for (const memberKey of entry.memberKeys) {
    cache.memberToCacheKey.set(sessionGroupMemberIndexKey(entry.scopeKey, memberKey, entry.includeTrashed), cacheKey);
  }
}

/**
 * Drop every cache entry that has expired past the TTL or been superseded by a
 * newer mutation stamp so large session-group graphs are never pinned in heap
 * after they stop being reusable.
 */
function pruneSessionGroupCache(cache: SessionGroupCacheState, now: number, mutationStamp: string): void {
  if (cache.memberIndexStamp !== mutationStamp) {
    cache.memberToCacheKey.clear();
    cache.memberIndexStamp = mutationStamp;
  }
  for (const [key, entry] of cache.entries) {
    if (entry.mutationStamp !== mutationStamp || now - entry.cachedAtMs >= SESSION_GROUP_CACHE_TTL_MS) {
      unindexCacheEntryMembers(cache, key, entry);
      cache.entries.delete(key);
    }
  }
  if (cache.entries.size === 0 && cache.memberToCacheKey.size > 0) {
    cache.memberToCacheKey.clear();
  }
}

function storeSessionGroupCacheEntry(
  cache: SessionGroupCacheState,
  cacheKey: string,
  entry: SessionGroupCacheEntry,
  now: number,
): void {
  pruneSessionGroupCache(cache, now, entry.mutationStamp);
  const existing = cache.entries.get(cacheKey);
  if (existing) {
    unindexCacheEntryMembers(cache, cacheKey, existing);
    cache.entries.delete(cacheKey);
  }
  while (cache.entries.size >= SESSION_GROUP_CACHE_MAX_ENTRIES) {
    const oldest = cache.entries.entries().next().value;
    if (!oldest) {
      break;
    }
    unindexCacheEntryMembers(cache, oldest[0], oldest[1]);
    cache.entries.delete(oldest[0]);
  }
  cache.entries.set(cacheKey, entry);
  indexCacheEntryMembers(cache, cacheKey, entry);
}

function projectSessionGroupForActiveKey(
  result: SessionGroupResult | null,
  canonicalActiveKey: string,
): SessionGroupResult | null {
  if (!result || result.activeKey === canonicalActiveKey) {
    return result;
  }
  return { ...result, activeKey: canonicalActiveKey };
}

/**
 * Walk only the ancestor chain (`O(depth)` point lookups, zero BFS) to find the
 * group's `rootKey` before cache lookup and in-flight coalescing. Reuses the
 * loaded `store`, `misses`, and `runIndex` when a cold walk follows so the
 * subagent run index is still built at most once per walk.
 */
function resolveSessionGroupRootForCache(params: { cfg: PlayerOneConfig; canonicalActiveKey: string }): {
  rootKey: string;
  runIndex: ReturnType<typeof getSubagentRunRelationshipIndex>;
  store: Record<string, SessionEntry>;
  misses: Set<string>;
} {
  const { cfg, canonicalActiveKey } = params;
  const runIndex = getSubagentRunRelationshipIndex();
  const store: Record<string, SessionEntry> = {};
  const misses = new Set<string>();
  const getEntry = (key: string) => loadSessionGroupEntry({ cfg, key, store, misses });

  getEntry(canonicalActiveKey);
  let rootKey = canonicalActiveKey;
  let parentOf = resolveGroupParentKey(canonicalActiveKey, store, runIndex.runByChildSessionKey);
  const ancestorSeen = new Set<string>([canonicalActiveKey]);
  while (parentOf && !ancestorSeen.has(parentOf)) {
    ancestorSeen.add(parentOf);
    rootKey = parentOf;
    getEntry(parentOf);
    parentOf = resolveGroupParentKey(parentOf, store, runIndex.runByChildSessionKey);
  }
  return { rootKey, runIndex, store, misses };
}

/**
 * Resolve a group without monopolising the runtime event loop. This is the RPC
 * path: each BFS depth level runs batched indexed lookups, and control returns
 * to HTTP and websocket handling once the turn budget has passed.
 *
 * Results are cached per `(scopeKey, rootKey, includeTrashed)` so every tab
 * viewing any live member of the same tree shares one traversal and one cached
 * object graph (projecting `activeKey` per caller), while trashed-`activeKey`
 * queries stay isolated and never poison the shared root entry. Expired and
 * superseded entries are actively evicted on access, and the cache is capped
 * at `SESSION_GROUP_CACHE_MAX_ENTRIES` trees.
 */
export async function loadSessionGroupCooperatively(
  sessionKey: string,
  options: SessionGroupOptions & {
    timeoutMs?: number;
    onProgress?: (progress: SessionGroupTraversalProgress) => void;
  } = {},
): Promise<SessionGroupResult | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_GROUP_TIMEOUT_MS;
  const includeTrashed = options.includeTrashed === true;
  const cfg = loadConfig();
  const canonicalActiveKey = resolveSessionStoreKey({ cfg, sessionKey });
  const scopeKey = sessionGroupScopeKey(cfg);
  const mutationStamp = sessionGroupMutationStamp();
  const cache = sessionGroupCache();
  const now = Date.now();
  pruneSessionGroupCache(cache, now, mutationStamp);

  // Fast path: member already indexed in a live cached root entry (0 SQLite queries).
  const indexedCacheKey = cache.memberToCacheKey.get(
    sessionGroupMemberIndexKey(scopeKey, canonicalActiveKey, includeTrashed),
  );
  if (indexedCacheKey) {
    const cached = cache.entries.get(indexedCacheKey);
    if (cached && cached.memberKeys?.has(canonicalActiveKey)) {
      return projectSessionGroupForActiveKey(cached.result, canonicalActiveKey);
    }
  }

  // Check isolated cache slot (for trashed activeKey requests with includeTrashed=false).
  const isolatedCacheKey = sessionGroupIsolatedCacheKey(scopeKey, canonicalActiveKey, includeTrashed);
  const isolatedCached = cache.entries.get(isolatedCacheKey);
  if (isolatedCached) {
    return isolatedCached.result;
  }

  // O(depth) ancestor walk to identify the shared rootKey for cache + in-flight coalescing.
  const { rootKey, runIndex, store, misses } = resolveSessionGroupRootForCache({
    cfg,
    canonicalActiveKey,
  });
  const rootCacheKey = sessionGroupRootCacheKey(scopeKey, rootKey, includeTrashed);

  const runCooperativeWalk = async (
    targetKey: string,
    targetCacheKey: string,
    isolated: boolean,
    reusePreloaded: boolean,
  ): Promise<SessionGroupResult | null> => {
    const inFlightKey = `${targetCacheKey}\0${mutationStamp}`;
    const existing = cache.inFlight.get(inFlightKey);
    if (existing) {
      if (options.onProgress) {
        existing.progressListeners.add(options.onProgress);
      }
      try {
        return await withTimeout(() => existing.promise, {
          timeoutMs: timeoutMs > 0 ? timeoutMs : undefined,
          label: "session group traversal",
        });
      } finally {
        if (options.onProgress) {
          existing.progressListeners.delete(options.onProgress);
        }
      }
    }

    const progressListeners = new Set<(progress: SessionGroupTraversalProgress) => void>();
    if (options.onProgress) {
      progressListeners.add(options.onProgress);
    }
    const runTraversal = async (): Promise<SessionGroupResult | null> => {
      cache.traversalCount += 1;
      const startedAt = Date.now();
      const traversal = traverseSessionGroup(targetKey, {
        includeTrashed,
        ...(reusePreloaded
          ? {
              preloadedRunIndex: runIndex,
              preloadedStore: store,
              preloadedMisses: misses,
            }
          : {}),
      });
      let step = traversal.next();
      while (!step.done) {
        for (const listener of progressListeners) {
          listener(step.value);
        }
        await yieldTurnIfDue();
        if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) {
          throw new Error(`session group traversal timed out after ${timeoutMs}ms`);
        }
        step = traversal.next();
      }
      const result = step.value;
      // Cache only if no sessions.db, subagent-registry, or trash mutation landed
      // while the cooperative walk was yielding between turns.
      if (sessionGroupMutationStamp() === mutationStamp) {
        const completedAt = Date.now();
        const memberKeys = result ? new Set(result.members.map((member) => member.key)) : null;
        storeSessionGroupCacheEntry(
          cache,
          targetCacheKey,
          {
            mutationStamp,
            cachedAtMs: completedAt,
            result,
            memberKeys,
            scopeKey,
            rootKey: result?.rootKey ?? rootKey,
            includeTrashed,
            isolated,
          },
          completedAt,
        );
      }
      return result;
    };

    const promise = runTraversal().finally(() => {
      if (cache.inFlight.get(inFlightKey)?.promise === promise) {
        cache.inFlight.delete(inFlightKey);
      }
    });
    cache.inFlight.set(inFlightKey, { promise, progressListeners });
    try {
      return await promise;
    } finally {
      if (options.onProgress) {
        progressListeners.delete(options.onProgress);
      }
    }
  };

  // Look up or populate the shared rootKey entry first.
  const cachedRoot = cache.entries.get(rootCacheKey);
  if (cachedRoot) {
    if (canonicalActiveKey === rootKey || cachedRoot.memberKeys?.has(canonicalActiveKey)) {
      return projectSessionGroupForActiveKey(cachedRoot.result, canonicalActiveKey);
    }
    // Requested child is not in the clean root tree (e.g. it is trashed with includeTrashed=false):
    // run an isolated walk for its own activePath without touching the shared root entry.
    return await runCooperativeWalk(sessionKey, isolatedCacheKey, true, true);
  }

  const sharedResult = await runCooperativeWalk(rootKey, rootCacheKey, false, true);
  if (!sharedResult) {
    if (canonicalActiveKey === rootKey) {
      return null;
    }
    return await runCooperativeWalk(sessionKey, isolatedCacheKey, true, false);
  }
  if (canonicalActiveKey === rootKey || sharedResult.members.some((member) => member.key === canonicalActiveKey)) {
    return projectSessionGroupForActiveKey(sharedResult, canonicalActiveKey);
  }
  // Trashed activeKey queried on a cold cache: the shared root entry stays clean,
  // and this caller receives its own activePath-preserving view.
  return await runCooperativeWalk(sessionKey, isolatedCacheKey, true, false);
}

type ListSessionsFromStoreParams = {
  cfg: PlayerOneConfig;
  storePath: string;
  store: Record<string, SessionEntry>;
  opts: import("./protocol/index.js").SessionsListParams;
  /** False for a caller that never reads the usage fields, so no transcript is read for them. */
  includeTranscriptUsageFallback?: boolean;
};

const sessionListLog = createSubsystemLogger("gateway/sessions-list");

// How many rows to build between yields on the cooperative path. Row building
// is the expensive stretch (per-row transcript reads when stored usage fields
// are stale); everything after it is cheap comparisons.
const LIST_SESSIONS_ROWS_PER_YIELD = 64;

/**
 * Rows read from SQLite between yields while materialising a page.
 *
 * Larger than the row-building batch because a chunk is one statement plus a
 * `JSON.parse` per row, far cheaper than building a row. Above
 * `SESSIONS_LIST_MAX_LIMIT`, so a page is normally one statement; the loop
 * that walks chunks remains for the page a cross-namespace key collision
 * leaves short. Each chunk is a complete statement resumed by cursor, so
 * nothing is left open across the yield.
 */
const LIST_SESSIONS_CHUNK_ROWS = 512;

/** Parents per indexed child-key statement, and per yield while gathering them. */
const CHILD_LOOKUP_PARENTS_PER_CHUNK = 500;

/**
 * Shared core for the sync and cooperative listings, following the
 * loadSessionGroup / loadSessionGroupCooperatively pattern above: the generator
 * yields between row batches, and the driver decides whether control returns
 * to the event loop.
 */
function* generateSessionsListResult(params: ListSessionsFromStoreParams): Generator<void, SessionsListResult, void> {
  const { cfg, storePath, store, opts } = params;
  const now = Date.now();

  const includeGlobal = opts.includeGlobal === true;
  const includeUnknown = opts.includeUnknown === true;
  const includeDerivedTitles = opts.includeDerivedTitles === true;
  const includeLastMessage = opts.includeLastMessage === true;
  const spawnedBy = typeof opts.spawnedBy === "string" ? opts.spawnedBy : "";
  // The SQL path's `keys` test, on the merged map's canonical keys.
  const onlyKeys = opts.keys ? new Set(opts.keys.map((key) => key.trim().toLowerCase())) : undefined;
  const label = typeof opts.label === "string" ? opts.label.trim() : "";
  const agentId = typeof opts.agentId === "string" ? normalizeAgentId(opts.agentId) : "";
  const searchRaw = typeof opts.search === "string" ? opts.search.trim() : "";
  const useRegex = opts.regex === true;
  const updatedAfter =
    typeof opts.updatedAfter === "number" && Number.isFinite(opts.updatedAfter) ? opts.updatedAfter : undefined;
  const updatedBefore =
    typeof opts.updatedBefore === "number" && Number.isFinite(opts.updatedBefore) ? opts.updatedBefore : undefined;
  const activeMinutes =
    typeof opts.activeMinutes === "number" && Number.isFinite(opts.activeMinutes)
      ? Math.max(1, Math.floor(opts.activeMinutes))
      : undefined;

  const filteredEntries = Object.entries(store)
    .filter(([key]) => {
      if (isCronRunSessionKey(key)) {
        return false;
      }
      if (!includeGlobal && key === "global") {
        return false;
      }
      if (!includeUnknown && key === "unknown") {
        return false;
      }
      if (agentId) {
        if (key === "global" || key === "unknown") {
          return false;
        }
        const parsed = parseAgentSessionKey(key);
        if (!parsed) {
          return false;
        }
        return normalizeAgentId(parsed.agentId) === agentId;
      }
      return true;
    })
    .filter(([key]) => !onlyKeys || onlyKeys.has(key.trim().toLowerCase()))
    .filter(([key, entry]) => {
      if (!spawnedBy) {
        return true;
      }
      if (key === "unknown" || key === "global") {
        return false;
      }
      // The session it reports to, as the SQL path reads it: a moved session is its new manager's child.
      return leadKeyOf(entry) === spawnedBy;
    })
    .filter(([, entry]) => {
      if (!label) {
        return true;
      }
      return entry?.label === label;
    });

  const after = readListCursor(opts.cursor);
  const relationshipIndex = buildSessionRelationshipIndex(store);
  // Newest first BEFORE building, so the transcript budget is spent on the rows
  // a first page returns rather than on whatever the map iterates first. This
  // path still builds every row (search and sort read built fields), which is
  // why it is only the fallback for a store SQLite cannot serve.
  const usageBudget: TranscriptReadBudget = { remaining: SESSIONS_LIST_USAGE_READS_PER_PAGE };
  const agentDefaultModelCache: AgentDefaultModelCache = new Map();
  const orderedEntries = filteredEntries.toSorted(
    ([keyA, entryA], [keyB, entryB]) =>
      (entryB?.updatedAt ?? 0) - (entryA?.updatedAt ?? 0) || compareKeysDesc(keyA, keyB),
  );
  const rows: GatewaySessionRow[] = [];
  let rowsSinceYield = 0;
  for (const [key, entry] of orderedEntries) {
    const budgetBefore = usageBudget.remaining;
    rows.push(
      buildGatewaySessionRow({
        cfg,
        storePath,
        store,
        key,
        entry,
        now,
        includeDerivedTitles,
        includeLastMessage,
        includeTranscriptUsageFallback: params.includeTranscriptUsageFallback,
        transcriptUsageBudget: usageBudget,
        sumTranscriptUsage: true,
        relationshipIndex,
        agentDefaultModelCache,
      }),
    );
    rowsSinceYield += 1;
    if (rowsSinceYield >= LIST_SESSIONS_ROWS_PER_YIELD || usageBudget.remaining !== budgetBefore) {
      rowsSinceYield = 0;
      yield;
    }
  }

  // The listing order, with the key as the tie-break so a cursor position is
  // exact: `updatedAt DESC, key DESC`.
  let sessions = rows.toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || compareKeysDesc(a.key, b.key));

  if (searchRaw) {
    let matcher: (text: string) => boolean;
    if (useRegex) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(searchRaw, "i");
      } catch {
        re = null; // invalid pattern -> fall back to a substring match below
      }
      const needle = searchRaw.toLowerCase();
      matcher = re ? (text) => re.test(text) : (text) => text.toLowerCase().includes(needle);
    } else {
      const needle = searchRaw.toLowerCase();
      matcher = (text) => text.toLowerCase().includes(needle);
    }
    sessions = sessions.filter((s) => {
      // derivedTitle is only populated when includeDerivedTitles is set (it reads
      // the transcript); pass includeDerivedTitles to match on the chat title.
      const fields = [s.displayName, s.label, s.subject, s.sessionId, s.key, s.derivedTitle];
      return fields.some((f) => typeof f === "string" && matcher(f));
    });
  }

  if (updatedAfter !== undefined) {
    sessions = sessions.filter((s) => (s.updatedAt ?? 0) >= updatedAfter);
  }
  if (updatedBefore !== undefined) {
    sessions = sessions.filter((s) => (s.updatedAt ?? 0) <= updatedBefore);
  }

  if (activeMinutes !== undefined) {
    const cutoff = now - activeMinutes * 60_000;
    sessions = sessions.filter((s) => (s.updatedAt ?? 0) >= cutoff);
  }

  const total = sessions.length;

  if (after) {
    sessions = sessions.filter((s) => isAfterPosition(s.updatedAt ?? 0, s.key, after));
  }

  const skipN = typeof opts.skip === "number" && Number.isFinite(opts.skip) ? Math.max(0, Math.floor(opts.skip)) : 0;
  if (skipN > 0) {
    sessions = sessions.slice(skipN);
  }

  const limit = resolveSessionsListLimit(opts.limit);
  const more = sessions.length > limit;
  sessions = sessions.slice(0, limit);
  const last = sessions.at(-1);

  return {
    ts: now,
    path: storePath,
    total,
    count: sessions.length,
    defaults: getSessionDefaults(cfg),
    sessions,
    // No store namespace on this path: the position is the canonical key.
    ...(more && last
      ? {
          nextCursor: encodeSessionsListCursor({ updatedAt: last.updatedAt ?? 0, namespace: "", sessionKey: last.key }),
        }
      : {}),
  };
}

/** Descending string order for the listing's key tie-break. */
function compareKeysDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

/** Whether a row sorts strictly after `position` in `updatedAt DESC, key DESC`. */
function isAfterPosition(updatedAt: number, key: string, position: SessionsListPosition): boolean {
  return updatedAt < position.updatedAt || (updatedAt === position.updatedAt && key < position.sessionKey);
}

/**
 * The position a caller's `cursor` names. The RPC handler rejects a malformed
 * cursor before it gets here (`decodeSessionsListCursor`), so one that fails to
 * decode now is a direct caller's bug, not input to answer.
 */
function readListCursor(cursor: unknown): SessionsListPosition | undefined {
  if (typeof cursor !== "string" || !cursor) {
    return undefined;
  }
  const position = decodeSessionsListCursor(cursor);
  if (!position) {
    throw new Error("sessions.list: cursor is not one this listing minted");
  }
  return position;
}

export function listSessionsFromStore(params: ListSessionsFromStoreParams): SessionsListResult {
  const generator = generateSessionsListResult(params);
  let step = generator.next();
  while (!step.done) {
    step = generator.next();
  }
  return step.value;
}

/**
 * List sessions without monopolising the runtime event loop. This is the RPC
 * path: an unfiltered listing over a large store used to block the loop for
 * the whole build (15.8 s observed in issue #372), timing out every other
 * client call in flight; yielding between row batches keeps HTTP and websocket
 * handling live while the listing runs.
 */
export async function listSessionsFromStoreCooperatively(
  params: ListSessionsFromStoreParams,
): Promise<SessionsListResult> {
  const generator = generateSessionsListResult(params);
  let step = generator.next();
  while (!step.done) {
    await setImmediatePromise();
    step = generator.next();
  }
  return step.value;
}

/**
 * The catalogue keys whose stored first message matches `search` (#734).
 *
 * The catalogue is a projection: if 1p.db cannot answer, the listing still
 * answers on the session store's own fields, as it did before this was added,
 * and logs the failure rather than failing the RPC.
 */
function firstTextSearchKeys(search: string, regex: boolean, ownerVisibility = true): string[] | undefined {
  try {
    return sessionKeysMatchingFirstText(search, {
      regex,
      ...(ownerVisibility ? {} : { transformText: redactScheduledTaskFailureTextForNonOwner }),
    });
  } catch (err) {
    sessionListLog.warn(
      `sessions.list: first-message search unavailable: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * `sessions.list`, served from SQL: filters, ordering and the total are the
 * database's work, and the only rows whose `data_json` is parsed are the ones
 * in the page being returned.
 *
 * What this replaces: `loadCombinedSessionStoreForGateway` then
 * `generateSessionsListResult`, which JSON-parsed and canonicalised every row of
 * `sessions.db` (about 600 ms at 7,000 sessions on tenant-1a2b3c4e, synchronously on
 * the event loop) to answer a listing that returns twenty. GitHub #727.
 *
 * Two behaviours are deliberately different from the map version, both pinned by
 * tests:
 *
 *  1. **Tie-break.** Rows with an identical `updatedAt` used to keep
 *     `Object.entries` insertion order, which was rowid order within an agent
 *     and target order across agents -- incidental, and not reproducible from
 *     SQL. The order is now `updated_at DESC, agent_id DESC, session_key DESC`,
 *     which is `idx_sessions_recency`'s own order and is stable across calls.
 *  2. **`childSessions` order.** A row's children used to come back in
 *     store-iteration order; they now come from the indexed reverse lookup, so
 *     they are ordered by `(agent, key)`. Deterministic where the old order was
 *     incidental, same as the tie-break above, and pinned by its own test.
 *  3. **`search`.** It matches the stored fields (canonical key, the `title`
 *     authority column, `label`, `subject`, `sessionId`, `displayName`,
 *     `groupChannel`, `space`, `origin.label`) and the chat catalogue's stored
 *     first message (#734), rather than the JavaScript-built `displayName` and
 *     the transcript-derived `derivedTitle`. Matching a derived title meant
 *     reading every session's transcript from disk on a path an agent hits
 *     mid-turn; the first message comes from 1p.db, never a transcript.
 *
 * Cost shape: the page is counted once in SQL, then materialised in chunks with
 * a yield between them, and the relationship index is built ONCE for the page.
 * Per-row registry lookups are the thing to never reintroduce here -- see
 * `buildPageRelationshipIndex`.
 *
 * Bounds: a page is at most `SESSIONS_LIST_MAX_LIMIT` rows (no `limit` means
 * `SESSIONS_LIST_DEFAULT_LIMIT`), and the page's rows share one budget of
 * uncached transcript reads for the usage fallback. A caller that needs more
 * rows follows `nextCursor`, a keyset position in the recency index, so a page
 * is a seek rather than an `OFFSET` walk and inserts never shift it.
 */
export async function listSessionsPageCooperatively(params: {
  cfg: PlayerOneConfig;
  opts: import("./protocol/index.js").SessionsListParams;
  ownerVisibility?: boolean;
  /**
   * False for a caller that never reads the usage fields (the session-index
   * rebuild), so a listing reads no transcript for usage at all.
   */
  includeTranscriptUsageFallback?: boolean;
}): Promise<SessionsListResult> {
  const { cfg, opts } = params;
  const targets = resolveGatewaySessionStoreTargets(cfg);
  if (!canListCombinedSessionEntries(targets)) {
    // turn-path: whole-read allowed because this is the degraded branch, not the
    // served one. It runs only when SQLite cannot answer -- no store, no REGEXP
    // function, or no recency index -- and the store's standing posture is that
    // such a runtime keeps working slowly rather than failing. The SQL path
    // above is what a healthy instance takes, and #727's guard
    // (`NO_WHOLE_STORE_FILES`) holds the RPC handlers to it.
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "gateway:sessions-list-degraded");
    return await listSessionsFromStoreCooperatively({
      cfg,
      storePath,
      store,
      opts,
      includeTranscriptUsageFallback: params.includeTranscriptUsageFallback,
    });
  }

  const now = Date.now();
  const storeConfig = cfg.session?.store;
  const storePath =
    typeof storeConfig === "string" && storeConfig.trim() && !isStorePathTemplate(storeConfig)
      ? resolveStorePath(storeConfig)
      : typeof storeConfig === "string" && storeConfig.trim()
        ? storeConfig.trim()
        : "(multiple)";

  // `key` is a point query, not a filter: one keyed lookup, no page and no
  // count. It exists so a caller wanting one row asks for that row rather than
  // searching the store for its key.
  const pointKey = typeof opts.key === "string" ? opts.key.trim() : "";
  if (pointKey) {
    const matches = findSessionEntriesByCanonicalKey(targets, pointKey);
    const newest = matches.toSorted((a, b) => (a.entry.updatedAt ?? 0) - (b.entry.updatedAt ?? 0)).at(-1);
    const sessions = newest
      ? [
          buildGatewaySessionRow({
            cfg,
            storePath,
            store: {},
            key: pointKey,
            entry: newest.entry,
            now,
            includeDerivedTitles: opts.includeDerivedTitles === true,
            includeLastMessage: opts.includeLastMessage === true,
            includeTranscriptUsageFallback: params.includeTranscriptUsageFallback,
            sumTranscriptUsage: true,
            relationshipIndex: await buildPageRelationshipIndex(cfg, targets, [pointKey]),
          }),
        ]
      : [];
    return {
      ts: now,
      path: storePath,
      total: sessions.length,
      count: sessions.length,
      defaults: getSessionDefaults(cfg),
      sessions,
    };
  }

  const activeMinutes =
    typeof opts.activeMinutes === "number" && Number.isFinite(opts.activeMinutes)
      ? Math.max(1, Math.floor(opts.activeMinutes))
      : undefined;
  const updatedAfterOpt =
    typeof opts.updatedAfter === "number" && Number.isFinite(opts.updatedAfter) ? opts.updatedAfter : undefined;
  const activeCutoff = activeMinutes !== undefined ? now - activeMinutes * 60_000 : undefined;
  // Both narrow the same column, so the tighter bound wins -- the map version
  // applied them as two successive filters, which is the same thing.
  const updatedAfter =
    updatedAfterOpt !== undefined && activeCutoff !== undefined
      ? Math.max(updatedAfterOpt, activeCutoff)
      : (updatedAfterOpt ?? activeCutoff);

  const skip = typeof opts.skip === "number" && Number.isFinite(opts.skip) ? Math.max(0, Math.floor(opts.skip)) : 0;
  const limit = resolveSessionsListLimit(opts.limit);
  const after = readListCursor(opts.cursor);

  const search = typeof opts.search === "string" && opts.search.trim() ? opts.search.trim() : undefined;
  const filter = {
    includeGlobal: opts.includeGlobal === true,
    includeUnknown: opts.includeUnknown === true,
    agentId: typeof opts.agentId === "string" && opts.agentId.trim() ? normalizeAgentId(opts.agentId) : undefined,
    spawnedBy: resolveSpawnedByCandidates(cfg, opts.spawnedBy),
    keys: opts.keys,
    label: typeof opts.label === "string" && opts.label.trim() ? opts.label.trim() : undefined,
    updatedAfter,
    updatedBefore:
      typeof opts.updatedBefore === "number" && Number.isFinite(opts.updatedBefore) ? opts.updatedBefore : undefined,
    search,
    regex: opts.regex === true,
    // A chat is also found by its first message, as the catalogue stored it
    // (#734): read from 1p.db once here, matched in the same statement below.
    searchKeys: search ? firstTextSearchKeys(search, opts.regex === true, params.ownerVisibility ?? true) : undefined,
  };

  const total = countCombinedSessionEntries({ targets, filter });

  // Materialise the page in chunks, yielding between them. Each chunk is a
  // complete statement resumed by cursor, so nothing is held open across a
  // yield; the last chunk asks for exactly what the page still needs, which
  // leaves `cursor` on the page's last row.
  const combined: Record<string, SessionEntry> = {};
  const order: string[] = [];
  let cursor: SessionCombinedCursor | undefined = after;
  let skipRemaining = skip;
  for (;;) {
    const remaining = limit - order.length;
    if (remaining <= 0) {
      break;
    }
    const chunk = listCombinedSessionEntriesChunk({
      targets,
      filter,
      page: {
        limit: Math.min(LIST_SESSIONS_CHUNK_ROWS, remaining),
        offset: skipRemaining,
        after: cursor,
      },
    });
    skipRemaining = 0;
    // Canonicalise the chunk's rows the way the combined map did, and collapse
    // the one case where two namespaces produce the same canonical key (a row
    // stored under agent A whose key already spells `agent:b:`): newer
    // `updatedAt` wins, exactly as `mergeSessionEntryIntoCombined` decides it.
    for (const row of chunk.rows) {
      const target = chunk.targetByNamespace.get(row.namespace);
      const agentId = target?.agentId ?? resolveDefaultStoreAgentId(cfg);
      const canonicalKey = canonicalizeSessionKeyForAgent(agentId, row.sessionKey);
      if (!combined[canonicalKey]) {
        order.push(canonicalKey);
      }
      mergeSessionEntryIntoCombined({
        cfg,
        combined,
        entry: row.entry,
        agentId,
        canonicalKey,
      });
    }
    cursor = chunk.nextCursor;
    if (!cursor) {
      break;
    }
    await setImmediatePromise();
  }

  // A full page says nothing about whether a row follows it, so look: one
  // indexed seek past the page's last row. A cross-namespace key collision
  // (two stored rows, one canonical key) can put the older twin on the next
  // page; the newer one is what this page returned, as the merge decides.
  let nextCursor: string | undefined;
  if (cursor && order.length >= limit) {
    const probe = listCombinedSessionEntriesChunk({ targets, filter, page: { limit: 1, after: cursor } });
    if (probe.rows.length > 0 || probe.corruptRows.length > 0) {
      nextCursor = encodeSessionsListCursor(cursor);
    }
  }

  // ONE relationship index for the whole page, not a lookup per row. The runs
  // half comes from the registry's own bulk view; the store half is the indexed
  // reverse lookup that replaces the pass over the whole map.
  const relationshipIndex = await buildPageRelationshipIndex(cfg, targets, order);

  const usageBudget: TranscriptReadBudget = { remaining: SESSIONS_LIST_USAGE_READS_PER_PAGE };
  const agentDefaultModelCache: AgentDefaultModelCache = new Map();
  const rows: GatewaySessionRow[] = [];
  let rowsSinceYield = 0;
  for (const key of order) {
    const budgetBefore = usageBudget.remaining;
    rows.push(
      buildGatewaySessionRow({
        cfg,
        storePath,
        // The page is not the store: a row's children are NOT in it, so the
        // relationship index carries them instead.
        store: {},
        key,
        entry: combined[key],
        now,
        includeDerivedTitles: opts.includeDerivedTitles === true,
        includeLastMessage: opts.includeLastMessage === true,
        includeTranscriptUsageFallback: params.includeTranscriptUsageFallback,
        transcriptUsageBudget: usageBudget,
        sumTranscriptUsage: true,
        relationshipIndex,
        agentDefaultModelCache,
      }),
    );
    rowsSinceYield += 1;
    // A transcript read is the costly stretch of a row, so a row that did one
    // hands the loop back at once rather than at the batch boundary.
    if (rowsSinceYield >= LIST_SESSIONS_ROWS_PER_YIELD || usageBudget.remaining !== budgetBefore) {
      rowsSinceYield = 0;
      await setImmediatePromise();
    }
  }

  return {
    ts: now,
    path: storePath,
    total,
    count: rows.length,
    defaults: getSessionDefaults(cfg),
    sessions: rows,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

/**
 * Every canonical `spawnedBy` value that should match this filter.
 *
 * `canonicalizeSpawnedByForAgent` does two things on the way into the merged
 * map: it prefixes a bare value with the row's agent, and it resolves a `main`
 * alias through config. The SQL filter reproduces the prefixing, but the alias
 * step reads config and cannot; so the alias is resolved HERE instead, by
 * passing both spellings that land on the requested key.
 *
 * Without this a listing filtered by a controller's canonical main key would
 * miss every child that recorded its parent as `agent:<id>:main`.
 */
function resolveSpawnedByCandidates(cfg: PlayerOneConfig, spawnedBy: unknown): string[] | undefined {
  const requested = typeof spawnedBy === "string" ? spawnedBy.trim() : "";
  if (!requested) {
    return undefined;
  }
  const candidates = new Set<string>([requested]);
  const parsed = parseAgentSessionKey(requested);
  if (parsed) {
    const agentId = normalizeAgentId(parsed.agentId);
    const alias = `agent:${agentId}:main`;
    // Only when the alias really does resolve to the requested key: otherwise
    // this would fold a session literally named `main` into the main session.
    if (canonicalizeSpawnedByForAgent(cfg, agentId, alias) === requested) {
      candidates.add(alias);
    }
  }
  return [...candidates];
}

/**
 * Rows whose CANONICAL key is exactly this, across a bounded set of agent
 * stores -- the point-query form of `combinedStore[canonicalKey]`.
 *
 * Only a handful of stored spellings can canonicalise to a given key: the key
 * itself, and, when it reads `agent:<id>:<rest>` for a target's own agent, the
 * bare `<rest>` that canonicalisation would have prefixed. So this is at most
 * two point queries per agent store, never a scan. More than one row can come
 * back, which is the cross-namespace collision the combined map resolved by
 * newest-wins; the caller applies that rule.
 */
export function findSessionEntriesByCanonicalKey(
  targets: readonly SessionStoreTarget[],
  canonicalKey: string,
): Array<{ agentId: string; sessionKey: string; entry: SessionEntry }> {
  const out: Array<{
    agentId: string;
    sessionKey: string;
    entry: SessionEntry;
  }> = [];
  const parsed = parseAgentSessionKey(canonicalKey);
  for (const target of targets) {
    const storedKeys = new Set<string>([canonicalKey]);
    if (parsed && normalizeAgentId(parsed.agentId) === normalizeAgentId(target.agentId)) {
      storedKeys.add(parsed.rest);
    }
    for (const storedKey of storedKeys) {
      const entry = SessionStore.get(target.storePath, storedKey);
      if (entry && canonicalizeSessionKeyForAgent(target.agentId, storedKey) === canonicalKey) {
        out.push({ agentId: target.agentId, sessionKey: storedKey, entry });
      }
    }
  }
  return out;
}

/**
 * ONE relationship index for a whole page.
 *
 * This is the shape `buildSessionRelationshipIndex` has always had; only its
 * store half changes. The runs half MUST come from the registry's bulk view:
 * `listSubagentRunsForController` and `getSubagentRunByChildSessionKey` each
 * take a fresh copy of the runs map and scan it, so calling them per row costs
 * `2 x rows x runs` plus `2 x rows` full map copies. The registry's own doc
 * comment says exactly that, and the first cut of #727 did it anyway: at 10,012
 * sessions those two lookups were 3.85 s of a 14.06 s listing (27%), the whole
 * of the per-row regression this fixes.
 *
 * The store half is the indexed reverse lookup, and it reads KEYS only -- a
 * child's entry is never needed, just its key, and on an unbounded listing the
 * page's children are most of the store.
 *
 * Three things have to line up with what `buildStoreChildrenByParent` did over
 * the merged map, and they are not the same rule for the two relationships:
 *
 *  - `spawnedBy` was CANONICALISED into the merged map by
 *    `canonicalizeSpawnedByForAgent` (agent prefix added, main aliases
 *    resolved), so a child whose stored `spawnedBy` is the bare `main` counted
 *    as a child of the agent's main key. The index holds the stored spelling,
 *    so the query asks for every alias that canonicalises to a page key and the
 *    answer is bucketed by running the real canonicaliser on each row.
 *  - `parentSessionKey` was NOT canonicalised on merge, so it matches the stored
 *    value exactly, as it always did.
 *  - Child keys come back in indexed order, so a row's `childSessions` is
 *    ordered by `(agent, key)` rather than by store-iteration order. That is
 *    the second deliberate ordering change of #727, alongside the `updatedAt`
 *    tie-break, and a test pins it.
 */
async function buildPageRelationshipIndex(
  cfg: PlayerOneConfig,
  targets: readonly SessionStoreTarget[],
  keys: readonly string[],
): Promise<SessionRelationshipIndex> {
  const runs = getSubagentRunRelationshipIndex();
  const storeChildrenByParent = new Map<string, string[]>();
  if (keys.length === 0) {
    return { ...runs, storeChildrenByParent };
  }

  const pageKeys = new Set(keys);
  // Every stored spelling that could canonicalise to one of the page's keys:
  // the key itself, its bare suffix, and the `agent:<id>:main` / `main` aliases.
  const aliases = new Set<string>(keys);
  for (const key of keys) {
    const parsed = parseAgentSessionKey(key);
    if (!parsed) {
      continue;
    }
    aliases.add(parsed.rest);
    aliases.add(`agent:${normalizeAgentId(parsed.agentId)}:main`);
    aliases.add("main");
  }

  const aliasList = [...aliases];
  const buckets = new Map<string, Set<string>>();
  for (let offset = 0; offset < aliasList.length; offset += CHILD_LOOKUP_PARENTS_PER_CHUNK) {
    const slice = aliasList.slice(offset, offset + CHILD_LOOKUP_PARENTS_PER_CHUNK);
    for (const row of findChildKeysByParents(targets, slice)) {
      // `reportsTo` holds a key as the spawn paths write `spawnedBy`, so it is read the same way.
      const parentKey =
        row.relation === "parentSessionKey"
          ? row.parentKey
          : canonicalizeSpawnedByForAgent(cfg, row.agentId, row.parentKey);
      if (!parentKey || !pageKeys.has(parentKey)) {
        continue;
      }
      const canonicalKey = canonicalizeSessionKeyForAgent(row.agentId, row.sessionKey);
      if (canonicalKey === parentKey) {
        continue;
      }
      const bucket = buckets.get(parentKey);
      if (bucket) {
        bucket.add(canonicalKey);
      } else {
        buckets.set(parentKey, new Set([canonicalKey]));
      }
    }
    if (offset + CHILD_LOOKUP_PARENTS_PER_CHUNK < aliasList.length) {
      await setImmediatePromise();
    }
  }

  // Left in the order the index returned (by STORED key, which differs from
  // canonical order whenever a row is stored bare), exactly like the map-built
  // index: `resolveChildSessionKeys` is the one place a row's children become an
  // array, and it is where the ordering rule lives, so both index shapes stay
  // the same kind of thing.
  for (const [key, bucket] of buckets) {
    storeChildrenByParent.set(key, [...bucket]);
  }
  return { ...runs, storeChildrenByParent };
}
