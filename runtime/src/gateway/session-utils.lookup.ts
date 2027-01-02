import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { type PlayerOneConfig, loadConfig } from "../config/config.js";
import {
  canonicalizeMainSessionAlias,
  getSessionEntriesIgnoringCase,
  resolveSessionEntryByKey,
  resolveAllAgentSessionStoreTargetsSync,
  resolveAgentMainSessionKey,
  resolveMainSessionKey,
  resolveStorePath,
  type SessionEntry,
  type SessionStoreTarget,
} from "../config/sessions.js";
import { normalizeAgentId, normalizeMainKey, parseAgentSessionKey } from "../routing/session-key.js";
import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import { isTopLevelMarker } from "../sessions/session-lineage.js";

/**
 * The session-store lookup cluster: which store and which key hold one session.
 *
 * Split out of `session-utils.ts` so that the writers which only need
 * `loadSessionEntry` (the system-entry writer above all) do not carry the hub's
 * listing and group machinery, which imports the subagent registry and, through
 * it, the whole agent runner and every channel extension. Measured 2026-08-29:
 * that one import made `player-one/plugin-sdk/player-one-sessions` an 8,684-module graph.
 *
 * `loadSessionEntry` is the per-turn hot path (2026-06-14: whole-store reads cost
 * 250 ms per call at 22k sessions); its point-query semantics are pinned in
 * `session-utils.lookup.test.ts` and are unchanged by the split.
 */

export function loadSessionEntry(sessionKey: string) {
  const cfg = loadConfig();
  const requestedKey = sessionKey.trim();
  const canonicalKey = resolveSessionStoreKey({ cfg, sessionKey });
  const agentId = resolveSessionStoreAgentId(cfg, canonicalKey);
  const { storePath, store, match } = resolveGatewaySessionStoreLookup({
    cfg,
    key: requestedKey,
    canonicalKey,
    agentId,
    pointQuery: true,
  });
  const legacyKey = match?.key !== canonicalKey ? match?.key : undefined;
  return {
    cfg,
    storePath,
    store,
    entry: match?.entry,
    canonicalKey,
    legacyKey,
    requestedKey,
  };
}

/**
 * The key a live transcript push must name, from the key a writer holds.
 *
 * Every listener of `emitSessionTranscriptUpdate` begins
 * `update.sessionKey ?? resolveSessionKeyForTranscriptFile(update.sessionFile)`,
 * and that fallback loads the combined session store and `realpathSync`-walks
 * every key in it -- 852-1252 ms at the tenant's 5788 sessions, which is what
 * `system-entry:tail` was charging for in the 0.3.198 and 0.3.201 shakedowns.
 * A writer that says which session it wrote to removes the walk entirely.
 *
 * It has to be the CANONICAL key, though, or the push is worse than the walk:
 * it names a session nobody is subscribed to and the update is silently lost.
 * `agent:main:MAIN` is the sharp case -- the resolver answers `agent:main:main`
 * and a raw key does not. This is the same answer `loadSessionEntry` puts in
 * `canonicalKey`, without its point query, for the writers that do not need
 * the entry.
 *
 * Returns undefined for a key that canonicalises to nothing, so a caller can
 * spread the result and fall back to today's resolution rather than emit an
 * empty string.
 */
export function canonicalSessionKeyForBroadcast(sessionKey: string | undefined): string | undefined {
  const raw = sessionKey?.trim();
  if (!raw) {
    return undefined;
  }
  const canonical = resolveSessionStoreKey({
    cfg: loadConfig(),
    sessionKey: raw,
  }).trim();
  return canonical || undefined;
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
  const loweredSet = new Set(candidates.filter(Boolean).map((c) => normalizeSessionKey(c)));
  for (const key of Object.keys(store)) {
    if (loweredSet.has(normalizeSessionKey(key))) {
      return { entry: store[key], key };
    }
  }
  return undefined;
}

/**
 * Find all on-disk store keys that match the given key case-insensitively.
 * Returns every key from the store whose lowercased form equals the target's lowercased form.
 */
