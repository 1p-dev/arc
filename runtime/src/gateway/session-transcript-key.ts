import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config/config.js";
import {
  findSessionEntriesBySessionFile,
  findSessionEntriesBySessionId,
  resolveAllAgentSessionStoreTargetsSync,
} from "../config/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveGatewaySessionStoreTarget, resolveSessionTranscriptCandidates } from "./session-utils.js";

// Bounded LRU. Without a cap, every unique transcript path resolved over the
// lifetime of the process accumulates in the map; long-running tenants with
// thousands of session resets/rotates over months would grow it unboundedly.
// 1024 entries is several times the warm working set (mai's session_index has
// ~2.4k rows but only a fraction are actively touched in any window) while
// keeping the cache footprint trivial (~250KB worst case).
const TRANSCRIPT_SESSION_KEY_CACHE_MAX = 1024;
const TRANSCRIPT_SESSION_KEY_CACHE = new Map<string, string>();
let transcriptKeyCacheHits = 0;
let transcriptKeyCacheMisses = 0;
let transcriptKeyCacheEvictions = 0;

function transcriptKeyCacheGet(targetPath: string): string | undefined {
  const value = TRANSCRIPT_SESSION_KEY_CACHE.get(targetPath);
  if (value === undefined) {
    transcriptKeyCacheMisses++;
    return undefined;
  }
  // Refresh LRU position by re-inserting at the end of the iteration order.
  TRANSCRIPT_SESSION_KEY_CACHE.delete(targetPath);
  TRANSCRIPT_SESSION_KEY_CACHE.set(targetPath, value);
  transcriptKeyCacheHits++;
  return value;
}

function transcriptKeyCacheSet(targetPath: string, sessionKey: string): void {
  if (TRANSCRIPT_SESSION_KEY_CACHE.has(targetPath)) {
    TRANSCRIPT_SESSION_KEY_CACHE.delete(targetPath);
  }
  TRANSCRIPT_SESSION_KEY_CACHE.set(targetPath, sessionKey);
  while (TRANSCRIPT_SESSION_KEY_CACHE.size > TRANSCRIPT_SESSION_KEY_CACHE_MAX) {
    const oldestKey = TRANSCRIPT_SESSION_KEY_CACHE.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    TRANSCRIPT_SESSION_KEY_CACHE.delete(oldestKey);
    transcriptKeyCacheEvictions++;
  }
}

function transcriptKeyCacheDelete(targetPath: string): void {
  TRANSCRIPT_SESSION_KEY_CACHE.delete(targetPath);
}

export interface SessionTranscriptKeyCacheStatus {
  size: number;
  maxSize: number;
  hits: number;
  misses: number;
  evictions: number;
  /** Hit rate as a fraction in [0, 1], or null if no lookups yet. */
  hitRate: number | null;
}

/**
 * Snapshot of the binding cache state for operator inspection
 * (sessions.cache_status RPC -- agency-agent/agency-agent#66).
 */
export function getSessionTranscriptKeyCacheStatus(): SessionTranscriptKeyCacheStatus {
  const total = transcriptKeyCacheHits + transcriptKeyCacheMisses;
  return {
    size: TRANSCRIPT_SESSION_KEY_CACHE.size,
    maxSize: TRANSCRIPT_SESSION_KEY_CACHE_MAX,
    hits: transcriptKeyCacheHits,
    misses: transcriptKeyCacheMisses,
    evictions: transcriptKeyCacheEvictions,
    hitRate: total > 0 ? transcriptKeyCacheHits / total : null,
  };
}

