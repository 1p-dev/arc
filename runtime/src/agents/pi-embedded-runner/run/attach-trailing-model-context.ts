import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { getAgentRunContext } from "../../../infra/agent-events.js";
import { AUDIO_SAY_TOOL_NAME, isAudioSaySpokenResult } from "../../../voice/audio-say-tool.js";
import { withoutSpeakBackStandingContext } from "../../../voice/conversation-modes.js";
import {
  buildAgentTurnContextEntry,
  newestAgentTurnContextBody,
  withNewAgentTurnContextMarkedEphemeral,
} from "../trailing-model-context.js";
import { appendBeforeCall } from "./append-before-call.js";

type TrailingContextAgent = Pick<Agent, "subscribe" | "streamFunction"> & {
  readonly state: { messages: AgentMessage[] };
};

/**
 * Deliver the hook's trailing model context to the model calls of one attempt,
 * append-only (#888).
 *
 * The context is built once per attempt. It reaches the model as a typed
 * `agent-turn-context` entry that pi's own loop carries: whenever the loop
 * polls its steering queue right before a model call (at the start, and after
 * each batch of tool results), a new copy is appended to what the poll returns
 * if its text differs from the newest copy the model can already see. The loop
 * then keeps it in place for every later call of the run, and the session
 * persists it in order, so the next run replays exactly the prefix this one
 * sent. That is what keeps the thinking blocks of Claude Opus 5.5, Fable 5.1
 * and Sonnet 5.5 valid (they are bound to the prefix before them) and keeps
 * the prompt cache reading through the previous run. The newest copy is
 * searched in the loop's own messages, so after a compaction, which leaves
 * copies out of the summary, the next call writes the context afresh.
 *
 * Speak back's "call audio_say first" block is true only until something
 * happens mid-run. Read again after the `audio_say` result it had just
 * produced, it told the model to speak again, and one reply came back with
 * dozens of identical clips (#748). So once `audio_say` has spoken in this run,
 * the next copy goes without that block. The copy already sent stays as it
 * was: it precedes the call that obeyed it. The next run carries the block
 * again.
 *
 * "This run" is the run, not the attempt: a fallback to another model starts a
 * new attempt of the same run, and must not be told to speak a reply that has
 * already been spoken. The flag sits on the run's own context
 * (`AgentRunContext.speakBackSpoken`, mutated only if the run registered one)
 * with this attempt's own flag beneath it for a run that did not.
 *
 * Returns the function that restores the queues and stops listening.
 */
export function attachTrailingModelContext(
  agent: TrailingContextAgent,
  params: { runId: string; trailingModelContext: string },
): () => void {
  const trailing = params.trailingModelContext.trim();
  const afterSpeaking = withoutSpeakBackStandingContext(trailing).trim();
  if (!trailing) {
    return () => {};
  }
  let spokeThisAttempt = false;
  const removeAppend = appendBeforeCall(agent, (inView) => {
    const spoke = spokeThisAttempt || getAgentRunContext(params.runId)?.speakBackSpoken === true;
    const text = spoke ? afterSpeaking : trailing;
    if (!text || newestAgentTurnContextBody([...inView]) === text) {
      return [];
    }
    return [buildAgentTurnContextEntry(text)];
  });
  if (!removeAppend) {
    // Without the queue seam nothing could keep a copy in place, and a copy
    // that is not kept in place is the #888 defect. Fail loudly instead.
    throw new Error("Pi agent steering queue seam is unavailable for the trailing model context");
  }
  const unsubscribe = agent.subscribe((event) => {
    if (
      afterSpeaking !== trailing &&
      event.type === "tool_execution_end" &&
      event.toolName === AUDIO_SAY_TOOL_NAME &&
      isAudioSaySpokenResult(event.result)
    ) {
      spokeThisAttempt = true;
      const runContext = getAgentRunContext(params.runId);
      if (runContext) {
        runContext.speakBackSpoken = true;
      }
    }
  });

  // The copy a call introduces is registered as ephemeral for that call only,
  // so the final message cache marker stays where it sat before the copy
  // existed (`trailing-model-context.ts`, "The placement rule").
  const innerStreamFn = agent.streamFunction;
  agent.streamFunction = (model, context, options) =>
    innerStreamFn(model, withNewAgentTurnContextMarkedEphemeral(context), options);

  return () => {
    unsubscribe();
    removeAppend();
  };
}
