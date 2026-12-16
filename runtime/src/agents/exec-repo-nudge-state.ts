import { normalizeSessionKey } from "../sessions/session-key-utils.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * Bounded per-session state registry for Arc-native `exec` R2 repo-memory nudges
 * (`agents/exec-repo-nudge.ts`). Kept as a minimal leaf with no runtime imports so
 * compaction completion paths (`compaction-service.ts`,
 * `pi-embedded-subscribe.handlers.compaction.ts`) can re-arm R2 without loading the
 * rest of the feature (mirrors `agents/repo-rules/told.ts`).
 */

/** Maximum sessions kept in memory before oldest-first eviction (re-hydrated from transcript on next turn). */
const MAX_SESSIONS = 2_000;

export type NativeExecRepoSessionHandle = {
  onCompacted: () => void;
};

const STATE_KEY = Symbol.for("player-one.nativeExecRepoNudgeSessions");

export function getNativeExecRepoSessionMap(): Map<string, NativeExecRepoSessionHandle> {
  return resolveGlobalSingleton(STATE_KEY, () => new Map<string, NativeExecRepoSessionHandle>());
}

export function getNativeExecRepoSession(sessionKey: string): NativeExecRepoSessionHandle | undefined {
  const key = normalizeSessionKey(sessionKey);
  if (!key) {
    return undefined;
  }
  const map = getNativeExecRepoSessionMap();
  const existing = map.get(key);
  if (!existing) {
    return undefined;
  }
  // Touch LRU order.
  map.delete(key);
  map.set(key, existing);
  return existing;
}

export function setNativeExecRepoSession(sessionKey: string, state: NativeExecRepoSessionHandle): void {
  const key = normalizeSessionKey(sessionKey);
  if (!key) {
    return;
  }
  const map = getNativeExecRepoSessionMap();
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, state);
  while (map.size > MAX_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    map.delete(oldest);
  }
}

/** The session compacted: bump its observer generation so R2 re-arms while keeping known repo identities. */
export function notifyNativeExecRepoCompaction(sessionKey: string | undefined): void {
  const key = normalizeSessionKey(sessionKey);
  if (!key) {
    return;
  }
  getNativeExecRepoSessionMap().get(key)?.onCompacted();
}

export function resetNativeExecRepoNudgeStateForTests(): void {
  getNativeExecRepoSessionMap().clear();
}
