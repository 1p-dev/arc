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
  handedOff: "Handed off: paused for another task.",
  stopped: "Stopped.",
  timedOut: "Stuck: the run timed out.",
  finished: "Finished the task.",
} as const;