function resolveTranscriptPathForComparison(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function sessionKeyMatchesTranscriptPath(params: {
  cfg: ReturnType<typeof loadConfig>;
  store: Record<string, SessionEntry>;
  key: string;
  targetPath: string;
}): boolean {
  const entry = params.store[params.key];
  if (!entry?.sessionId) {
    return false;
  }
  const target = resolveGatewaySessionStoreTarget({
    cfg: params.cfg,
    key: params.key,
    scanLegacyKeys: false,
    store: params.store,
  });
  const sessionAgentId = normalizeAgentId(target.agentId);
  return resolveSessionTranscriptCandidates(entry.sessionId, target.storePath, entry.sessionFile, sessionAgentId).some(
    (candidate) => resolveTranscriptPathForComparison(candidate) === params.targetPath,
  );
}

/**
 * Clear the in-process binding cache that maps transcript paths to session
 * keys. Called by production paths (sessions.repoint / sessions.reload RPCs --
 * agency-agent/agency-agent#66) as well as tests. SIGUSR1 does not clear this
 * cache; only this function or a full process restart does. Also resets
 * hit/miss telemetry so the post-clear window has a fresh baseline.
 */
export function clearSessionTranscriptKeyCache(): void {
  TRANSCRIPT_SESSION_KEY_CACHE.clear();
  transcriptKeyCacheHits = 0;
  transcriptKeyCacheMisses = 0;
  transcriptKeyCacheEvictions = 0;
}

/** @deprecated alias kept for existing test imports; call clearSessionTranscriptKeyCache instead. */
export const clearSessionTranscriptKeyCacheForTests = clearSessionTranscriptKeyCache;

/**
 * The rows that could possibly own this transcript path, and no others.
 *
 * THE INVARIANT THIS RESTS ON, checked in `session-utils.fs.ts`: every path
 * `resolveSessionTranscriptCandidates` can produce for a session is either
 * `resolveSessionTranscriptPathInDir(sessionId, dir)` -- whose BASENAME is built
 * from the sessionId -- or a resolution of that session's stored `sessionFile`.
 * There is no third source. So a row that owns `targetPath` is found by the
 * sessionId in the basename, or by its stored `sessionFile`, and the union of
 * the two arms below is a superset of what the old walk considered.
 *
 * A miss returns an empty map, which is the answer the walk gave when no row
 * matched -- for a few indexed lookups instead of a read and JSON.parse of every
 * namespace.
 */
function buildTranscriptCandidateStore(
  cfg: ReturnType<typeof loadConfig>,
  targetPath: string,
): Record<string, SessionEntry> {
  const targets = resolveAllAgentSessionStoreTargetsSync(cfg);
  const store: Record<string, SessionEntry> = {};
  const add = (rows: ReadonlyArray<{ sessionKey: string; entry: SessionEntry }>) => {
    for (const row of rows) {
      store[row.sessionKey] = row.entry;
    }
  };
  // Every sessionId the filename could be carrying. A derived transcript name is
  // `<sessionId>.jsonl` or `<sessionId>-topic-<threadId>.jsonl`, so the id is
  // the basename, the basename up to `-topic-`, or -- for a name with other
  // decoration around it -- the uuid inside it. Three cheap indexed lookups
  // beats one scan of every namespace, and covering all three means a
  // non-uuid sessionId is found too, rather than only the shapes
  // `randomUUID` happens to produce.
  const basename = path.basename(targetPath).replace(/\.jsonl$/i, "");
  const sessionIdCandidates = new Set<string>([basename]);
  const topicIndex = basename.indexOf("-topic-");
  if (topicIndex > 0) {
    sessionIdCandidates.add(basename.slice(0, topicIndex));
  }
  const uuidMatch = basename.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (uuidMatch) {
    sessionIdCandidates.add(uuidMatch[0]);
  }
  for (const sessionId of sessionIdCandidates) {
    if (sessionId) {
      add(findSessionEntriesBySessionId(targets, sessionId));
    }
  }
  // Arm 2: a path stored verbatim in `$.sessionFile`, which arm 1 cannot
  // reconstruct. `resolveSessionFilePath` resolves a stored value WITHIN the
  // sessions directory, so the stored form may be absolute, relative, or a bare
  // filename while the target is always absolute -- all three are asked for.
  for (const candidate of new Set([targetPath, path.resolve(targetPath), path.basename(targetPath)])) {
    if (candidate) {
      add(findSessionEntriesBySessionFile(targets, candidate));
    }
  }
  return store;
}

export function resolveSessionKeyForTranscriptFile(sessionFile: string): string | undefined {
  const targetPath = resolveTranscriptPathForComparison(sessionFile);
  if (!targetPath) {
    return undefined;
  }
  const cfg = loadConfig();
  // Indexed candidates, not a walk of every namespace (#735). This was incident
  // 3 itself -- the walk cost 852 to 1252 ms at the tenant's 5788 sessions and
  // charged it to `system-entry:tail` -- and the previous fix (e4f684338,
  // 5724c1779) was to stop CALLING it, by making every transcript emitter name
  // its session (`system-entry-live-push-key.sites.test.ts` pins each site).
  // That left a function nothing should reach which was still ruinous if
  // anything did.
  //
  // Two arms, because neither alone is complete and their union is a superset of
  // what the walk considered:
  //   - the sessionId embedded in the transcript FILENAME, over the v5 index.
  //     Every shape `resolveSessionTranscriptCandidates` produces is built from
  //     it, so this catches any row whose path was never stored explicitly.
  //   - the stored `$.sessionFile` equal to the target, over its own index. This
  //     catches a row whose path the filename cannot reproduce.
  //
  // The predicate is unchanged: `sessionKeyMatchesTranscriptPath` still decides,
  // on the same resolved-candidate comparison, over a bounded map.
  const store = buildTranscriptCandidateStore(cfg, targetPath);

  const cachedKey = transcriptKeyCacheGet(targetPath);
  if (
    cachedKey &&
    sessionKeyMatchesTranscriptPath({
      cfg,
      store,
      key: cachedKey,
      targetPath,
    })
  ) {
    return cachedKey;
  }

  for (const [key, entry] of Object.entries(store)) {
    if (!entry?.sessionId || key === cachedKey) {
      continue;
    }
    if (
      sessionKeyMatchesTranscriptPath({
        cfg,
        store,
        key,
        targetPath,
      })
    ) {
      transcriptKeyCacheSet(targetPath, key);
      return key;
    }
  }

  transcriptKeyCacheDelete(targetPath);
  return undefined;
}
