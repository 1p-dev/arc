import type { Agent } from "@earendil-works/pi-agent-core";
import { getAgentRunContext } from "../../../infra/agent-events.js";
import { AUDIO_SAY_TOOL_NAME, isAudioSaySpokenResult } from "../../../voice/audio-say-tool.js";
import { withoutSpeakBackStandingContext } from "../../../voice/conversation-modes.js";
import { withTrailingModelContext } from "../trailing-model-context.js";

type TrailingContextAgent = Pick<Agent, "subscribe" | "streamFunction">;

/**
 * Attach the hook's trailing model context to every model call of one attempt.
 *
 * The context is built once per attempt and rides every call after the cache
 * breakpoint (`trailing-model-context.ts`). One block of it is true only until
 * something happens mid-run: Speak back's "call audio_say first" line. Read
 * again after the `audio_say` result it had just produced, it told the model to
 * speak again, and one reply came back with dozens of identical clips (#748).
 * So once `audio_say` has spoken in this run, the calls after it go without
 * that block for the rest of the run, and the next run carries it again.
 *
 * "This run" is the run, not the attempt: a fallback to another model starts a
 * new attempt of the same run, and must not be told to speak a reply that has
 * already been spoken. The flag sits on the run's own context
 * (`AgentRunContext.speakBackSpoken`, mutated only if the run registered one)
 * with this attempt's own flag beneath it for a run that did not.
 */
export function attachTrailingModelContext(
  agent: TrailingContextAgent,
  params: { runId: string; trailingModelContext: string },
): void {
  const trailing = params.trailingModelContext;
  const afterSpeaking = withoutSpeakBackStandingContext(trailing);
  let spokeThisAttempt = false;
  if (afterSpeaking !== trailing) {
    agent.subscribe((event) => {
      if (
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
  }
  const innerStreamFn = agent.streamFunction;
  agent.streamFunction = (model, context, options) => {
    const spoke = spokeThisAttempt || getAgentRunContext(params.runId)?.speakBackSpoken === true;
    return innerStreamFn(model, withTrailingModelContext(context, spoke ? afterSpeaking : trailing), options);
  };
}
