import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { isPinnedFilesMessage } from "../../system-message-context.js";
import { buildPinnedFilesEntry, type PreparedPinnedFiles } from "../pinned-files-context.js";

const log = createSubsystemLogger("agents/pinned-files");

// pi 0.8x: every loop steering poll and continue() drains through
// queue.drain(), the seam the trailing context and the reply-time context use.
type PendingMessageQueueLike = {
  drain: () => AgentMessage[];
};

type PinnedFilesAgent = Pick<Agent, "subscribe"> & {
  readonly state: { messages: AgentMessage[] };
};

// The queues are private on pi's Agent, so they are read through this view.
type PinnedFilesAgentRuntime = PinnedFilesAgent & {
  steeringQueue?: PendingMessageQueueLike;
  followUpQueue?: PendingMessageQueueLike;
};

/**
 * Deliver a session's pinned files to the model calls of one attempt,
 * append-only, as a `pinned-files` entry (`pinned-files-context.ts`).
 *
 * Whenever pi's loop polls its steering queue right before a model call (at
 * the start, and after each batch of tool results), a copy is appended to what
 * the poll returns if the model can see no copy at all. pi carries it in place
 * for every later call and the session persists it in order, so it is cached
 * history from then on. What that gives, on every path:
 *
 *  - **The session's start.** No copy exists, so the first call gets one,
 *    after the first message and before the model answers it.
 *  - **After a compaction.** Only a copy written after the latest compaction
 *    summary counts as in view. Copies are left out of the summary
 *    (`compaction-safeguard.ts`), and one the compaction kept in its retained
 *    trail is older than the summary, so the next call writes a fresh copy,
 *    read again from the files: an edit made before the compaction is always
 *    picked up (arc lane B review, finding 3).
 *  - **A compaction cancelled, failed or skipped.** No new summary, so the
 *    copy already in view still counts: nothing is added, nothing is lost.
 *  - **A crash between a compaction and the next call.** The next attempt
 *    starts with no copy newer than the summary and writes one.
 *
 * Unlike the trailing context, a changed file does not write a new copy
 * between compactions: a directive changes by an edit and a message telling
 * the session, and the next delivery after a compaction reads the new text
 * (operator, arc design). So the test is "is a copy newer than the latest
 * compaction in view", never "does the newest copy match".
 *
 * Installed after the reply-time context and before the trailing context, so
 * a call that introduces both copies sends the trailing one last, where its
 * ephemeral cache rule expects it (`trailing-model-context.ts`).
 *
 * Returns the function that restores the queues and stops listening.
 */
export function attachPinnedFiles(
  agent: PinnedFilesAgent,
  params: { prepared: PreparedPinnedFiles; sessionKey?: string },
): () => void {
  const runtimeAgent = agent as PinnedFilesAgentRuntime;
  const steeringQueue = runtimeAgent.steeringQueue;
  const followUpQueue = runtimeAgent.followUpQueue;
  if (typeof steeringQueue?.drain !== "function" || typeof followUpQueue?.drain !== "function") {
    // Without the queue seam a session's direction would silently never
    // arrive. Fail loudly, as the trailing context does.
    throw new Error("Pi agent steering queue seam is unavailable for the pinned files");
  }

  // True when the next steering poll comes right before a model call.
  let pollPrecedesCall = false;
  const unsubscribe = agent.subscribe((event) => {
    if (event.type === "agent_start") {
      pollPrecedesCall = true;
    } else if (event.type === "turn_end") {
      pollPrecedesCall = event.toolResults.length > 0;
    }
  });

  const withCopy = (drained: AgentMessage[], callFollows: boolean): AgentMessage[] => {
    if (!callFollows || hasCurrentCopy([...agent.state.messages, ...drained])) {
      return drained;
    }
    const { prepared } = params;
    log.info("pinned files delivered", {
      evt: "pinned-files-delivered",
      session: params.sessionKey,
      files: prepared.files,
      unreadable: prepared.unreadable,
      bytes: prepared.bytes,
    });
    if (prepared.unreadable > 0) {
      log.warn("pinned files delivered with files that could not be read", {
        evt: "pinned-files-unreadable",
        session: params.sessionKey,
        files: prepared.files,
        unreadable: prepared.unreadable,
      });
    }
    return [...drained, buildPinnedFilesEntry(prepared.text)];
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

function timestampOf(message: unknown): number | undefined {
  const value = (message as { timestamp?: unknown } | null)?.timestamp;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Is a copy of the pinned files in view that was written after the latest
 * compaction? In the model's context a compaction's retained trail follows its
 * summary, so position cannot tell a kept copy from a fresh one; the time
 * each was written can. A copy with no time, beside a compaction, does not
 * count, so one is delivered again; that one has a time, so it is once. A
 * summary with no time is passed over: treating it as later than everything
 * would write a copy before every call.
 */
function hasCurrentCopy(messages: readonly AgentMessage[]): boolean {
  let compactedAt: number | undefined;
  for (const message of messages) {
    const at = (message as { role?: unknown }).role === "compactionSummary" ? timestampOf(message) : undefined;
    if (at !== undefined) {
      compactedAt = compactedAt === undefined ? at : Math.max(compactedAt, at);
    }
  }
  return messages.some((message) => {
    if (!isPinnedFilesMessage(message)) {
      return false;
    }
    if (compactedAt === undefined) {
      return true;
    }
    const writtenAt = timestampOf(message);
    return writtenAt !== undefined && writtenAt > compactedAt;
  });
}
