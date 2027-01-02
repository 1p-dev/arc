import type { SessionEntry } from "./types.js";

/**
 * A session's place: who it reports to, its division, its role, and the depth
 * and root restamped below it. A move rewrites them while the session may be
 * mid-run, through the partial update, and no lifecycle write originates them
 * for a row that exists: the patch gate, the reset and the arc team writes all
 * go round this merge. So a run-end snapshot taken before a move cannot put the
 * old place back. The chokepoint also checks these for a change while set.
 */
export const LIVE_ROW_PLACE_FIELDS = ["reportsTo", "arcTeam", "role", "spawnDepth", "rootSessionKey"] as const;

/**
 * `loadedTools` / `loadedSkills`, `conversationModes`, and conversation
 * `todos` and `todoLists` are owned by plugin tools and the web UI. Those mutate the fields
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
 * the clears, a reset's new-session creation) go through the
 * partial-update / fresh-entry paths and are unaffected — they never spread a
 * stale full snapshot over the live row.
 *
 * For a row that EXISTS the live value wins whether or not it HAS one. Guarding
 * only the shrink direction left the reset direction open: nothing that reaches
 * this function ever originates a value for these fields (they are written by
 * the tools, the web UI and the clears, all through the partial-update path), so
 * a snapshot carrying a value the live row lacks is carrying a value something
 * deliberately removed. Reading absence as "no value yet" let a stale run-start
 * snapshot RESURRECT what a clear had just dropped, silently -- the clobber
 * guard's own drop-list sees nothing dropped, so it does not even warn. That is
 * how a project change appeared not to clear a chat's loaded skills (#650): the
 * clear landed, then the in-flight run's end-of-turn write put them back, which
 * is the common case rather than the rare one because `project_current` moves
 * the chat the agent is mid-turn in. Only a genuinely new row (no `existing` at
 * all) takes the incoming value.
 */
const LIVE_ROW_OWNS = [
  "loadedTools",
  "loadedSkills",
  // The hydration record is written mid-run by context_search, the same way.
  "hydrated",
  // Repository memory spaces that answered context_search mid-run (`search/searched-repos-record.ts`).
  "searchedRepos",
  "conversationModes",
  "todos",
  "todoLists",
  // The `pins` tool writes this mid-run too: a session pins for itself in its
  // own turn, and a run-start snapshot would put the old list back.
  "pins",
  // Armed on compaction completion and cleared mid-run by `pins(action="confirm")`.
  "postCompactionHold",
  // `teammate` start appends to it during the starter's own turn.
  "arcTeamsLed",
  // The keys a harness was started with are written in the spawn, before its first turn.
  "harnessKeys",
  // One-job peer pairing written at `teammate(action="start", pairWith=...)` (`sessions/paired-session.ts`).
  "pairedWith",
  // Runtime-authored per-session execution target written via locked partial update (`sessions/session-target-store.ts`).
  "sessionTarget",
  // Written with it.
  "harnessChosenBy",
  // The account the harness pool serves the session's key on, written while the harness runs (`harness-pool/session-pin.ts`).
  "harnessAccounts",
  // The account a turn is on, written as the run starts on it (`pi-embedded-runner/run/keep-account.ts`).
  "keptAccounts",
  // Kept at the start and taken by the first reply, while the turn holds its own copy of the row (`ignored-rule-model.ts`).
  "ignoredRuleModel",
  // The account pool bound to this session/task and who assigned it, written out of band via partial updates.
  "poolId",
  "poolAssignedBy",
  "poolInheritedFromOperator",
  "poolInheritedAt",
  "poolCoversChildren",
  // The operator's go-ahead for an arc, set or withdrawn by `arc.approve` while its top chat may be mid-run.
  "arcApprovedAt",
  ...LIVE_ROW_PLACE_FIELDS,
  // Stamped when the session messages its lead, in its own turn.
  "lastReportedAt",
  // Set by lifecycle persistence when every eligible account is cooling down and cleared on next run start (T-1210).
  "waiting",
] as const satisfies readonly (keyof SessionEntry)[];

export function mergeSessionEntryPreservingLoadState(
  existing: SessionEntry | undefined,
  next: SessionEntry,
): SessionEntry {
  const merged: SessionEntry = { ...existing, ...next };
  if (!existing) {
    // A genuinely new row: the incoming entry is the only source there is.
    return merged;
  }
  for (const field of LIVE_ROW_OWNS) {
    const live = existing[field];
    if (live === undefined) {
      delete merged[field];
    } else {
      merged[field] = live as never;
    }
  }
  return merged;
}
