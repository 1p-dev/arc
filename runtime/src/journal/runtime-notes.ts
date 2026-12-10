/**
 * The notes of the runtime's own task rows (`lifecycle-events.ts`), owned
 * here so the schema's upgrade can find the rows the runtime wrote before
 * they were marked as its own (`player-one-db/journal-schema.ts`, version 5).
 * Matching them is recognising the journal's own writes, never reading what
 * an agent or a person said.
 */
export const JOURNAL_RUNTIME_NOTES = {
  started: "Started a task.",
  failed: "Stuck: the run failed.",
  waitingForReset: "Waiting for an account cooldown to reset.",
  handedOff: "Handed off: paused for another task.",
  stopped: "Stopped.",
  timedOut: "Stuck: the run timed out.",
  finished: "Finished the task.",
} as const;

/**
 * Each note with the status it is written with, as `taskEventOf` pairs them:
 * a row the runtime wrote has both. `Stopped.` was written `waiting` before
 * the journal had a status for a stopped task.
 */
export const JOURNAL_RUNTIME_ROWS: ReadonlyArray<readonly [note: string, status: string]> = [
  [JOURNAL_RUNTIME_NOTES.started, "active"],
  [JOURNAL_RUNTIME_NOTES.failed, "failed"],
  [JOURNAL_RUNTIME_NOTES.waitingForReset, "waiting"],
  [JOURNAL_RUNTIME_NOTES.handedOff, "waiting"],
  [JOURNAL_RUNTIME_NOTES.stopped, "stopped"],
  [JOURNAL_RUNTIME_NOTES.stopped, "waiting"],
  [JOURNAL_RUNTIME_NOTES.timedOut, "blocked"],
  [JOURNAL_RUNTIME_NOTES.finished, "completed"],
];
