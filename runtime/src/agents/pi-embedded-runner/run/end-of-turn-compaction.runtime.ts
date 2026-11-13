import { queueEndOfTurnCompaction as queueEndOfTurnCompactionImpl } from "./end-of-turn-compaction.js";

// Loaded by run.ts only when a turn's last reply crosses the session's
// trigger: the compaction service imports the runner back.

export function queueEndOfTurnCompaction(
  ...args: Parameters<typeof queueEndOfTurnCompactionImpl>
): ReturnType<typeof queueEndOfTurnCompactionImpl> {
  return queueEndOfTurnCompactionImpl(...args);
}
