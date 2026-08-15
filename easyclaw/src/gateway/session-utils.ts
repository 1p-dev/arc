import fs from "node:fs";
import path from "node:path";
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import {
  listAgentIds,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../agents/agent-scope.js";
import { lookupContextTokens, resolveContextTokensForModel } from "../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS, DEFAULT_MODEL, DEFAULT_PROVIDER } from "../agents/defaults.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.js";
import {
  inferUniqueProviderFromConfiguredModels,
  parseModelRef,
  resolveConfiguredModelRef,
  resolveDefaultModelForAgent,
  resolveThinkingDefault,
} from "../agents/model-selection.js";
import {
  getSubagentRunByChildSessionKey,
  getSubagentRunRelationshipIndex,
  getSubagentSessionRuntimeMs,
  getSubagentSessionStartedAt,
  listSubagentRunsForController,
  resolveSubagentSessionStatus,
} from "../agents/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagent-registry.types.js";
import { type OpenClawConfig, loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import {
  buildGroupDisplayName,
  canonicalizeMainSessionAlias,
  loadSessionStore,
  resolveSessionEntryByKey,
  resolveAllAgentSessionStoreTargetsSync,
  resolveAgentMainSessionKey,
  resolveFreshSessionTotalTokens,
  resolveMainSessionKey,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
  type SessionStoreTarget,
  type SessionScope,
} from "../config/sessions.js";
import { openBoundaryFileSync } from "../infra/boundary-file-read.js";
import {
  normalizeAgentId,
  normalizeMainKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { isCronRunSessionKey } from "../sessions/session-key-utils.js";
import {
  AVATAR_MAX_BYTES,
  isAvatarDataUrl,
  isAvatarHttpUrl,
  isPathWithinRoot,
  isWorkspaceRelativeAvatarPath,
  resolveAvatarMime,
} from "../shared/avatar-policy.js";
import { normalizeSessionDeliveryFields } from "../utils/delivery-context.js";
import { estimateUsageCost, resolveModelCostConfig } from "../utils/usage-format.js";
import {
  readLatestSessionUsageFromTranscript,
  readSessionTitleFieldsFromTranscript,
} from "./session-utils.fs.js";
import type {
  GatewayAgentRow,
  GatewaySessionRow,
  GatewaySessionsDefaults,
  SessionsListResult,
} from "./session-utils.types.js";

export {
  archiveFileOnDisk,
  archiveSessionTranscripts,
  listSessionTranscriptVariants,
  purgeSessionTranscripts,
  restoreDeletedSessionTranscript,
  attachOpenClawTranscriptMeta,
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
  GatewaySessionsDefaults,
  SessionsListResult,
  SessionsPatchResult,
  SessionsPreviewEntry,
  SessionsPreviewResult,
} from "./session-utils.types.js";

const DERIVED_TITLE_MAX_LEN = 60;

function tryResolveExistingPath(value: string): string | null {
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

function _resolveIdentityAvatarUrl(
  cfg: OpenClawConfig,
  agentId: string,
  avatar: string | undefined,
): string | undefined {
  if (!avatar) {
    return undefined;
  }
  const trimmed = avatar.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isAvatarDataUrl(trimmed) || isAvatarHttpUrl(trimmed)) {
    return trimmed;
  }
  if (!isWorkspaceRelativeAvatarPath(trimmed)) {
    return undefined;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const workspaceRoot = tryResolveExistingPath(workspaceDir) ?? path.resolve(workspaceDir);
  const resolvedCandidate = path.resolve(workspaceRoot, trimmed);
  if (!isPathWithinRoot(workspaceRoot, resolvedCandidate)) {
    return undefined;
  }
  try {
    const opened = openBoundaryFileSync({
      absolutePath: resolvedCandidate,
      rootPath: workspaceRoot,
      rootRealPath: workspaceRoot,
      boundaryLabel: "workspace root",
      maxBytes: AVATAR_MAX_BYTES,
      skipLexicalRootCheck: true,
    });
    if (!opened.ok) {
      return undefined;
    }
    try {
      const buffer = fs.readFileSync(opened.fd);
      const mime = resolveAvatarMime(resolvedCandidate);
      return `data:${mime};base64,${buffer.toString("base64")}`;
    } finally {
      fs.closeSync(opened.fd);
    }
  } catch {
    return undefined;
  }
}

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
  run: { startedAt?: number; endedAt?: number; accumulatedRuntimeMs?: number } | null,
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
  cfg: OpenClawConfig;
  provider?: string;
  model?: string;
  entry?: Pick<
    SessionEntry,
    "estimatedCostUsd" | "inputTokens" | "outputTokens" | "cacheRead" | "cacheWrite"
  >;
  explicitCostUsd?: number;
}): number | undefined {
  const explicitCostUsd = resolveNonNegativeNumber(
    params.explicitCostUsd ?? params.entry?.estimatedCostUsd,
  );
  if (explicitCostUsd !== undefined) {
    return explicitCostUsd;
  }
  const input = resolvePositiveNumber(params.entry?.inputTokens);
  const output = resolvePositiveNumber(params.entry?.outputTokens);
  const cacheRead = resolvePositiveNumber(params.entry?.cacheRead);
  const cacheWrite = resolvePositiveNumber(params.entry?.cacheWrite);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined
  ) {
    return undefined;
  }
  const cost = resolveModelCostConfig({
    provider: params.provider,
    model: params.model,
    config: params.cfg,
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
export type SessionRelationshipIndex = {
  runsByController: Map<string, SubagentRunRecord[]>;
  runByChildSessionKey: Map<string, SubagentRunRecord>;
  storeChildrenByParent: Map<string, string[]>;
};

/** One pass over the store, replicating the per-row scan in resolveChildSessionKeys. */
function buildStoreChildrenByParent(store: Record<string, SessionEntry>): Map<string, string[]> {
  const byParent = new Map<string, string[]>();
  for (const [key, entry] of Object.entries(store)) {
    if (!entry) {
      continue;
    }
    const spawnedBy = entry.spawnedBy?.trim();
    const parentSessionKey = entry.parentSessionKey?.trim();
    // A Set folds the spawnedBy === parentSessionKey case into one bucket add,
    // matching the single combined condition in the per-row scan.
    for (const parent of new Set([spawnedBy, parentSessionKey])) {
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
  }
  return byParent;
}

export function buildSessionRelationshipIndex(
  store: Record<string, SessionEntry>,
): SessionRelationshipIndex {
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
      const spawnedBy = entry.spawnedBy?.trim();
      const parentSessionKey = entry.parentSessionKey?.trim();
      if (spawnedBy === controllerSessionKey || parentSessionKey === controllerSessionKey) {
        childSessionKeys.add(key);
      }
    }
  }
  const childSessions = Array.from(childSessionKeys);
  return childSessions.length > 0 ? childSessions : undefined;
}

function resolveTranscriptUsageFallback(params: {
  cfg: OpenClawConfig;
  key: string;
  entry?: SessionEntry;
  storePath: string;
  fallbackProvider?: string;
  fallbackModel?: string;
}): {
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
  const agentId = parsed?.agentId
    ? normalizeAgentId(parsed.agentId)
    : resolveDefaultAgentId(params.cfg);
  const snapshot = readLatestSessionUsageFromTranscript(
    entry.sessionId,
    params.storePath,
    entry.sessionFile,
    agentId,
  );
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
    totalTokens: resolvePositiveNumber(snapshot.totalTokens),
    totalTokensFresh: snapshot.totalTokensFresh === true,
    contextTokens: resolvePositiveNumber(contextTokens),
    estimatedCostUsd,
  };
}

export function loadSessionEntry(sessionKey: string) {
  const cfg = loadConfig();
  const canonicalKey = resolveSessionStoreKey({ cfg, sessionKey });
  const agentId = resolveSessionStoreAgentId(cfg, canonicalKey);
  const { storePath, store, match } = resolveGatewaySessionStoreLookup({
    cfg,
    key: sessionKey.trim(),
    canonicalKey,
    agentId,
    pointQuery: true,
  });
  const legacyKey = match?.key !== canonicalKey ? match?.key : undefined;
  return { cfg, storePath, store, entry: match?.entry, canonicalKey, legacyKey };
}

/**
 * Find a session entry by exact or case-insensitive key match.
 * Returns both the entry and the actual store key it was found under,
 * so callers can clean up legacy mixed-case keys when they differ from canonicalKey.
 */
function findStoreMatch(
  store: Record<string, SessionEntry>,
  ...candidates: string[]
): { entry: SessionEntry; key: string } | undefined {
  // Exact match first.
  for (const candidate of candidates) {
    if (candidate && store[candidate]) {
      return { entry: store[candidate], key: candidate };
    }
  }
  // Case-insensitive scan for ALL candidates.
  const loweredSet = new Set(candidates.filter(Boolean).map((c) => c.toLowerCase()));
  for (const key of Object.keys(store)) {
    if (loweredSet.has(key.toLowerCase())) {
      return { entry: store[key], key };
    }
  }
  return undefined;
}

/**
 * Find all on-disk store keys that match the given key case-insensitively.
 * Returns every key from the store whose lowercased form equals the target's lowercased form.
 */
export function findStoreKeysIgnoreCase(
  store: Record<string, unknown>,
  targetKey: string,
): string[] {
  const lowered = targetKey.toLowerCase();
  const matches: string[] = [];
  for (const key of Object.keys(store)) {
    if (key.toLowerCase() === lowered) {
      matches.push(key);
    }
  }
  return matches;
}

/**
 * Remove legacy key variants for one canonical session key.
 * Candidates can include aliases (for example, "agent:ops:main" when canonical is "agent:ops:work").
 */
export function pruneLegacyStoreKeys(params: {
  store: Record<string, unknown>;
  canonicalKey: string;
  candidates: Iterable<string>;
}) {
  const keysToDelete = new Set<string>();
  for (const candidate of params.candidates) {
    const trimmed = String(candidate ?? "").trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed !== params.canonicalKey) {
      keysToDelete.add(trimmed);
    }
    for (const match of findStoreKeysIgnoreCase(params.store, trimmed)) {
      if (match !== params.canonicalKey) {
        keysToDelete.add(match);
      }
    }
  }
  for (const key of keysToDelete) {
    delete params.store[key];
  }
}

export function migrateAndPruneGatewaySessionStoreKey(params: {
  cfg: ReturnType<typeof loadConfig>;
  key: string;
  store: Record<string, SessionEntry>;
}) {
  const target = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.key,
    store: params.store,
  });
  const primaryKey = target.canonicalKey;
  if (!params.store[primaryKey]) {
    const existingKey = target.storeKeys.find((candidate) => Boolean(params.store[candidate]));
    if (existingKey) {
      params.store[primaryKey] = params.store[existingKey];
    }
  }
  pruneLegacyStoreKeys({
    store: params.store,
    canonicalKey: primaryKey,
    candidates: target.storeKeys,
  });
  return { target, primaryKey, entry: params.store[primaryKey] };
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

