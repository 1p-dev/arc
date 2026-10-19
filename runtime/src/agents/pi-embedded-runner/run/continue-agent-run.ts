import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";

/**
 * Run pi's `agent.continue()` for a turn that does not start through
 * `AgentSession.prompt`, and take any message still queued when it ends.
 *
 * A model-fallback continuation (`continueFailedTurn`) and a typed system-entry
 * turn (`input-system-entry.ts`) start this way, and their run handle takes a
 * mid-turn steer whenever pi's agent loop is running (`queue-handle.ts`). pi
 * drains its steering queue only at a tool-call seam: a model call that ends in
 * an error or an abort returns from the loop without reading it again, and a
 * steer pushed while pi's `agent_end` listeners run lands after the last read.
 * `AgentSession.prompt` covers both by running the agent again while
 * `agent.hasQueuedMessages()` (the tail of pi's `_handlePostAgentRun`), and this
 * does the same, so a steer accepted into one of these runs reaches the model
 * instead of being left in the queue of a session about to be disposed. That
 * matters most for an untracked runtime steer (subagent announce, disk
 * safeguard), which has no lost-steer fallback of its own.
 *
 * An aborted run is not run again: the attempt has already stopped waiting for
 * it, and a tracked steer left queued is settled lost with reason "aborted", so
 * its owner keeps it (webchat's Stop holds it in the paused queue) or requeues
 * it (an external channel). The attempt's own abort signal (Stop, a run
 * timeout, a yield) decides, because a provider's stream can report an abort as
 * an error: the OpenAI WebSocket stream (`openai-ws-stream.ts`) rejects with
 * `Error("aborted")` and its error path ends the message with
 * `stopReason: "error"`, which pi takes as given. On that stopReason alone the
 * loop ran pi again after Stop. No call reached the provider, because the
 * attempt's guard (`run-abort-stream-guard.ts`) answers every call after the
 * signal as aborted, but pi drained the queued steer into that empty aborted
 * turn: the steer was swallowed, settled as delivered, with an empty aborted
 * reply after it in the transcript, and neither kept nor requeued. The aborted
 * stopReason stays as a second guard for a session aborted without the signal.
 * On Stop or a run timeout the attempt also empties pi's queues as it stops the
 * run (`stopEmbeddedRun` in `queue-handle.ts`), which covers ordinary prompt
 * runs, where pi's own loop runs again; a yield aborts the signal alone, so
 * this check is what keeps a yielded continue run from running again.
 */
export async function continueAgentRun(
  session: Pick<AgentSession, "agent">,
  runAbortSignal?: AbortSignal,
): Promise<void> {
  await session.agent.continue();
  while (session.agent.hasQueuedMessages() && !runAbortSignal?.aborted && !endedAborted(session)) {
    await session.agent.continue();
  }
}

function endedAborted(session: Pick<AgentSession, "agent">): boolean {
  const last = session.agent.state.messages.at(-1);
  return last?.role === "assistant" && last.stopReason === "aborted";
}
