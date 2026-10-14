/**
 * What exec tells the agent when Player One, not the command, ended a run and there
 * is nothing about the command to learn from it.
 *
 * Two readers need the exact sentences: exec, which writes them
 * (`formatExecFailureReason`), and the turn-failure classifier, which must
 * recognise them as a platform stop so the agent is not invited to save a
 * lesson about a command that never failed (`agents/memory/turn-failures.ts`).
 * They live here, in a module with no imports, so both read one copy.
 */

/** The disk safeguard stopped every agent-owned command to protect the remaining space. */
export const EXEC_DISK_SAFEGUARD_STOP_TEXT =
  "Command stopped by Player One's disk safeguard, which stops agent-owned work when disk space is critically low. " +
  "The command did not fail on its own; do not run it again until the safeguard has cleared.";

/**
 * A cancel: `process kill`, or the run that started the command being stopped.
 * A tool-call abort only reaches a command still in the foreground; a yielded
 * one survives it.
 */
export const EXEC_CANCELLED_STOP_TEXT =
  "Command cancelled before it finished: it was stopped with process kill, or the run that started it was stopped. " +
  "The command did not fail on its own.";

/**
 * The line exec appends when a command ran to its end and exited non-zero.
 * The turn-failure classifier reads it back: a command whose whole output is
 * this line answered with its exit code alone (`which` for a program that is
 * not installed, `test -f` for a file that is not there), which is a probe's
 * answer, not a fault to save a lesson about.
 */
export function execExitCodeLine(exitCode: number): string {
  return `(Command exited with code ${exitCode})`;
}