export function parseGroupKey(
  key: string,
): { channel?: string; kind?: "group" | "channel"; id?: string } | null {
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

function isStorePathTemplate(store?: string): boolean {
  return typeof store === "string" && store.includes("{agentId}");
}

// G1 patch: return a URL pointing to a lightweight avatar HTTP route
// instead of embedding base64 data. `resolveIdentityAvatarUrl` reads each
// file from disk and base64-encodes it inline, which for tenants with 200+
// agents produces a 30+ MB single WebSocket response frame and kills the
// connection. The plugin registers a `/__avatars__/<agentId>` HTTP route
// which the UI lazy-loads on demand.
//
// The `?v=<mtime>` param versions the URL by the avatar FILE's mtime, so
// when avatar_set writes a new workspace avatar the URL changes and the
// browser's cached copy (the route serves Cache-Control: max-age) can't
// stick -- without it the UI kept the old face until cache expiry, even
// across reloads. A stat per agent per agents.list call is cheap (the
// expensive thing this route replaced was read+base64 per agent).
/**
 * Returns undefined when the configured avatar is not contained by the
 * workspace, so an escape advertises no URL at all. A merely MISSING file still
 * returns the base URL, because the route falls back to avatar.webp there.
 */
function buildAgentAvatarUrl(
  cfg: OpenClawConfig,
  agentId: string,
  avatarFile?: string,
): string | undefined {
  const base = `/__avatars__/${encodeURIComponent(agentId)}`;
  try {
    const workspace = path.resolve(resolveAgentWorkspaceDir(cfg, agentId));
    const file = avatarFile?.trim() || "avatar.webp";
    const resolved = path.resolve(workspace, file);
    if (resolved !== workspace && !resolved.startsWith(workspace + path.sep)) {
      return undefined;
    }
    // path.resolve normalises ".." but does not follow symlinks, so a lexical
    // check alone passes for a link whose own path sits inside the workspace
    // while its target does not. An agent can write that link itself, which
    // would hand the route any file the gateway can read. Compare real paths.
    const realWorkspace = tryResolveExistingPath(workspace);
    const realResolved = tryResolveExistingPath(resolved);
    if (realWorkspace && realResolved) {
      if (realResolved !== realWorkspace && !realResolved.startsWith(realWorkspace + path.sep)) {
        return undefined;
      }
    }
    const st = fs.statSync(resolved);
    return `${base}?v=${Math.floor(st.mtimeMs).toString(36)}`;
  } catch {
    return base;
  }
}

export function listAgentsForGateway(cfg: OpenClawConfig): {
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
    { name?: string; identity?: GatewayAgentRow["identity"] }
  >();
  for (const entry of cfg.agents?.list ?? []) {
    if (!entry?.id) {
      continue;
    }
    const identity = entry.identity
      ? {
          name: entry.identity.name?.trim() || undefined,
          theme: entry.identity.theme?.trim() || undefined,
          emoji: entry.identity.emoji?.trim() || undefined,
          avatar: entry.identity.avatar?.trim() || undefined,
          avatarUrl: entry.identity.avatar?.trim()
            ? buildAgentAvatarUrl(cfg, normalizeAgentId(entry.id), entry.identity.avatar)
            : undefined,
        }
      : undefined;
    configuredById.set(normalizeAgentId(entry.id), {
      name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined,
      identity,
    });
  }
  const agents = listAgentIds(cfg).map((id) => {
    const meta = configuredById.get(id);
    return {
      id,
      name: meta?.name,
      identity: meta?.identity,
    };
  });
  return { defaultId, mainKey, scope, agents };
}

function canonicalizeSessionKeyForAgent(agentId: string, key: string): string {
  const lowered = key.toLowerCase();
  if (lowered === "global" || lowered === "unknown") {
    return lowered;
  }
  if (lowered.startsWith("agent:")) {
    return lowered;
  }
  return `agent:${normalizeAgentId(agentId)}:${lowered}`;
}

function resolveDefaultStoreAgentId(cfg: OpenClawConfig): string {
  return normalizeAgentId(resolveDefaultAgentId(cfg));
}

export function resolveSessionStoreKey(params: {
  cfg: OpenClawConfig;
  sessionKey: string;
}): string {
  const raw = (params.sessionKey ?? "").trim();
  if (!raw) {
    return raw;
  }
  const rawLower = raw.toLowerCase();
  if (rawLower === "global" || rawLower === "unknown") {
    return rawLower;
  }

  const parsed = parseAgentSessionKey(raw);
  if (parsed) {
    const agentId = normalizeAgentId(parsed.agentId);
    const lowered = raw.toLowerCase();
    const canonical = canonicalizeMainSessionAlias({
      cfg: params.cfg,
      agentId,
      sessionKey: lowered,
    });
    if (canonical !== lowered) {
      return canonical;
    }
    return lowered;
  }

  const lowered = raw.toLowerCase();
  const rawMainKey = normalizeMainKey(params.cfg.session?.mainKey);
  if (lowered === "main" || lowered === rawMainKey) {
    return resolveMainSessionKey(params.cfg);
  }
  const agentId = resolveDefaultStoreAgentId(params.cfg);
  return canonicalizeSessionKeyForAgent(agentId, lowered);
}

function resolveSessionStoreAgentId(cfg: OpenClawConfig, canonicalKey: string): string {
  if (canonicalKey === "global" || canonicalKey === "unknown") {
    return resolveDefaultStoreAgentId(cfg);
  }
  const parsed = parseAgentSessionKey(canonicalKey);
  if (parsed?.agentId) {
    return normalizeAgentId(parsed.agentId);
  }
  return resolveDefaultStoreAgentId(cfg);
}

export function canonicalizeSpawnedByForAgent(
  cfg: OpenClawConfig,
  agentId: string,
  spawnedBy?: string,
): string | undefined {
  const raw = spawnedBy?.trim();
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === "global" || lower === "unknown") {
    return lower;
  }
  let result: string;
  if (raw.toLowerCase().startsWith("agent:")) {
    result = raw.toLowerCase();
  } else {
    result = `agent:${normalizeAgentId(agentId)}:${lower}`;
  }
  // Resolve main-alias references (e.g. agent:ops:main → configured main key).
  const parsed = parseAgentSessionKey(result);
  const resolvedAgent = parsed?.agentId ? normalizeAgentId(parsed.agentId) : agentId;
  return canonicalizeMainSessionAlias({ cfg, agentId: resolvedAgent, sessionKey: result });
}

