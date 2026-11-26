/**
 * Where a filed task stands by its own status: open, waiting, blocked or done. This is the one place the rule lives
 * (A-1126-23, 26 Nov 2026). The feed stamps each task it answers with `section` and filters by it when asked; the live
 * arc's Tasks page reads the stamp and keeps no copy. A task's latest journal entry still says where it stands where
 * the journal speaks; this is what the files say.
 *
 * A status is a lower-case phrase (`parse.ts`), read by the whole phrase or its first word ("merged, day 2" is done).
 * A filed status never says a task is running: "active", "in progress" and the like say it is open, not that anyone
 * is at work on it (Frank, 26 Nov 2026 09:37: "Active = open but idle"). Any other word is open.
 */

export const TASK_SECTIONS = ["open", "waiting", "blocked", "done"] as const;
export type TaskSection = (typeof TASK_SECTIONS)[number];

const FILED_SECTION: ReadonlyMap<string, TaskSection> = new Map<string, TaskSection>([
  ["in progress", "open"],
  ["in review", "open"],
  ["active", "open"],
  ["running", "open"],
  ["working", "open"],
  ["started", "open"],
  ["waiting", "waiting"],
  ["on hold", "waiting"],
  ["paused", "waiting"],
  ["queued", "waiting"],
  ["blocked", "blocked"],
  ["stuck", "blocked"],
  ["failed", "blocked"],
  ["done", "done"],
  ["complete", "done"],
  ["completed", "done"],
  ["finished", "done"],
  ["closed", "done"],
  ["merged", "done"],
  ["shipped", "done"],
  ["landed", "done"],
  ["resolved", "done"],
  ["cancelled", "done"],
  ["canceled", "done"],
  // The journal's own word for an end, and the record pass's (26 Nov 2026: "stopped (closed ... by the Arc lead ...)").
  ["stopped", "done"],
  ["dropped", "done"],
  ["abandoned", "done"],
  ["superseded", "done"],
  ["replaced", "done"],
  ["withdrawn", "done"],
]);

/** A status phrase's first word ("merged" of "merged, day 2"). */
function firstWord(status: string): string {
  return /^[a-z]+/.exec(status)?.[0] ?? "";
}

export function taskSectionOf(status: string | null): TaskSection {
  if (!status) {
    return "open";
  }
  return FILED_SECTION.get(status) ?? FILED_SECTION.get(firstWord(status)) ?? "open";
}
