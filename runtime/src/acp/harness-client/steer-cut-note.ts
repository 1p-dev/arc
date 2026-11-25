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
  /** Tool calls of the running turn that had not finished when the message was steered. */
  toolCallsInFlight: number;
}): string {
  const cuts = params.definition.acp.steerCutsToolCalls;
  if (!cuts || params.toolCallsInFlight <= 0) {
    return params.text;
  }
  return (
    `[Arc] A tool call that was still running when this message arrived may have come back with ` +
    `"${cuts.stoppedWith}" That was ${params.definition.displayName} stopping the call to take this message, ` +
    `not a refusal: nobody declined it, and nobody asked you to stop. Run that call again if you still need it.\n\n` +
    params.text
  );
}