function buildGatewaySessionStoreScanTargets(params: {
  cfg: OpenClawConfig;
  key: string;
  canonicalKey: string;
  agentId: string;
}): string[] {
  const targets = new Set<string>();
  if (params.canonicalKey) {
    targets.add(params.canonicalKey);
  }
  if (params.key && params.key !== params.canonicalKey) {
    targets.add(params.key);
  }
  if (params.canonicalKey === "global" || params.canonicalKey === "unknown") {
    return [...targets];
  }
  const agentMainKey = resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.agentId });
  if (params.canonicalKey === agentMainKey) {
    targets.add(`agent:${params.agentId}:main`);
  }
  return [...targets];
}

function resolveGatewaySessionStoreCandidates(
  cfg: OpenClawConfig,
  agentId: string,
): SessionStoreTarget[] {
  const storeConfig = cfg.session?.store;
  const defaultTarget = {
    agentId,
    storePath: resolveStorePath(storeConfig, { agentId }),
  };
  if (!isStorePathTemplate(storeConfig)) {
    return [defaultTarget];
  }
  const targets = new Map<string, SessionStoreTarget>();
  targets.set(defaultTarget.storePath, defaultTarget);
  for (const target of resolveAllAgentSessionStoreTargetsSync(cfg)) {
    if (target.agentId === agentId) {
      targets.set(target.storePath, target);
    }
  }
  return [...targets.values()];
}

