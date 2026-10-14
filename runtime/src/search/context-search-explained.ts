/**
 * What a session has already been told about ranked results (operator
 * ruling). Every ranked result used to repeat the same explanation: how to
 * read the numbers, when to stop, that labels are shortened, and that raw:
 * true gives the full list; an ignored parameter was explained again on every
 * call. The model pays for each repeat. They are now said once per session,
 * and once more after each compaction, which may have summarised the first
 * telling away.
 *
 * A compaction is read from the session's `compactionCount`, one row read by
 * the caller (`loadSessionMetaPoint`); never the transcript. A call with no
 * session key is always told everything. The store is in memory, bounded and
 * process-wide on a global symbol (a module-local memo splits when the plugin
 * loader evaluates this module twice, engram/concepts/problems/
 * plugin-double-evaluation.md); a gateway restart forgets it, and the next
 * result is simply explained again.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** The explanation lines and the raw fallback line, as one thing to tell. */
export const HEADER_EXPLANATION = "header";

/** One ignored parameter, told once like the rest. */
export function ignoredParameterKey(name: string): string {
  return `ignored:${name}`;
}

/** Sessions remembered at once; the least recently used goes first. */
const MAX_SESSIONS = 2000;

type Told = { compactionCount: number; keys: Set<string> };

const store = resolveGlobalSingleton<Map<string, Told>>(
  Symbol.for("player-one.search.context-search-explained"),
  () => new Map(),
);

/**
 * Of `keys`, the ones this session has not been told since its last
 * compaction, which are recorded as told now. With no session key, or a count
 * that cannot be read, all of them, and nothing is recorded.
 */
export function takeExplanations(
  sessionKey: string | undefined,
  compactionCount: () => number | undefined,
  keys: readonly string[],
): Set<string> {
  if (!sessionKey) {
    return new Set(keys);
  }
  const count = compactionCount();
  if (count === undefined) {
    return new Set(keys);
  }
  const known = store.get(sessionKey);
  const told = known && known.compactionCount === count ? known : { compactionCount: count, keys: new Set<string>() };
  const fresh = new Set(keys.filter((key) => !told.keys.has(key)));
  for (const key of fresh) {
    told.keys.add(key);
  }
  store.delete(sessionKey);
  store.set(sessionKey, told);
  while (store.size > MAX_SESSIONS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    store.delete(oldest);
  }
  return fresh;
}

/** @internal -- tests only. */
export function resetExplanationsForTests(): void {
  store.clear();
}
