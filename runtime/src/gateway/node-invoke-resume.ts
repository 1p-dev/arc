/**
 * What becomes of a waiting call when the computer's connection goes.
 *
 * Most calls end with the connection their request went out on. A `shell.run` that waits for its command is different:
 * the command goes on there through a reconnect, and Sidekick answers it on the connection it has by then. But the
 * request, or the answer, may also have been lost with the old connection, and nothing says which.
 *
 * So the computer is asked. A Sidekick runs one command at a time in a shell and refuses a second one at once, naming
 * the run that has it (`SIDEKICK_SHELL_BUSY`): a command that does nothing, sent to the same shell, is refused with the
 * run's id while the run is going, and otherwise just runs. A Sidekick from before that refusal holds the question
 * until its shell is free, so it does not answer in time, and the call waits on to its own limit.
 */

import { NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import type { NodeInvokeResult } from "./node-registry.js";

/** How long a computer has to come back before a command left waiting on it is given up. */
export const NODE_RUN_RETURN_WAIT_MS = 60_000;
/** From the new connection to the question: its handshake finishes, and an answer already on its way arrives. */
export const NODE_RUN_ASK_DELAY_MS = 2_000;
const ASK_TIMEOUT_MS = 10_000;
/** Changes to the folder the shell is in: nothing, in every shell a Sidekick starts. */
const NOTHING_COMMAND = "cd .";

/** The run a waiting `shell.run` is for, and the shell it has on the computer. */
export type WaitingShellRun = { runId: string; shellSessionKey: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The run this call waits for, or undefined when the call ends with its connection. */
export function waitingShellRunOf(command: string, params: unknown): WaitingShellRun | undefined {
  const fields = command === NODE_SHELL_RUN_COMMAND ? record(params) : undefined;
  const { runId, shellSessionKey, mode } = fields ?? {};
  // A started run is answered at once and streams from then on; its short wait for that answer has its own limit.
  return mode === "run" && typeof runId === "string" && runId && typeof shellSessionKey === "string" && shellSessionKey
    ? { runId, shellSessionKey }
    : undefined;
}

function payloadOf(result: NodeInvokeResult): Record<string, unknown> | undefined {
  if (result.payload !== undefined || typeof result.payloadJSON !== "string") {
    return record(result.payload);
  }
  try {
    return record(JSON.parse(result.payloadJSON));
  } catch {
    return undefined;
  }
}

/** Ask the computer whether the run is still going. `unknown` when it did not say. */
export async function askWhetherRunIsGoing(
  run: WaitingShellRun,
  invoke: (command: string, params: Record<string, unknown>, timeoutMs: number) => Promise<NodeInvokeResult>,
): Promise<"running" | "gone" | "unknown"> {
  let answer: NodeInvokeResult;
  try {
    answer = await invoke(
      NODE_SHELL_RUN_COMMAND,
      {
        runId: `${run.runId}:check`,
        command: NOTHING_COMMAND,
        shellSessionKey: run.shellSessionKey,
        mode: "run",
        timeoutMs: ASK_TIMEOUT_MS,
      },
      ASK_TIMEOUT_MS,
    );
  } catch {
    return "unknown";
  }
  const payload = payloadOf(answer);
  if (!payload) {
    // No document from the computer: the gateway's own time-out, or a connection that is gone again.
    return "unknown";
  }
  const error = record(payload.error);
  return error?.code === "SIDEKICK_SHELL_BUSY" && record(error.details)?.runId === run.runId ? "running" : "gone";
}

/** Said when the computer is back and the run is not going there. Kept clear of words that read as "try again". */
export const RUN_GONE_MESSAGE =
  "The computer changed to a new connection while this command was waited for, and the command is not running there " +
  "now. Either it never arrived, or it ended and its result was lost. Check what it did before sending it again.";

/** Said when the computer did not come back in time. The code tells the exec path that the shell may still be busy. */
export const RUN_LEFT_CODE = "NODE_RUN_LEFT";
export const RUN_LEFT_MESSAGE =
  "The computer went offline while this command was waited for and has not come back, so its result is not known. " +
  "The command may still be running there. Check what it did before sending it again.";
