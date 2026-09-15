import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  loadCombinedSessionStoreForGateway,
  resolveGatewaySessionStoreTarget,
  resolveSessionTranscriptCandidates,
} from "./session-utils.js";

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

function resolveTranscriptPathForComparison(
  value: string | undefined,
): string | undefined {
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
  return resolveSessionTranscriptCandidates(
    entry.sessionId,
    target.storePath,
    entry.sessionFile,
    sessionAgentId,
  ).some(
    (candidate) =>
      resolveTranscriptPathForComparison(candidate) === params.targetPath,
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
export const clearSessionTranscriptKeyCacheForTests =
  clearSessionTranscriptKeyCache;

export function resolveSessionKeyForTranscriptFile(
  sessionFile: string,
): string | undefined {
  const targetPath = resolveTranscriptPathForComparison(sessionFile);
  if (!targetPath) {
    return undefined;
  }
  const cfg = loadConfig();
  // turn-path: whole-read allowed because nothing on a turn reaches it any more.
  // This is incident 3 itself -- the walk cost 852 to 1252 ms at the tenant's
  // 5788 sessions and charged it to `system-entry:tail` -- and the fix
  // (e4f684338, 5724c1779) was to make every transcript emitter name its session
  // so no listener falls back here. `system-entry-live-push-key.sites.test.ts`
  // pins each of those emitters, one case per site. Only a listener handed no
  // key arrives, and there is no longer a writer that hands none.
  const { store } = loadCombinedSessionStoreForGateway(
    cfg,
    "gateway:transcript-key",
  );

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
