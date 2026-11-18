import type { AgentSession } from "@earendil-works/pi-coding-agent/core/agent-session";
import type { EmbeddedSteerWithdrawal } from "../runs.js";

/**
 * pi's steering queue, read where pi keeps it.
 *
 * pi 0.82.0 has no way to take one message back out of its queue: `Agent`
 * offers `steer`, `clearSteeringQueue` and `clearAllQueues`, and the queue is a
 * private `PendingMessageQueue` whose `messages` array `drain()` empties at a
 * tool-call seam (`getSteeringMessages` in `Agent.createLoopConfig`, polled by
 * the agent loop after each turn's tools, and `Agent.continue`). Taking one
 * message out of that array by identity is safe where clearing the queue and
 * rebuilding it was not (engram `mid-turn-steering.md`, "No selective
 * retraction after acceptance"): every other writer's message stays where it
 * was, and a message pushed through `agent.steer`, as both steer methods of
 * the queue handle push theirs, has no second record anywhere in pi.
 * `AgentSession._steeringMessages` holds only the text that `session.steer`
 * queues.
 *
 * Read as a shape, not a type, so a pi that moves the queue gives undefined
 * and the withdrawal is refused rather than guessed.
 * `queue-handle.withdraw.real-pi.test.ts` fails when that happens.
 */
function readSteeringQueue(agent: AgentSession["agent"]): { messages: unknown[] } | undefined {
  const queue = (agent as unknown as { steeringQueue?: { messages?: unknown } }).steeringQueue;
  return queue && Array.isArray(queue.messages) ? (queue as { messages: unknown[] }) : undefined;
}

/**
 * Take the steered messages `refs` back out of the session's queue, all of
 * them or none (`EmbeddedSteerWithdrawal`).
 *
 * The queue is the claim pi's own drain uses, and both run in one synchronous
 * step: JavaScript runs each to completion, so a withdrawal lands wholly
 * before a drain, when every message is still queued and comes out, or wholly
 * after it, when none is and the batch is read. A message is never both read
 * and withdrawn. Nothing is written for a queued steer until the drain (pi
 * persists the record at its `message_end`), so a withdrawn one leaves no
 * trace in the transcript either.
 *
 * Absent from a queue the run's Stop cleared (`stopEmbeddedRun`), a message
 * is not read: its sender gets it back when the attempt tears down.
 */
export function unsteerFromSession(
  session: Pick<AgentSession, "agent">,
  refs: readonly object[],
  runAbortSignal: AbortSignal,
): EmbeddedSteerWithdrawal {
  const queue = readSteeringQueue(session.agent);
  if (!queue || refs.length === 0) {
    return "unavailable";
  }
  const indexes = refs.map((ref) => queue.messages.indexOf(ref));
  if (indexes.every((index) => index >= 0)) {
    for (const index of indexes.toSorted((a, b) => b - a)) {
      queue.messages.splice(index, 1);
    }
    return "withdrawn";
  }
  if (!runAbortSignal.aborted) {
    return "read";
  }
  const inContext = session.agent.state.messages as readonly unknown[];
  return refs.some((ref) => inContext.includes(ref)) ? "read" : "stopping";
}