export function findStoreKeysIgnoreCase(store: Record<string, unknown>, targetKey: string): string[] {
  const lowered = normalizeSessionKey(targetKey);
  const matches: string[] = [];
  for (const key of Object.keys(store)) {
    if (normalizeSessionKey(key) === lowered) {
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
    const trimmed = (candidate ?? "").trim();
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

export function isStorePathTemplate(store?: string): boolean {
  return typeof store === "string" && store.includes("{agentId}");
}

export function canonicalizeSessionKeyForAgent(agentId: string, key: string): string {
  const lowered = normalizeSessionKey(key);
  if (lowered === "global" || lowered === "unknown") {
    return lowered;
  }
  if (lowered.startsWith("agent:")) {
    return lowered;
  }
  return `agent:${normalizeAgentId(agentId)}:${lowered}`;
}

export function resolveDefaultStoreAgentId(cfg: PlayerOneConfig): string {
  return normalizeAgentId(resolveDefaultAgentId(cfg));
}

export function resolveSessionStoreKey(params: { cfg: PlayerOneConfig; sessionKey: string }): string {
  const raw = (params.sessionKey ?? "").trim();
  if (!raw) {
    return raw;
  }
  const rawLower = normalizeSessionKey(raw);
  if (rawLower === "global" || rawLower === "unknown") {
    return rawLower;
  }

  const parsed = parseAgentSessionKey(raw);
  if (parsed) {
    const agentId = normalizeAgentId(parsed.agentId);
    const lowered = normalizeSessionKey(raw);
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

  const lowered = normalizeSessionKey(raw);
  const rawMainKey = normalizeMainKey(params.cfg.session?.mainKey);
  if (lowered === "main" || lowered === rawMainKey) {
    return resolveMainSessionKey(params.cfg);
  }
  const agentId = resolveDefaultStoreAgentId(params.cfg);
  return canonicalizeSessionKeyForAgent(agentId, lowered);
}

export function resolveSessionStoreAgentId(cfg: PlayerOneConfig, canonicalKey: string): string {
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
  cfg: PlayerOneConfig,
  agentId: string,
  spawnedBy?: string,
): string | undefined {
  const raw = spawnedBy?.trim();
  if (!raw) {
    return undefined;
  }
  const lower = normalizeSessionKey(raw);
  // A detached session's place is no key, so it is not given an agent's prefix.
  if (lower === "global" || lower === "unknown" || isTopLevelMarker(lower)) {
    return lower;
  }
  let result: string;
  if (lower.startsWith("agent:")) {
    result = lower;
  } else {
    result = `agent:${normalizeAgentId(agentId)}:${lower}`;
  }
  // Resolve main-alias references (e.g. agent:ops:main → configured main key).
  const parsed = parseAgentSessionKey(result);
  const resolvedAgent = parsed?.agentId ? normalizeAgentId(parsed.agentId) : agentId;
  return canonicalizeMainSessionAlias({
    cfg,
    agentId: resolvedAgent,
    sessionKey: result,
  });
}

/** Every key a chat's row is looked up under. */
export function buildGatewaySessionStoreScanTargets(params: {
  cfg: PlayerOneConfig;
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
  const agentMainKey = resolveAgentMainSessionKey({
    cfg: params.cfg,
    agentId: params.agentId,
  });
  if (params.canonicalKey === agentMainKey) {
    targets.add(`agent:${params.agentId}:main`);
  }
  return [...targets];
}

function resolveGatewaySessionStoreCandidates(cfg: PlayerOneConfig, agentId: string): SessionStoreTarget[] {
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

/**
 * The rows this lookup can possibly care about, and no others (#735).
 *
 * This branch does not want ONE entry -- that is the `pointQuery` path above. It
 * wants every stored SPELLING of the scan targets, because
 * `resolveGatewaySessionStoreTarget` hands them to
 * `migrateAndPruneGatewaySessionStoreKey`, which migrates the survivor onto the
 * canonical key and DELETES the rest. `dbReadEntryCaseInsensitive` could not
 * serve it (it stops at the first match), so this was the last whole-store read
 * left in the gateway's lookup path.
 *
 * The conversion deliberately does not reimplement any predicate.
 * `findStoreMatch` and `findStoreKeysIgnoreCase` run downstream exactly as they
 * did; only their INPUT shrinks, from every row of the namespace to the rows
 * whose key matches a scan target ignoring case. Both callers derive their seeds
 * from the same `buildGatewaySessionStoreScanTargets(params)`, so this map is a
 * superset of what either can ask about and neither can notice the difference.
 *
 * One thing genuinely improves. Iterating the old map meant iterating whatever
 * order the query planner returned rows in, so which of several case variants
 * `findStoreMatch` settled on was never a defined answer; this map arrives
 * ordered by `session_key`.
 */
function candidateStore(storePath: string, scanTargets: readonly string[]): Record<string, SessionEntry> {
  const out: Record<string, SessionEntry> = {};
  for (const [key, entry] of getSessionEntriesIgnoringCase(storePath, scanTargets)) {
    out[key] = entry;
  }
  return out;
}

export function resolveGatewaySessionStoreLookup(params: {
  cfg: PlayerOneConfig;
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
    storePath: resolveStorePath(params.cfg.session?.store, {
      agentId: params.agentId,
    }),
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
      | {
          storePath: string;
          key: string;
          entry: SessionEntry;
          updatedAt: number;
        }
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
            best = {
              storePath: candidate.storePath,
              key: hit.key,
              entry: hit.entry,
              updatedAt,
            };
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
  let selectedStore = params.initialStore ?? candidateStore(fallback.storePath, scanTargets);
  let selectedMatch = findStoreMatch(selectedStore, ...scanTargets);
  let selectedUpdatedAt = selectedMatch?.entry.updatedAt ?? Number.NEGATIVE_INFINITY;

  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) {
      continue;
    }
    const store = candidateStore(candidate.storePath, scanTargets);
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
  cfg: PlayerOneConfig;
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
