/**
 * What Arc's steer adds for a harness whose steer stops a running tool call (`steerCutsToolCalls` on its definition).
 *
 * Claude Code takes a steered message at once: a tool call still running is stopped, and answered with words that read
 * as the user refusing it and telling the model to stop and wait. Arc's own delivery must never read as an operator
 * stop (A-1125-27: Ops' worker halted for 70 minutes on it), so when a call was running the steered message says
 * first, in Arc's voice, what happened. Pure.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";

/** The steered text as the harness reads it: with the note in front when its steer cut a running call. */
export function steerTextWithCutNote(params: {
  definition: Pick<HarnessDefinition, "displayName" | "acp">;
  text: string;
  /** The titles of the running turn's tool calls that had not finished when the message was steered. */
  toolCallsInFlight: readonly string[];
}): string {
  const cuts = params.definition.acp.steerCutsToolCalls;
  const calls = params.toolCallsInFlight;
  if (!cuts || calls.length === 0) {
    return params.text;
  }
  const named = calls.map((title) => `"${title}"`).join(calls.length === 2 ? " and " : ", ");
  const which = calls.length === 1 ? `Your tool call ${named} was` : `Your tool calls ${named} were`;
  return (
    `[Arc, not the operator] ${which} still running when this message arrived. If it came back with ` +
    `"${cuts.stoppedWith}", that was ${params.definition.displayName} stopping it to deliver this message. ` +
    `It was NOT the operator, nobody refused it, and nobody asked you to stop or wait. ` +
    `Run it again if you still need it, and carry on.\n\n` +
    params.text
  );
}