function resolveGatewaySessionStoreLookup(params: {
  cfg: OpenClawConfig;
  key: string;
  canonicalKey: string;
  agentId: string;
  initialStore?: Record<string, SessionEntry>;
  /**
   * Opt in to the O(1) point-query fast path that returns a minimal one-entry
   * store. Only safe for callers that read `match`/`entry` and never the full
   * `store` map. `resolveGatewaySessionStoreTarget` must NOT set this -- it scans
   * the whole store for legacy case-variant keys to clean up.
   */
  pointQuery?: boolean;
}): {
  storePath: string;
  store: Record<string, SessionEntry>;
  match: { entry: SessionEntry; key: string } | undefined;
} {
  const scanTargets = buildGatewaySessionStoreScanTargets(params);
  const candidates = resolveGatewaySessionStoreCandidates(params.cfg, params.agentId);
  const fallback = candidates[0] ?? {
    agentId: params.agentId,
    storePath: resolveStorePath(params.cfg.session?.store, { agentId: params.agentId }),
  };

  // Fast path: resolve the entry with point/case-insensitive queries instead of
  // reading + JSON-parsing the whole store. This is the per-turn hot path --
  // loadSessionEntry fires on every agent event (transcript append, lifecycle
  // start/end, snapshot) plus chat.history/chat.activity, so a full read here cost
  // ~250ms+ per call on a tenant with tens of thousands of sessions and stacked up
  // to seconds of event-loop blocking per turn. `resolveSessionEntryByKey` does an
  // exact point query and, only on a miss, ONE case-insensitive SQLite lookup (key
  // scan, one row deserialised) -- so it covers everything findStoreMatch did
  // (exact + case-variant) without materialising the whole map. A miss is therefore
  // authoritative: return no match rather than falling through to a whole-store read.
  // Opt-in via `pointQuery` (loadSessionEntry only) because it returns a minimal
  // one-entry store; the legacy-cleanup caller needs the full map. Mirrors
  // findStoreMatch's exact-first, newest-across-candidates semantics.
  if (params.pointQuery && !params.initialStore && scanTargets.length > 0) {
    let best:
      | { storePath: string; key: string; entry: SessionEntry; updatedAt: number }
      | undefined;
    for (const candidate of candidates) {
      for (const target of scanTargets) {
        if (!target) {
          continue;
        }
        const hit = resolveSessionEntryByKey(candidate.storePath, target);
        if (hit) {
          const updatedAt = hit.entry.updatedAt ?? 0;
          if (!best || updatedAt >= best.updatedAt) {
            best = { storePath: candidate.storePath, key: hit.key, entry: hit.entry, updatedAt };
          }
          break; // exact-first within a candidate, like findStoreMatch
        }
      }
    }
    return {
      storePath: best?.storePath ?? fallback.storePath,
      store: best ? { [best.key]: best.entry } : {},
      match: best ? { entry: best.entry, key: best.key } : undefined,
    };
  }

  let selectedStorePath = fallback.storePath;
  let selectedStore = params.initialStore ?? loadSessionStore(fallback.storePath);
  let selectedMatch = findStoreMatch(selectedStore, ...scanTargets);
  let selectedUpdatedAt = selectedMatch?.entry.updatedAt ?? Number.NEGATIVE_INFINITY;

  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) {
      continue;
    }
    const store = loadSessionStore(candidate.storePath);
    const match = findStoreMatch(store, ...scanTargets);
    if (!match) {
      continue;
    }
    const updatedAt = match.entry.updatedAt ?? 0;
    // Mirror combined-store merge behavior so follow-up mutations target the
    // same backing store that won the listing merge when ids collide.
    if (!selectedMatch || updatedAt >= selectedUpdatedAt) {
      selectedStorePath = candidate.storePath;
      selectedStore = store;
      selectedMatch = match;
      selectedUpdatedAt = updatedAt;
    }
  }

  return {
    storePath: selectedStorePath,
    store: selectedStore,
    match: selectedMatch,
  };
}

