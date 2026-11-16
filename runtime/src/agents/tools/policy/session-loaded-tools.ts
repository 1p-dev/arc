/**
 * Per-session loaded tools: the accessors over `SessionEntry.loadedTools`.
 *
 * A tool the agent loads mid-session with `tools_load` persists for the rest
 * of that session, in the session store entry (`loadedTools`), and the turn's
 * allow list is the role's force-loaded set plus these. The G1 fork extension
 * that adds the field is in `src/config/sessions/types.ts`.
 *
 * The store is the agent's own session store, resolved by the runtime's
 * resolver (`resolveDefaultSessionStorePath`) -- the same file and the same
 * key the post-run merge writes, so a load and the run-end write meet on one
 * entry rather than in two namespaces.
 *
 * Reading is SYNC, because the prompt builder's tools phase reads loaded tools
 * while gathering and must not become async for it. Writes go through
 * `SessionStore.update`, which holds a file lock and merges atomically.
 *
 * Runtime-owned since chunk 07 stage two; the plugin's tools-visibility,
 * tools_search and tools_list reach these through
 * `player-one/plugin-sdk/player-one-tool-visibility`.
 */

import { SessionStore } from "../../../config/sessions.js";
import { resolveDefaultSessionStorePath } from "../../../config/sessions/paths.js";

/**
 * Read the agent's loadedTools for a session. Sync, since `loadSessionStore`
 * reads + caches the JSON file synchronously. Returns an empty array when
 * the session has no entry yet or has not loaded any extras.
 *
 * This used `skipCache: true` over a stale-read worry (a `tools_load` write
 * followed by a read within the same mtime tick), which cost a full parse of
 * a multi-MB sessions.json on every turn. The worry no longer applies:
 * Player One's store cache validates size as well as mtime, and its write path
 * updates the cache in-process, so a same-process write-then-read is always
 * fresh. `readonlyView` (G1 patch 79973ef) also skips the defensive clone;
 * the store must not be mutated here, so the array is copied before return.
 */
export function getLoadedTools(agentId: string, sessionKey: string): string[] {
  if (!agentId || !sessionKey) {
    return [];
  }
  try {
    const entry = SessionStore.get(resolveDefaultSessionStorePath(agentId), sessionKey);
    return [...(entry?.loadedTools ?? [])];
  } catch {
    // Missing entry, transient race -- treat as "no extras".
    return [];
  }
}

/**
 * Add tool names to the session's `loadedTools` array. Atomic via
 * `updateSessionStore`'s file lock. Returns the diff so callers can detect
 * no-op re-loads and skip the auto-bump.
 *
 * If no session entry exists yet (rare -- tools_load is normally called
 * from inside an active turn), the call is a no-op and reported as
 * "nothing added" so the auto-bump doesn't fire.
 */
export async function loadTools(
  agentId: string,
  sessionKey: string,
  toolNames: readonly string[],
): Promise<{ added: string[]; alreadyPresent: string[] }> {
  if (toolNames.length === 0 || !agentId || !sessionKey) {
    return { added: [], alreadyPresent: [] };
  }
  const added: string[] = [];
  const alreadyPresent: string[] = [];
  // No existing entry -> update() no-ops without invoking the updater, so
  // added/alreadyPresent stay empty (tools_load is a no-op), as before.
  await SessionStore.update(resolveDefaultSessionStorePath(agentId), sessionKey, async (existing) => {
    const current = new Set(existing.loadedTools ?? []);
    const next = [...(existing.loadedTools ?? [])];
    for (const name of toolNames) {
      if (current.has(name)) {
        alreadyPresent.push(name);
      } else {
        current.add(name);
        next.push(name);
        added.push(name);
      }
    }
    if (added.length === 0) {
      return null;
    }
    return { loadedTools: next, updatedAt: Date.now() };
  });
  return { added, alreadyPresent };
}

/**
 * Take tool names out of the session's `loadedTools`, the counterpart of
 * `loadTools` for the `pins` tool's remove. The partial-update path is the
 * store's intentional-shrink path, so the clobber guard keeps the removal.
 * The next run's tool list no longer has them; a run already going keeps the
 * schemas it attached until it ends, because the live attach only adds.
 * Returns the names that were there.
 */
export async function unloadTools(
  agentId: string,
  sessionKey: string,
  toolNames: readonly string[],
): Promise<string[]> {
  if (toolNames.length === 0 || !agentId || !sessionKey) {
    return [];
  }
  const removed: string[] = [];
  await SessionStore.update(resolveDefaultSessionStorePath(agentId), sessionKey, async (existing) => {
    const current = existing.loadedTools ?? [];
    removed.push(...current.filter((name) => toolNames.includes(name)));
    if (removed.length === 0) {
      return null;
    }
    return { loadedTools: current.filter((name) => !toolNames.includes(name)), updatedAt: Date.now() };
  });
  return removed;
}
