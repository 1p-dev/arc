import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import { isEngramAgentId } from "../../../engram/runtime-policy.js";
import { appendSystemEntryToSessionManager } from "../../../gateway/system-entry.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { isPinnedFilesMessage } from "../../system-message-context.js";
import {
  buildPinnedFilesEntry,
  type PinnedCopyBlock,
  pinnedCopyMessageBlocks,
  type PreparedPinnedFiles,
  renderPinnedFilesText,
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
 * (operator, arc design). A changed LIST does: the `pins` tool adds and
 * removes files and notes, and the newest copy in view counts only when it
 * was made for the pins held now. So the test is "is the newest copy written
 * after the latest compaction one for these pins", never "does its text
 * match". The copy for a changed list gives in full only the pins no copy in
 * view has given with their text, names the rest as given earlier, and says
 * it replaces the earlier copies: an agent adding notes one by one is never
 * given the same text twice in one window.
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

  // The pins this attempt read, in order, as the copy it writes will name them.
  const keys = params.prepared.blocks.map((block) => block.key);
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
    const inView = copyInView([...agent.state.messages, ...drained], keys);
    if (inView.state === "current") {
      return drained;
    }
    const text = renderAndLogPinnedFilesDelivery({
      prepared: params.prepared,
      inView: { state: inView.state, given: inView.given, older: inView.older },
      sessionKey: params.sessionKey,
    });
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

function renderAndLogPinnedFilesDelivery(params: {
  prepared: PreparedPinnedFiles;
  inView: { state: "other-list" | "none"; given: ReadonlySet<string>; older: boolean };
  sessionKey?: string;
}): string {
  const { prepared, inView } = params;
  const listChanged = inView.state === "other-list";
  const text = renderPinnedFilesText(prepared, {
    ...(listChanged ? { given: inView.given } : {}),
    // A changed list, or a copy kept from before the latest compaction that
    // may name a pin removed since (review of pins, should-fix 4).
    replaces: listChanged || inView.older,
  });
  const given = listChanged ? prepared.blocks.filter((block) => inView.given.has(block.key)).length : 0;
  log.info("pinned files delivered", {
    evt: "pinned-files-delivered",
    session: params.sessionKey,
    files: prepared.blocks.length,
    unreadable: prepared.unreadable,
    bytes: prepared.blocks.reduce(
      (sum, block) => sum + (block.hasText && !inView.given.has(block.key) ? block.bytes : 0),
      0,
    ),
    listChanged,
    given,
  });
  if (prepared.unreadable > 0) {
    log.warn("pinned files delivered with files that could not be read", {
      evt: "pinned-files-unreadable",
      session: params.sessionKey,
      files: prepared.blocks.length,
      unreadable: prepared.unreadable,
    });
  }
  return text;
}

type TranscriptEntryWriterParams = Parameters<typeof appendSystemEntryToSessionManager>[0];

/**
 * After a compaction, persist the fresh `pinned-files` copy into the live
 * session straight after the completed-compaction notice and ahead of any
 * waiting message (operator ruling 2026-12-01).
 *
 * Runs at attempt start, ahead of `persistAttemptTranscriptSystemEntries` and
 * ahead of the turn's input. Only acts when a compaction summary is in view and
 * no copy written after it exists yet (`state === "none"`): session start,
 * mid-session pin list edits, and pi-native mid-attempt compaction stay on
 * `attachPinnedFiles`'s steering-queue seam, and once this copy is in
 * `agent.state.messages`, `attachPinnedFiles` sees `state === "current"` and
 * writes nothing duplicate.
 */
export function persistPostCompactionPinnedFiles(params: {
  agentId: string | undefined;
  prepared: PreparedPinnedFiles | undefined;
  sessionKey?: string;
  sessionManager: TranscriptEntryWriterParams["sessionManager"];
  agent: NonNullable<TranscriptEntryWriterParams["agent"]>;
  warn: (message: string) => void;
}): boolean {
  if (isEngramAgentId(params.agentId) || !params.prepared) {
    return false;
  }
  const keys = params.prepared.blocks.map((block) => block.key);
  const inView = copyInView(params.agent.state.messages, keys);
  if (!inView.hasCompaction || inView.state !== "none") {
    return false;
  }
  const text = renderAndLogPinnedFilesDelivery({
    prepared: params.prepared,
    inView: { state: "none", given: inView.given, older: inView.older },
    sessionKey: params.sessionKey,
  });
  // Stamp strictly after `compactedAt` so `copyInView` always recognises this
  // copy as post-compaction even within the same millisecond.
  const now = inView.compactedAt !== undefined ? Math.max(Date.now(), inView.compactedAt + 1) : Date.now();
  const result = appendSystemEntryToSessionManager({
    sessionManager: params.sessionManager,
    agent: params.agent,
    type: "pinned-files",
    text,
    now,
  });
  if (!result.ok || result.error) {
    params.warn(`post-compaction pinned-files entry not written cleanly: ${result.error ?? "unknown error"}`);
  }
  return result.ok;
}

function timestampOf(message: unknown): number | undefined {
  const value = (message as { timestamp?: unknown } | null)?.timestamp;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

/**
 * What the model can see of the pinned files and notes: `current` when the
 * newest copy written after the latest compaction was made for `keys` and
 * every pin it calls given earlier still has its text in view, `other-list`
 * when it was made for other pins, `none` when there is no such copy; which
 * pins those copies gave with their text; and whether an older copy is still
 * among the messages.
 *
 * In the model's context a compaction's retained trail follows its summary, so
 * position cannot tell a kept copy from a fresh one; the time each was written
 * can. A copy with no time, beside a compaction, does not count, so one is
 * delivered again; that one has a time, so it is once. A summary with no time
 * is passed over: treating it as later than everything would write a copy
 * before every call.
 *
 * The NEWEST copy decides, not any copy: after the pins change from A to B and
 * back to A, the old A copy is still in view, but the session was last given B.
 * And a copy that names a pin as given earlier is current only while the text
 * it points to is in view: a history limit can cut the copy that gave it
 * (review of pins, should-fix 5).
 */
function copyInView(
  messages: readonly AgentMessage[],
  keys: readonly string[],
): {
  state: "current" | "other-list" | "none";
  given: Set<string>;
  older: boolean;
  hasCompaction: boolean;
  compactedAt?: number;
} {
  let hasCompaction = false;
  let compactedAt: number | undefined;
  for (const message of messages) {
    if ((message as { role?: unknown }).role === "compactionSummary") {
      hasCompaction = true;
      const at = timestampOf(message);
      if (at !== undefined) {
        compactedAt = compactedAt === undefined ? at : Math.max(compactedAt, at);
      }
    }
  }
  let newest: PinnedCopyBlock[] | undefined;
  let older = false;
  const given = new Set<string>();
  for (const message of messages) {
    if (!isPinnedFilesMessage(message)) {
      continue;
    }
    const writtenAt = timestampOf(message);
    if (compactedAt !== undefined && (writtenAt === undefined || writtenAt <= compactedAt)) {
      older = true;
      continue;
    }
    newest = pinnedCopyMessageBlocks(message);
    for (const block of newest) {
      if (block.gave === "text") {
        given.add(block.key);
      }
    }
  }
  if (!newest) {
    return { state: "none", given, older, hasCompaction, ...(compactedAt !== undefined ? { compactedAt } : {}) };
  }
  const current =
    sameKeys(
      newest.map((block) => block.key),
      keys,
    ) && newest.every((block) => block.gave !== "earlier" || given.has(block.key));
  return {
    state: current ? "current" : "other-list",
    given,
    older,
    hasCompaction,
    ...(compactedAt !== undefined ? { compactedAt } : {}),
  };
}
