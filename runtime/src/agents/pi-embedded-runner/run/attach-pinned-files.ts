import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { MAX_PINNED_TOTAL_BYTES } from "../../../sessions/pinned-files.js";
import { isPinnedFilesMessage } from "../../system-message-context.js";
import {
  buildPinnedFilesEntry,
  PINNED_FILES_REPLACED_NOTE,
  pinnedFilesCopyFileBytes,
  pinnedFilesCopyPaths,
  pinnedFilesTextPaths,
  type PreparedPinnedFiles,
  renderNamedPinnedFilesText,
} from "../pinned-files-context.js";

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
 * (operator, arc design). A changed LIST does: `teammate` action=pin replaces
 * the files pinned to a session, and the newest copy in view counts only when
 * it was made for the list pinned now (arc lane D). So the test is "is the
 * newest copy written after the latest compaction one for this list", never
 * "does its text match".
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

  // The list this attempt read, in order, as the copy it writes will name it.
  const pins = pinnedFilesTextPaths(params.prepared.text);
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
    if (!callFollows) {
      return drained;
    }
    const inView = copyInView([...agent.state.messages, ...drained], pins);
    if (inView.state === "current") {
      return drained;
    }
    const { prepared } = params;
    const listChanged = inView.state === "other-list";
    // A changed list's copy says it replaces the earlier ones, which stay in
    // view; and when its text would take the pinned text in view past the cap,
    // it names the files instead (review of lane D, finding 4).
    const overCap = listChanged && inView.fileBytes + prepared.bytes > MAX_PINNED_TOTAL_BYTES;
    const text = !listChanged
      ? prepared.text
      : overCap
        ? renderNamedPinnedFilesText(pins, prepared.header)
        : `${prepared.text}\n\n${PINNED_FILES_REPLACED_NOTE}`;
    log.info("pinned files delivered", {
      evt: "pinned-files-delivered",
      session: params.sessionKey,
      files: prepared.files,
      unreadable: prepared.unreadable,
      bytes: overCap ? 0 : prepared.bytes,
      listChanged,
      named: overCap,
    });
    if (prepared.unreadable > 0) {
      log.warn("pinned files delivered with files that could not be read", {
        evt: "pinned-files-unreadable",
        session: params.sessionKey,
        files: prepared.files,
        unreadable: prepared.unreadable,
      });
    }
    return [...drained, buildPinnedFilesEntry(text)];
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

function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index]);
}

/**
 * What the model can see of the pinned files: `current` when the newest copy
 * written after the latest compaction was made for `pins`, `other-list` when
 * it was made for another list, `none` when there is no such copy; and how
 * many bytes of file text those copies carry together.
 *
 * In the model's context a compaction's retained trail follows its summary, so
 * position cannot tell a kept copy from a fresh one; the time each was written
 * can. A copy with no time, beside a compaction, does not count, so one is
 * delivered again; that one has a time, so it is once. A summary with no time
 * is passed over: treating it as later than everything would write a copy
 * before every call.
 *
 * The NEWEST copy decides, not any copy: after a list changes from A to B and
 * back to A, the old A copy is still in view, but the session was last given B.
 */
function copyInView(
  messages: readonly AgentMessage[],
  pins: readonly string[],
): { state: "current" | "other-list" | "none"; fileBytes: number } {
  let compactedAt: number | undefined;
  for (const message of messages) {
    const at = (message as { role?: unknown }).role === "compactionSummary" ? timestampOf(message) : undefined;
    if (at !== undefined) {
      compactedAt = compactedAt === undefined ? at : Math.max(compactedAt, at);
    }
  }
  let newest: AgentMessage | undefined;
  let fileBytes = 0;
  for (const message of messages) {
    if (!isPinnedFilesMessage(message)) {
      continue;
    }
    const writtenAt = timestampOf(message);
    if (compactedAt === undefined || (writtenAt !== undefined && writtenAt > compactedAt)) {
      newest = message;
      fileBytes += pinnedFilesCopyFileBytes(message);
    }
  }
  if (!newest) {
    return { state: "none", fileBytes };
  }
  return { state: samePaths(pinnedFilesCopyPaths(newest), pins) ? "current" : "other-list", fileBytes };
}