export function resolveGatewaySessionStoreTarget(params: {
  cfg: OpenClawConfig;
  key: string;
  scanLegacyKeys?: boolean;
  store?: Record<string, SessionEntry>;
}): {
  agentId: string;
  storePath: string;
  canonicalKey: string;
  storeKeys: string[];
} {
  const key = params.key.trim();
  const canonicalKey = resolveSessionStoreKey({
    cfg: params.cfg,
    sessionKey: key,
  });
  const agentId = resolveSessionStoreAgentId(params.cfg, canonicalKey);
  const { storePath, store, match } = resolveGatewaySessionStoreLookup({
    cfg: params.cfg,
    key,
    canonicalKey,
    agentId,
    initialStore: params.store,
    // Callers that explicitly opt out of legacy-key scanning only need the
    // resolved store path. Keep that path scale-safe by using the same bounded
    // exact/case-insensitive lookup as loadSessionEntry.
    pointQuery: params.scanLegacyKeys === false,
  });

  if (canonicalKey === "global" || canonicalKey === "unknown") {
    const storeKeys = key && key !== canonicalKey ? [canonicalKey, key] : [key];
    return { agentId, storePath, canonicalKey, storeKeys };
  }

  const storeKeys = new Set<string>();
  storeKeys.add(canonicalKey);
  if (match?.key) {
    storeKeys.add(match.key);
  }
  if (key && key !== canonicalKey) {
    storeKeys.add(key);
  }
  if (params.scanLegacyKeys !== false) {
    // Scan the on-disk store for case variants of every target to find
    // legacy mixed-case entries (e.g. "agent:ops:MAIN" when canonical is "agent:ops:work").
    const scanTargets = buildGatewaySessionStoreScanTargets({
      cfg: params.cfg,
      key,
      canonicalKey,
      agentId,
    });
    for (const seed of scanTargets) {
      for (const legacyKey of findStoreKeysIgnoreCase(store, seed)) {
        storeKeys.add(legacyKey);
      }
    }
  }
  return {
    agentId,
    storePath,
    canonicalKey,
    storeKeys: Array.from(storeKeys),
  };
}

// Merge with existing entry based on latest timestamp to ensure data consistency and avoid overwriting with less complete data.
function mergeSessionEntryIntoCombined(params: {
  cfg: OpenClawConfig;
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
    };
  } else {
    combined[canonicalKey] = {
      ...existing,
      ...entry,
      spawnedBy: canonicalizeSpawnedByForAgent(
        cfg,
        agentId,
        entry.spawnedBy ?? existing?.spawnedBy,
      ),
    };
  }
}

