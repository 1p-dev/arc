import type { SessionEntry } from "./types.js";

/**
 * `loadedTools` / `loadedSkills`, `conversationModes`, and conversation
 * `todos` are owned by plugin tools and the web UI. Those mutate the fields
 * OUT OF BAND mid-run, through the locked partial-update path
 * (`updateSessionStoreEntry`), which reads the row fresh inside the lock and
 * merges only the changed field.
 *
 * The reply/run lifecycle, by contrast, persists a `sessionEntry` working copy
 * that was captured at run start. When such a write spreads that full snapshot
 * over the live row (`{ ...existing, ...snapshot }`), the snapshot's STALE
 * `loadedTools` (run-start value) wins over the fresh DB value — reverting a tool
 * loaded mid-run. The auto-bump continuation then reads the reverted set, the
 * tool is missing, and the agent re-loads it. In the steady state that is a
 * wasted bump + round-trip per tool (double-load); when the clobber repeats every
 * turn it becomes an unbounded tool-load loop that NO safeguard catches, because
 * each `tools_load` genuinely succeeds — it just never stays attached. Lost
 * update; reproduces only when the lifecycle write reliably lands right after the
 * load (i.e. on a fast machine). Live repro 2026-06-21.
 *
 * Route every lifecycle write that persists a full snapshot through here so the
 * LIVE (DB) plugin state always wins. Intentional changes (`tools_load`, TODO edits,
 * the clears, `/reset`'s new-session creation) go through the
 * partial-update / fresh-entry paths and are unaffected — they never spread a
 * stale full snapshot over the live row.
 */
export function mergeSessionEntryPreservingLoadState(
  existing: SessionEntry | undefined,
  next: SessionEntry,
): SessionEntry {
  const merged: SessionEntry = { ...existing, ...next };
  // Plugin-owned fields: the live row wins whenever it has a value. Fall back to
  // the incoming entry only for a genuinely new row (no existing value yet).
  if (existing?.loadedTools !== undefined) {
    merged.loadedTools = existing.loadedTools;
  }
  if (existing?.loadedSkills !== undefined) {
    merged.loadedSkills = existing.loadedSkills;
  }
  if (existing?.conversationModes !== undefined) {
    merged.conversationModes = existing.conversationModes;
  }
  if (existing?.todos !== undefined) {
    merged.todos = existing.todos;
  }
  return merged;
}
