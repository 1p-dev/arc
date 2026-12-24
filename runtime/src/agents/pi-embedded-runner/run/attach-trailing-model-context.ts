import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { getAgentRunContext } from "../../../infra/agent-events.js";
import type { AgentTurnContextPart } from "../../../sessions/system-entry.js";
import { AUDIO_SAY_TOOL_NAME, isAudioSaySpokenResult } from "../../../voice/audio-say-tool.js";
import { withoutSpeakBackStandingContext } from "../../../voice/conversation-modes.js";
import { mayGoOutInSystemRole } from "../../system-message-context.js";
import {
  buildAgentTurnContextEntry,
  newestAgentTurnContextBody,
  withNewAgentTurnContextMarkedEphemeral,
} from "../trailing-model-context.js";

// pi 0.8x: every loop steering poll and continue() drains through
// queue.drain() (see `reply-time-context.ts`, which uses the same seam).
type PendingMessageQueueLike = {
  drain: () => AgentMessage[];
};

type TrailingContextAgent = Pick<Agent, "subscribe" | "streamFunction"> & {
  readonly state: { messages: AgentMessage[] };
};

// The queues are private on pi's Agent, so they are read through this view.
type TrailingContextAgentRuntime = TrailingContextAgent & {
  steeringQueue?: PendingMessageQueueLike;
  followUpQueue?: PendingMessageQueueLike;
};

/** What a part's next copy says once nothing is left of it, so that the model does not go on by the older one. */
const NOTHING_LEFT: Record<AgentTurnContextPart, string> = {
  quoted: "[Nothing is open, shared or waiting for an answer in this chat now.]",
  rules: "[None of the runtime's notes at the end of earlier turns applies now.]",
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
 * The context comes in two parts, each a copy of its own: what quotes somebody,
 * and after it the runtime's rules (`trailing-model-context.ts`). A part whose
 * text is gone gets one copy that says so. The quoted copy never comes right
 * after an entry of the runtime's own (a teammate message's guidance, a stop):
 * such an entry may go out in the system role only where another one, the
 * assistant's reply or the end follows it, so the quoted copy goes in front.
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
  params: { runId: string; trailingModelContext: string; trailingQuotedContext?: string },
): () => void {
  const trailing = params.trailingModelContext.trim();
  const quoted = params.trailingQuotedContext?.trim() ?? "";
  const afterSpeaking = withoutSpeakBackStandingContext(trailing).trim();
  const runtimeAgent = agent as TrailingContextAgentRuntime;
  const steeringQueue = runtimeAgent.steeringQueue;
  const followUpQueue = runtimeAgent.followUpQueue;
  if (!trailing && !quoted && newestAgentTurnContextBody(agent.state.messages) === undefined) {
    return () => {};
  }
  if (typeof steeringQueue?.drain !== "function" || typeof followUpQueue?.drain !== "function") {
    // Without the queue seam nothing could keep a copy in place, and a copy
    // that is not kept in place is the #888 defect. Fail loudly instead.
    throw new Error("Pi agent steering queue seam is unavailable for the trailing model context");
  }

  let spokeThisAttempt = false;
  // True when the next steering poll comes right before a model call: at the
  // start of a loop, and after a turn whose tool results the model reads next.
  let pollPrecedesCall = false;
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "agent_start") {
      pollPrecedesCall = true;
    } else if (event.type === "turn_end") {
      pollPrecedesCall = event.toolResults.length > 0;
    } else if (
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

  const withCopy = (drained: AgentMessage[], callFollows: boolean): AgentMessage[] => {
    if (!callFollows) {
      return drained;
    }
    const spoke = spokeThisAttempt || getAgentRunContext(params.runId)?.speakBackSpoken === true;
    const visible = [...agent.state.messages, ...drained];
    const newCopy = (part: AgentTurnContextPart, text: string): AgentMessage[] => {
      const newest = newestAgentTurnContextBody(visible, part);
      const next = text || (newest === undefined ? "" : NOTHING_LEFT[part]);
      return next && next !== newest ? [buildAgentTurnContextEntry(next, part)] : [];
    };
    const own = drained.findLastIndex((message) => !mayGoOutInSystemRole(message)) + 1;
    return [
      ...drained.slice(0, own),
      ...newCopy("quoted", quoted),
      ...drained.slice(own),
      ...newCopy("rules", spoke ? afterSpeaking : trailing),
    ];
  };

  const originalSteeringDrain = steeringQueue.drain;
  const originalFollowUpDrain = followUpQueue.drain;
  const wrappedSteeringDrain = () => {
    const drained = originalSteeringDrain.call(steeringQueue);
    const callFollows = pollPrecedesCall || drained.length > 0;
    pollPrecedesCall = false;
    return withCopy(drained, callFollows);
  };
  const wrappedFollowUpDrain = () => {
    const drained = originalFollowUpDrain.call(followUpQueue);
    return withCopy(drained, drained.length > 0);
  };
  steeringQueue.drain = wrappedSteeringDrain;
  followUpQueue.drain = wrappedFollowUpDrain;

  // The copy a call introduces is registered as ephemeral for that call only,
  // so the final message cache marker stays where it sat before the copy
  // existed (`trailing-model-context.ts`, "The placement rule").
  const innerStreamFn = agent.streamFunction;
  agent.streamFunction = (model, context, options) =>
    innerStreamFn(model, withNewAgentTurnContextMarkedEphemeral(context), options);

  return () => {
    unsubscribe();
    if (steeringQueue.drain === wrappedSteeringDrain) {
      steeringQueue.drain = originalSteeringDrain;
    }
    if (followUpQueue.drain === wrappedFollowUpDrain) {
      followUpQueue.drain = originalFollowUpDrain;
    }
  };
}