export function loadCombinedSessionStoreForGateway(cfg: OpenClawConfig): {
  storePath: string;
  store: Record<string, SessionEntry>;
} {
  const storeConfig = cfg.session?.store;
  if (storeConfig && !isStorePathTemplate(storeConfig)) {
    const storePath = resolveStorePath(storeConfig);
    const defaultAgentId = normalizeAgentId(resolveDefaultAgentId(cfg));
    const store = loadSessionStore(storePath);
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
    const store = loadSessionStore(storePath);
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

  const storePath =
    typeof storeConfig === "string" && storeConfig.trim() ? storeConfig.trim() : "(multiple)";
  return { storePath, store: combined };
}

export function getSessionDefaults(cfg: OpenClawConfig): GatewaySessionsDefaults {
  const resolved = resolveConfiguredModelRef({
    cfg,
    defaultProvider: DEFAULT_PROVIDER,
    defaultModel: DEFAULT_MODEL,
  });
  const contextTokens =
    cfg.agents?.defaults?.contextTokens ??
    lookupContextTokens(resolved.model) ??
    DEFAULT_CONTEXT_TOKENS;
  return {
    modelProvider: resolved.provider ?? null,
    model: resolved.model ?? null,
    contextTokens: contextTokens ?? null,
  };
}

export function resolveSessionModelRef(
  cfg: OpenClawConfig,
  entry?:
    | SessionEntry
    | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride">,
  agentId?: string,
): { provider: string; model: string } {
  const resolved = agentId
    ? resolveDefaultModelForAgent({ cfg, agentId })
    : resolveConfiguredModelRef({
        cfg,
        defaultProvider: DEFAULT_PROVIDER,
        defaultModel: DEFAULT_MODEL,
      });

  // Prefer the last runtime model recorded on the session entry.
  // This is the actual model used by the latest run and must win over defaults.
  let provider = resolved.provider;
  let model = resolved.model;
  const runtimeModel = entry?.model?.trim();
  const runtimeProvider = entry?.modelProvider?.trim();
  if (runtimeModel) {
    if (runtimeProvider) {
      // Provider is explicitly recorded — use it directly. Re-parsing the
      // model string through parseModelRef would incorrectly split OpenRouter
      // vendor-prefixed model names (e.g. model="anthropic/claude-haiku-4.5"
      // with provider="openrouter") into { provider: "anthropic" }, discarding
      // the stored OpenRouter provider and causing direct API calls to a
      // provider the user has no credentials for.
      return { provider: runtimeProvider, model: runtimeModel };
    }
    const parsedRuntime = parseModelRef(runtimeModel, provider || DEFAULT_PROVIDER);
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
    const overrideProvider = entry?.providerOverride?.trim() || provider || DEFAULT_PROVIDER;
    const parsedOverride = parseModelRef(storedModelOverride, overrideProvider);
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

export function resolveSessionThinkingState(params: {
  cfg: OpenClawConfig;
  entry?: SessionEntry;
  agentId?: string;
  catalog?: ModelCatalogEntry[];
}): { level: string; isOverride: boolean } {
  if (params.entry?.thinkingLevel !== undefined) {
    return { level: params.entry.thinkingLevel, isOverride: true };
  }
  const { provider, model } = resolveSessionModelRef(params.cfg, params.entry, params.agentId);
  return {
    level: resolveThinkingDefault({
      cfg: params.cfg,
      provider,
      model,
      catalog: params.catalog,
    }),
    isOverride: false,
  };
}

export function resolveSessionModelIdentityRef(
  cfg: OpenClawConfig,
  entry?:
    | SessionEntry
    | Pick<SessionEntry, "model" | "modelProvider" | "modelOverride" | "providerOverride">,
  agentId?: string,
  fallbackModelRef?: string,
): { provider?: string; model: string } {
  const runtimeModel = entry?.model?.trim();
  const runtimeProvider = entry?.modelProvider?.trim();
  if (runtimeModel) {
    if (runtimeProvider) {
      return { provider: runtimeProvider, model: runtimeModel };
    }
    const inferredProvider = inferUniqueProviderFromConfiguredModels({
      cfg,
      model: runtimeModel,
    });
    if (inferredProvider) {
      return { provider: inferredProvider, model: runtimeModel };
    }
    if (runtimeModel.includes("/")) {
      const parsedRuntime = parseModelRef(runtimeModel, DEFAULT_PROVIDER);
      if (parsedRuntime) {
        return { provider: parsedRuntime.provider, model: parsedRuntime.model };
      }
      return { model: runtimeModel };
    }
    return { model: runtimeModel };
  }
  const fallbackRef = fallbackModelRef?.trim();
  if (fallbackRef) {
    const parsedFallback = parseModelRef(fallbackRef, DEFAULT_PROVIDER);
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
  const resolved = resolveSessionModelRef(cfg, entry, agentId);
  return { provider: resolved.provider, model: resolved.model };
}

export function buildGatewaySessionRow(params: {
  cfg: OpenClawConfig;
  storePath: string;
  store: Record<string, SessionEntry>;
  key: string;
  entry?: SessionEntry;
  now?: number;
  includeDerivedTitles?: boolean;
  includeLastMessage?: boolean;
  includeRelationships?: boolean;
  includeTranscriptUsageFallback?: boolean;
  /** Bulk callers pass this to avoid per-row store and runs-snapshot scans. */
  relationshipIndex?: SessionRelationshipIndex;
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
  const resolvedModel = resolveSessionModelIdentityRef(
    cfg,
    entry,
    sessionAgentId,
    subagentRun?.model,
  );
  const modelProvider = resolvedModel.provider;
  const model = resolvedModel.model ?? DEFAULT_MODEL;
  const transcriptUsage =
    params.includeTranscriptUsageFallback !== false &&
    (resolvePositiveNumber(resolveFreshSessionTotalTokens(entry)) === undefined ||
      resolvePositiveNumber(entry?.contextTokens) === undefined ||
      resolveEstimatedSessionCostUsd({
        cfg,
        provider: modelProvider,
        model,
        entry,
      }) === undefined)
      ? resolveTranscriptUsageFallback({
          cfg,
          key,
          entry,
          storePath,
          fallbackProvider: modelProvider,
          fallbackModel: model,
        })
      : null;
  const totalTokens =
    resolvePositiveNumber(resolveFreshSessionTotalTokens(entry)) ??
    resolvePositiveNumber(transcriptUsage?.totalTokens);
  const totalTokensFresh =
    typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0
      ? true
      : transcriptUsage?.totalTokensFresh === true;
  const childSessions =
    params.includeRelationships === false
      ? undefined
      : resolveChildSessionKeys(key, store, params.relationshipIndex);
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
    const fields = readSessionTitleFieldsFromTranscript(
      entry.sessionId,
      storePath,
      entry.sessionFile,
      sessionAgentId,
    );
    if (params.includeDerivedTitles) {
      derivedTitle = deriveSessionTitle(entry, fields.firstUserMessage);
    }
    if (params.includeLastMessage && fields.lastMessagePreview) {
      lastMessagePreview = fields.lastMessagePreview;
    }
  }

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
    easySessionVersion: entry?.easySessionVersion,
    systemSent: entry?.systemSent,
    abortedLastRun: entry?.abortedLastRun,
    thinkingLevel: entry?.thinkingLevel,
    fastMode: entry?.fastMode,
    verboseLevel: entry?.verboseLevel,
    reasoningLevel: entry?.reasoningLevel,
    elevatedLevel: entry?.elevatedLevel,
    sendPolicy: entry?.sendPolicy,
    inputTokens: entry?.inputTokens,
    outputTokens: entry?.outputTokens,
    totalTokens,
    totalTokensFresh,
    estimatedCostUsd,
    status: subagentRun ? subagentStatus : entry?.status,
    startedAt: subagentRun ? subagentStartedAt : entry?.startedAt,
    endedAt: subagentRun ? subagentEndedAt : entry?.endedAt,
    runtimeMs: subagentRun ? subagentRuntimeMs : entry?.runtimeMs,
    parentSessionKey: entry?.parentSessionKey,
    childSessions,
    responseUsage: entry?.responseUsage,
    modelProvider,
    model,
    contextTokens,
    deliveryContext: deliveryFields.deliveryContext,
    lastChannel: deliveryFields.lastChannel ?? entry?.lastChannel,
    lastTo: deliveryFields.lastTo ?? entry?.lastTo,
    lastAccountId: deliveryFields.lastAccountId ?? entry?.lastAccountId,
    loadedTools: entry?.loadedTools,
    loadedSkills: entry?.loadedSkills,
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
  task?: string;
  status?: string;
  startedAt?: number;
  endedAt?: number;
  /** ACP coding-harness runtime facts for `agent:*:acp:*` members. Absent when
   * the session has no ACP runtime metadata (for example after `/acp close`
   * cleared it) -- the UI treats that absence as "session ended". A dead
   * queue owner is NOT ended: the meta persists and the next prompt revives
   * the session, so `state` alone never means unusable. */
  acp?: {
    agent: string;
    mode: "persistent" | "oneshot";
    state: "idle" | "running" | "error";
    /** Session working directory (runtime-options override wins). Scalar for
     * the card subtitle; absent when the session has no recorded cwd. */
    cwd?: string;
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

function resolveGroupParentKey(
  key: string,
  store: Record<string, SessionEntry>,
): string | undefined {
  const entry = store[key];
  const storedParent = entry?.spawnedBy?.trim() || entry?.parentSessionKey?.trim();
  if (storedParent) {
    return storedParent;
  }
  return getSubagentRunByChildSessionKey(key)?.requesterSessionKey?.trim() || undefined;
}

function resolveSessionGroupStoreTargets(cfg: OpenClawConfig): SessionStoreTarget[] {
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

function loadSessionGroupEntry(params: {
  cfg: OpenClawConfig;
  key: string;
  store: Record<string, SessionEntry>;
  misses: Set<string>;
}): SessionEntry | undefined {
  const canonicalKey = resolveSessionStoreKey({ cfg: params.cfg, sessionKey: params.key });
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

function buildSessionGroupMember(params: {
  key: string;
  depth: number;
  parentKey: string | undefined;
  childKeys: string[];
  store: Record<string, SessionEntry>;
  cfg: OpenClawConfig;
}): SessionGroupMember {
  const { key, depth, parentKey, childKeys, store, cfg } = params;
  const entry = store[key];
  const run = getSubagentRunByChildSessionKey(key);
  const agentId = normalizeAgentId(
    parseAgentSessionKey(key)?.agentId ?? resolveDefaultAgentId(cfg),
  );
  return {
    key,
    sessionId: entry?.sessionId,
    agentId,
    parentKey,
    parentRelation: entry?.spawnedBy
      ? "spawnedBy"
      : entry?.parentSessionKey
        ? "parentSessionKey"
        : run && parentKey
          ? "spawnedBy"
          : undefined,
    childKeys,
    role: depth === 0 ? "root" : "child",
    depth,
    label: entry?.label ?? run?.label,
    displayName: entry?.displayName,
    task: run?.task,
    status: run ? resolveSubagentSessionStatus(run) : entry?.status,
    startedAt: run ? getSubagentSessionStartedAt(run) : entry?.startedAt,
    endedAt: run ? run.endedAt : entry?.endedAt,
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
              ? { cwd: entry.acp.runtimeOptions?.cwd?.trim() || entry.acp.cwd?.trim() }
              : {}),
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
 */
function* traverseSessionGroup(
  sessionKey: string,
): Generator<SessionGroupTraversalProgress, SessionGroupResult | null, void> {
  const cfg = loadConfig();
  const activeKey = resolveSessionStoreKey({ cfg, sessionKey });
  const targets = resolveSessionGroupStoreTargets(cfg);
  const store: Record<string, SessionEntry> = {};
  const misses = new Set<string>();
  const childKeysByParent = new Map<string, string[]>();
  const getEntry = (key: string) => loadSessionGroupEntry({ cfg, key, store, misses });
  const getChildKeys = (key: string): string[] => {
    const cached = childKeysByParent.get(key);
    if (cached) {
      return cached;
    }
    const childKeys = new Set<string>();
    const entry = getEntry(key);
    if (entry && Array.isArray(entry.childSessionKeys)) {
      for (const childKey of entry.childSessionKeys) {
        if (typeof childKey === "string" && childKey.trim()) {
          childKeys.add(resolveSessionStoreKey({ cfg, sessionKey: childKey }));
        }
      }
    }
    for (const run of listSubagentRunsForController(key)) {
      if (typeof run.childSessionKey === "string" && run.childSessionKey.trim()) {
        childKeys.add(resolveSessionStoreKey({ cfg, sessionKey: run.childSessionKey }));
      }
    }
    for (const child of SessionStore.findChildren(targets, key)) {
      const childKey = canonicalizeSessionKeyForAgent(child.agentId, child.sessionKey);
      mergeSessionEntryIntoCombined({
        cfg,
        combined: store,
        entry: child.entry,
        agentId: child.agentId,
        canonicalKey: childKey,
      });
      misses.delete(childKey);
      childKeys.add(childKey);
    }
    childKeys.delete(key);
    const resolved = [...childKeys];
    childKeysByParent.set(key, resolved);
    return resolved;
  };
  // The RPC wrapper yields here and between graph nodes. The synchronous
  // internal wrapper consumes the same traversal without yielding.
  yield { phase: "initial", members: 0 };
  const activeChildren = getChildKeys(activeKey);
  if (
    !getEntry(activeKey) &&
    !getSubagentRunByChildSessionKey(activeKey) &&
    activeChildren.length === 0
  ) {
    return null;
  }

  // Walk up to the group root via the child-side parent link.
  let rootKey = activeKey;
  getEntry(activeKey);
  let parentOf = resolveGroupParentKey(activeKey, store);
  const ancestorSeen = new Set<string>([activeKey]);
  while (parentOf && !ancestorSeen.has(parentOf)) {
    ancestorSeen.add(parentOf);
    rootKey = parentOf;
    getEntry(parentOf);
    parentOf = resolveGroupParentKey(parentOf, store);
    yield { phase: "ancestor", members: 0 };
  }

  // Walk down from the root, collecting the full descendant tree.
  const members: SessionGroupMember[] = [];
  const visited = new Set<string>();
  const queue: Array<{ key: string; depth: number; parentKey?: string }> = [
    { key: rootKey, depth: 0 },
  ];
  const scheduled = new Set<string>([rootKey]);
  for (let queueIndex = 0; queueIndex < queue.length; queueIndex += 1) {
    const node = queue[queueIndex]!;
    if (visited.has(node.key)) {
      continue;
    }
    visited.add(node.key);
    const childKeys = getChildKeys(node.key);
    members.push(
      buildSessionGroupMember({
        key: node.key,
        depth: node.depth,
        parentKey: node.parentKey,
        childKeys,
        store,
        cfg,
      }),
    );
    for (const ck of childKeys) {
      if (scheduled.has(ck)) {
        continue;
      }
      if (scheduled.size >= MAX_SESSION_GROUP_MEMBERS) {
        throw new Error(
          `session group exceeds the safe traversal limit (${MAX_SESSION_GROUP_MEMBERS})`,
        );
      }
      scheduled.add(ck);
      queue.push({ key: ck, depth: node.depth + 1, parentKey: node.key });
    }
    yield { phase: "descendant", members: members.length };
  }
  return { rootKey, activeKey, members };
}

export function loadSessionGroup(sessionKey: string): SessionGroupResult | null {
  const traversal = traverseSessionGroup(sessionKey);
  let step = traversal.next();
  while (!step.done) {
    step = traversal.next();
  }
  return step.value;
}

/**
 * Resolve a group without monopolising the gateway event loop. This is the RPC
 * path: each graph node remains a bounded point/index lookup, and control
 * returns to HTTP and websocket handling between nodes.
 */
export async function loadSessionGroupCooperatively(
  sessionKey: string,
  options: {
    timeoutMs?: number;
    onProgress?: (progress: SessionGroupTraversalProgress) => void;
  } = {},
): Promise<SessionGroupResult | null> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SESSION_GROUP_TIMEOUT_MS;
  const startedAt = Date.now();
  const traversal = traverseSessionGroup(sessionKey);
  let step = traversal.next();
  while (!step.done) {
    options.onProgress?.(step.value);
    await setImmediatePromise();
    if (timeoutMs > 0 && Date.now() - startedAt >= timeoutMs) {
      throw new Error(`session group traversal timed out after ${timeoutMs}ms`);
    }
    step = traversal.next();
  }
  return step.value;
}

type ListSessionsFromStoreParams = {
  cfg: OpenClawConfig;
  storePath: string;
  store: Record<string, SessionEntry>;
  opts: import("./protocol/index.js").SessionsListParams;
};

// How many rows to build between yields on the cooperative path. Row building
// is the expensive stretch (per-row transcript reads when stored usage fields
// are stale); everything after it is cheap comparisons.
const LIST_SESSIONS_ROWS_PER_YIELD = 64;

/**
 * Shared core for the sync and cooperative listings, following the
 * loadSessionGroup / loadSessionGroupCooperatively pattern above: the generator
 * yields between row batches, and the driver decides whether control returns
 * to the event loop.
 */
function* generateSessionsListResult(
  params: ListSessionsFromStoreParams,
): Generator<void, SessionsListResult, void> {
  const { cfg, storePath, store, opts } = params;
  const now = Date.now();

  const includeGlobal = opts.includeGlobal === true;
  const includeUnknown = opts.includeUnknown === true;
  const includeDerivedTitles = opts.includeDerivedTitles === true;
  const includeLastMessage = opts.includeLastMessage === true;
  const spawnedBy = typeof opts.spawnedBy === "string" ? opts.spawnedBy : "";
  const label = typeof opts.label === "string" ? opts.label.trim() : "";
  const agentId = typeof opts.agentId === "string" ? normalizeAgentId(opts.agentId) : "";
  const searchRaw = typeof opts.search === "string" ? opts.search.trim() : "";
  const useRegex = opts.regex === true;
  const updatedAfter =
    typeof opts.updatedAfter === "number" && Number.isFinite(opts.updatedAfter)
      ? opts.updatedAfter
      : undefined;
  const updatedBefore =
    typeof opts.updatedBefore === "number" && Number.isFinite(opts.updatedBefore)
      ? opts.updatedBefore
      : undefined;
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
    .filter(([key, entry]) => {
      if (!spawnedBy) {
        return true;
      }
      if (key === "unknown" || key === "global") {
        return false;
      }
      return entry?.spawnedBy === spawnedBy;
    })
    .filter(([, entry]) => {
      if (!label) {
        return true;
      }
      return entry?.label === label;
    });

  const relationshipIndex = buildSessionRelationshipIndex(store);
  const rows: GatewaySessionRow[] = [];
  let rowsSinceYield = 0;
  for (const [key, entry] of filteredEntries) {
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
        relationshipIndex,
      }),
    );
    rowsSinceYield += 1;
    if (rowsSinceYield >= LIST_SESSIONS_ROWS_PER_YIELD) {
      rowsSinceYield = 0;
      yield;
    }
  }

  let sessions = rows.toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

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

  const skipN =
    typeof opts.skip === "number" && Number.isFinite(opts.skip)
      ? Math.max(0, Math.floor(opts.skip))
      : 0;
  if (skipN > 0) {
    sessions = sessions.slice(skipN);
  }

  if (typeof opts.limit === "number" && Number.isFinite(opts.limit)) {
    const limit = Math.max(1, Math.floor(opts.limit));
    sessions = sessions.slice(0, limit);
  }

  return {
    ts: now,
    path: storePath,
    total,
    count: sessions.length,
    defaults: getSessionDefaults(cfg),
    sessions,
  };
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
 * List sessions without monopolising the gateway event loop. This is the RPC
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
