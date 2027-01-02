/**
 * What the agent in a conversation has SENT the other side since a mark, as a
 * peer may see it.
 *
 * THE SOURCE IS THE AGENT'S EXPLICIT SENDS, NOT ITS PROSE (operator,
 * 2026-09-21: a shared chat is a team chat). Since 2026-07-24 the gateway never
 * treats assistant prose as transport, because an agent may stop, retry, or say
 * something unrelated after accepting work
 * (`docs/technical/subsystems/teams.md`). This reader did exactly that, and
 * every defect of the first live try-out came from it: a memory notice and a
 * tool error crossed, and the owner could not talk to their own agent in that
 * chat without the answer crossing. So a row crosses when it is an outgoing
 * team-chat row addressed to this conversation's other side
 * (`peer-send.ts` owns that test, and the `teammate` arm that writes the row),
 * and it goes through the projection's `local_message` arm, which was written
 * for a local agent's explicit teammate message. NOTHING ELSE ABOUT THE ROADS
 * CHANGED: the walk, the mark, the bound, the resynchronisation and the `sent`
 * set below are what they were. No audience test is needed: whoever's turn a
 * send was made in, it was meant for the other side, and prose never is.
 *
 * A CHAT MAY HOLD SEVERAL CONVERSATIONS (a team room, operator 2026-09-23),
 * and each send names the one it is for, so each reader passes its own
 * `contextKey` and carries that conversation's sends alone: an answer to one
 * party never rides another party's task or late pull (`peer-send.ts`).
 *
 * ONE EXCEPTION, BY A FACT AND NOT BY A ROUTE: a JAILED agent's chat on a
 * public link still crosses by its assistant rows, because that turn has no
 * send to make (`hosted-turn.ts` `a2aHostedCrossing` owns the fact and the
 * reason; a jailed agent's connection chat sends with `remote_send`). Everything below that speaks of "what the agent said" and of a chat
 * with one writer describes THAT source; the owner's door stays shut in such a
 * chat, so it still has one.
 *
 * THE ANSWER COMES BACK ON THE EXCHANGE THAT ASKED. A peer sends a message, the
 * agent that runs here answers, and that answer is streamed back on the same
 * A2A task (`docs/conversations.md`: replies, questions and task updates travel
 * through responses, streaming and task webhooks). This module is the half that
 * knows what the agent said; `transport/server-handler.ts` is the half that
 * puts it on the wire. They are separate because the transcript is Player One's own
 * record and must not be read from inside the SDK edge, and because a reader of
 * "what did this chat's agent say" is worth exactly as much to a reconnect as
 * to a live stream.
 *
 * THE TRANSCRIPT IS THE SOURCE, NOT A LIVE EVENT, and that is a decision rather
 * than a convenience. An agent's own reply does NOT publish
 * `emitSessionTranscriptUpdate` -- only injected rows and delivery mirrors do
 * -- and the gateway's live chat events are broadcast to connection ids, which
 * is a UI transport and not an in-process seam. The transcript is the one
 * durable record of what was said, it survives a restart mid-turn, and a
 * reconnect that reconciles from it gives the same answer as the stream that
 * was lost. Hanging this off a live event would have given two answers.
 *
 * BOUNDED, ALWAYS. `readTranscriptTailBranch` walks the active branch back from
 * the leaf inside a window it grows only as far as the walk needs, and refuses
 * rather than answering from a short chain. Nothing here opens a whole
 * transcript, which is the file that grows without limit on a long-running
 * conversation -- the one `docs/conversations.md` says the operator requires.
 *
 * THE PROJECTION DECIDES WHAT CROSSES, NOT THIS MODULE. Every row goes through
 * `projectForPeer`'s transcript arm, which is the runtime's own reader for
 * "what did the model actually say": a user row, a tool row, a system entry and
 * an assistant row that is nothing but a tool call all answer null, so an
 * allowlist rather than a filter of this module's own devising is what a peer
 * ever sees.
 *
 * WHAT THIS IS, EXACTLY: THE CHAT'S TAIL SINCE A MARK, NOT THIS TASK'S REPLY.
 * Worth stating because the two are the same thing only while the chat has one
 * writer. A transcript row carries no run identity -- `playerOneTurn` is stamped
 * on an external user's message and nothing is stamped on an assistant row --
 * so there is no fact here that could tie a row to the task that is waiting for
 * it. What keeps the two equal is the other half of the same fix: a hosted
 * conversation's chat takes a turn from its peer and from the platform's own
 * re-entry and from nothing else (`gateway/server-methods/agent.ts`,
 * `chat.send`'s `no_return_channel`). And what the door reads is the durable
 * queue's own permission rather than the provenance kind the caller declared,
 * because a kind on the wire is a claim and any write-scoped connection could
 * make it. If a second writer is ever admitted there, this module will send
 * its rows, and that is a decision to make at that door rather than a filter
 * to invent here.
 *
 * AND THE MARK IS LOAD-BEARING, SO A MARK THAT HAS FALLEN OFF THE BRANCH IS A
 * REFUSAL. The walk used to stop at `sinceEntryId` OR at the hop limit, which
 * meant a mark that was no longer an ancestor of the leaf -- a compaction, a
 * rewind, a branch switch -- silently became "the newest sixty rows", every
 * assistant row among them projected, including rows from BEFORE the mark. On
 * a hosted chat those are almost always replies the same peer already had, so
 * the realistic harm was duplication; it stops being true the moment anything
 * else writes there. Refusing is the answer that does not depend on that
 * staying true. Found by the independent review of section 02 chunk B (F9).
 *
 * THE REFUSAL IS FOR THE READ. THE WATCH RESYNCHRONISES; IT DOES NOT SETTLE.
 * Making `mark_not_on_branch` terminal in the watch traded a possible
 * duplicate for a certain lost answer: the peer was told its task FAILED while
 * the host's reply sat finished in the transcript. And the condition is not
 * only a compaction or a rewind -- the read walks at most
 * `REPLY_TAIL_ENTRY_LIMIT` entries, so a turn that writes more than sixty rows
 * between two 750 ms polls (an ordinary fast tool loop) puts the mark out of
 * the window with nothing wrong at all. The watch already owns the answer: it
 * keeps a `sent` set for exactly this, so it drops the mark, takes the tail,
 * and sends what it has not sent. What that can cost is a row this peer
 * received on an EARLIER exchange in the same conversation, never another
 * caller's, because the same door keeps a hosted chat to one writer. A
 * duplicate is recoverable and a lost answer is not. Raised by the independent
 * re-review of chunk B (R6).
 *
 * A MARK IS A ROW THE RUN WROTE, WHILE A RUN IS WRITING. The leaf this module
 * reads is the last line in file order, and a second writer -- a system entry
 * such as `a2a-transfer`, a delivery mirror -- appends at the file's end while
 * the run keeps its own leaf in memory and writes its next row under that. For
 * an instant the second writer's row is the last line; a mark taken then sat
 * OFF the branch a moment later, the next poll resynchronised, and the tail it
 * fell back to re-sent up to sixty rows' worth of older sends. So while a turn
 * is in flight the mark is the newest row the run itself wrote
 * (`isRunRow`), and between turns, when the file's end is the branch the next
 * run opens, it is the leaf as before. Found by `{whisper}`.
 *
 * AND A NEW TASK REACHES BACK TO WHAT WAS LAST CARRIED. A task's mark is the
 * leaf when its message was admitted, so a send the agent made after the last
 * one carried and before that admission -- its owner asked it to write, and the
 * other side's person wrote before their pull ran -- sat behind every mark and
 * was never walked. The conversation's row keeps how far its sends have been
 * carried (`store/contexts.ts`), and a watch's first read reaches back to it
 * when it lies further back than the task's own mark. It only ever reaches
 * further back: carried is handed to a stream, not received, so nothing is
 * skipped on its word.
 */

import { hasPendingSessionTurn } from "../../agents/pi-embedded-runner/runs.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../../canon/legacy-names.js";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeInputProvenance } from "../../sessions/input-provenance.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import { readTranscriptTailBranch } from "../../sessions/transcript-tail-branch.js";
import { projectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { readA2aContextCarriedMark, recordA2aContextCarriedMark } from "../store/contexts.js";
import { A2A_TWO_INSTANCE_TEST_ENV, isA2aTwoInstanceTestMode } from "../two-instance-test-mode.js";
import { a2aHostedCrossing } from "./hosted-turn.js";
import { readA2aPeerSendText } from "./peer-send.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * How far back a read walks.
 *
 * A turn that answers a peer writes a handful of rows, and the mark is taken
 * when the message is admitted, so the distance is small in every ordinary
 * case. The limit is what stops a chat that has run away in the meantime from
 * turning one read into an unbounded one; a caller that hits it keeps the newest
 * rows, which are the ones the peer is waiting for.
 */
const REPLY_TAIL_ENTRY_LIMIT = 60;

/**
 * The pi message inside a transcript entry.
 *
 * THE ENTRY IS AN ENVELOPE AND THE ROLE IS INSIDE IT.
 * `readTranscriptTailBranch` hands back the raw parsed LINE -- `{ id, parentId,
 * type, message }` -- and the projection's assistant arm reads `role` off
 * whatever it is given. Handed the envelope it answered undefined for every row,
 * so no reply could ever cross: on two real instances the hosting agent replied
 * three times out of three, the peer received nothing, and the task still
 * settled `completed`, because settling is decided by runtime state and not by
 * whether anything was sent. Nothing looked broken anywhere.
 *
 * An entry that is not a message -- a model change, a thinking-level record, a
 * typed system entry -- carries no `message`, and is passed through unchanged so
 * the projection refuses it for the reason it always did rather than for the
 * shape of this function.
 */
function transcriptMessage(entry: unknown): unknown {
  const message = (entry as { message?: unknown } | undefined)?.message;
  return message && typeof message === "object" ? message : entry;
}

/** One row of a local transcript, as a peer would receive it. */
export type A2aConversationReply = {
  /** The transcript entry id, so a caller can mark and never send one twice. */
  entryId: string;
  parts: A2aPublicPart[];
  turnOrigin?: MessageOrigin;
};

export type A2aReplyReadResult =
  /**
   * `rowsRead` counts the entries WALKED, including those the projection
   * refused. `runEntryId` is the newest walked row the chat's own run wrote
   * (`isRunRow`), which is the mark to take while a turn is in flight and the
   * one a carried mark may move to.
   */
  | { ok: true; replies: A2aConversationReply[]; leafEntryId?: string; runEntryId?: string; rowsRead: number }
  /**
   * The chat is gone, or its transcript could not be read within the bound.
   *
   * Two reasons rather than one because they send an operator to different
   * places: a missing session is a chat that was deleted, and an unreadable
   * transcript is a file this build could not walk.
   */
  | {
      ok: false;
      reason:
        | "session_missing"
        | "transcript_unreadable"
        /**
         * The caller's mark is not an ancestor of the leaf within the bound.
         * Answering anyway would mean projecting rows from before it.
         */
        | "mark_not_on_branch";
      detail: string;
    };

function entryId(entry: unknown): string | undefined {
  const id = (entry as { id?: unknown } | undefined)?.id;
  return typeof id === "string" && id ? id : undefined;
}

function parentId(entry: unknown): string | undefined {
  const parent = (entry as { parentId?: unknown } | undefined)?.parentId;
  return typeof parent === "string" && parent ? parent : undefined;
}

/**
 * The provider Player One stamps on an assistant row that is not model output: a
 * delivery mirror or a gateway-injected notice, both written from outside the
 * run (`agents/pi-embedded-subscribe.handlers.messages.ts` reads the same pair).
 */
const PLAYER_ONE_TRANSCRIPT_ONLY_PROVIDER = "player-one";

/**
 * Did the chat's own run write this row, so that it stays on the branch the run
 * goes on writing under?
 *
 * Only the run writes model output, a tool result and a send (`teammate`'s
 * rows are appended by the running session's own guard). Everything else may
 * come from a second writer at the file's end -- a system entry in either
 * shape, a delivery mirror, an injected notice, a person's row appended
 * without a turn -- and such a row is off the branch the moment the run writes
 * its next one. Nothing a reader here would send is ever among the rows this
 * answers false for, except an injected assistant row in a jailed agent's
 * chat, which the watch's `sent` set already holds.
 */
function isRunRow(entry: unknown, localSessionKey: string): boolean {
  const message = transcriptMessage(entry);
  if (!message || typeof message !== "object") {
    return false;
  }
  const row = message as { role?: unknown; provider?: unknown; playerOneSystem?: unknown } & Record<string, unknown>;
  if ((row.playerOneSystem ?? row[LEGACY_TRANSCRIPT_KEYS.system]) !== undefined) {
    return false;
  }
  if (row.role === "assistant") {
    return row.provider !== PLAYER_ONE_TRANSCRIPT_ONLY_PROVIDER;
  }
  if (row.role === "toolResult") {
    return true;
  }
  return readA2aPeerSendText(message, { localSessionKey }) !== null;
}

/** The newest of these rows (walked leaf first) the run wrote, or undefined. */
function newestRunRowId(walked: readonly unknown[], localSessionKey: string): string | undefined {
  const row = walked.find((entry) => isRunRow(entry, localSessionKey));
  return row === undefined ? undefined : entryId(row);
}

/**
 * The newest transcript entry id, or undefined for a chat with no rows yet.
 *
 * Taken as a MARK when a peer's message is admitted, so everything the agent
 * writes afterwards is new and everything before it -- the conversation's whole
 * history, which is private -- is never walked at all. An unreadable transcript
 * answers undefined, and a caller that then reads from no mark is bounded by
 * the entry limit rather than by the file.
 *
 * WHILE A TURN IS IN FLIGHT it is the newest row the run wrote, not the last
 * line: a second writer's row there is off the branch a moment later (see the
 * header). Between turns the last line is the branch the next run opens, and it
 * is taken as it always was. With no run row in reach the leaf is taken, which
 * is what this answered before.
 */
export function markA2aConversationLeaf(
  localSessionKey: string,
  deps: { turnInFlight?: (sessionKey: string) => boolean } = {},
): string | undefined {
  const { entry, storePath, cfg } = loadSessionEntry(localSessionKey);
  void cfg;
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return undefined;
  }
  const transcriptPath = resolveTranscriptPath({
    sessionId,
    storePath,
    sessionFile: entry?.sessionFile,
  });
  if (!transcriptPath) {
    return undefined;
  }
  const inFlight = (deps.turnInFlight ?? hasPendingSessionTurn)(localSessionKey);
  const branch = readTranscriptTailBranch({ transcriptPath, maxEntries: inFlight ? REPLY_TAIL_ENTRY_LIMIT : 1 });
  if (!("reader" in branch)) {
    return undefined;
  }
  const leaf = branch.reader.getLeafEntry();
  if (!inFlight) {
    return entryId(leaf);
  }
  let current: unknown = leaf;
  for (let hop = 0; hop < REPLY_TAIL_ENTRY_LIMIT && current; hop += 1) {
    if (isRunRow(current, localSessionKey)) {
      return entryId(current);
    }
    const parent = parentId(current);
    current = parent ? branch.reader.getEntry(parent) : undefined;
  }
  return entryId(leaf);
}

/**
 * Everything this conversation's agent has said since the mark, oldest first.
 *
 * `sinceEntryId` is exclusive and is matched on the walk back from the leaf. A
 * mark that is not found within the bound -- off the active branch, or simply
 * further back than the walk reaches -- is REFUSED (`mark_not_on_branch`)
 * rather than answered from the newest rows, because "what came after this"
 * has no answer once the mark is unreachable. It used to stop the walk at the
 * limit and project whatever it had; this sentence described that and outlived
 * it by one commit.
 *
 * Recovering is the caller's, and `watchA2aConversationReplies` does it by
 * dropping the mark and relying on the ids it has already sent. A caller that
 * must never send a row twice keeps those ids; this answers what is there, not
 * what is new to anybody.
 */
export function readA2aConversationReplies(params: {
  localSessionKey: string;
  /**
   * The conversation reading, so only the sends addressed to it cross
   * (`peer-send.ts`): a chat can hold several. Every reader that answers a
   * party passes it; absent reads every send of the chat.
   */
  contextKey?: string;
  sinceEntryId?: string;
  /**
   * An EARLIER mark to reach back to: the conversation's carried mark. When it
   * lies further back on the branch than `sinceEntryId`, within the bound, the
   * walk goes on to it and everything between is read as well. When it lies
   * nearer the leaf, or out of reach, it changes nothing. It never shortens
   * the walk, so it can add a send and never lose one.
   */
  reachBackTo?: string;
  maxEntries?: number;
  /**
   * The projection to ask, which a caller threads down from its own.
   *
   * Injected rather than only imported so the ONE projection a surface was
   * given is the one that decides here too: the request handler's enumeration
   * test hands it a spy, and a reply that answered a peer without that spy
   * seeing it would be a second outbound surface.
   */
  project?: (item: A2aProjectable) => A2aPublicPart[] | null;
}): A2aReplyReadResult {
  const { entry, storePath } = loadSessionEntry(params.localSessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return { ok: false, reason: "session_missing", detail: `no session entry for ${params.localSessionKey}` };
  }
  const transcriptPath = resolveTranscriptPath({
    sessionId,
    storePath,
    sessionFile: entry?.sessionFile,
  });
  if (!transcriptPath) {
    return { ok: false, reason: "session_missing", detail: `no transcript path for ${params.localSessionKey}` };
  }
  const limit = params.maxEntries ?? REPLY_TAIL_ENTRY_LIMIT;
  const branch = readTranscriptTailBranch({ transcriptPath, maxEntries: limit });
  if (!("reader" in branch)) {
    return { ok: false, reason: "transcript_unreadable", detail: branch.refused };
  }

  const reader = branch.reader;
  const leaf = reader.getLeafEntry();
  const walked: unknown[] = [];
  let current: unknown = leaf;
  // A caller with no mark is asking for the tail and gets the tail. A caller
  // WITH one is asking for what came after it, and that question has no answer
  // unless the mark is found.
  let foundMark = params.sinceEntryId === undefined;
  // Reaching back needs a mark to reach back from, and a different one.
  const reachBackTo =
    params.sinceEntryId !== undefined && params.reachBackTo !== params.sinceEntryId ? params.reachBackTo : undefined;
  // Where the walk stood when it met the mark, to go back to if what it was
  // reaching for is not within the bound after all.
  let markAt = -1;
  // Met before the mark, so it is NEARER the leaf: nothing to reach back for.
  let reachBackIsNearer = false;
  let reachedBack = false;
  for (let hop = 0; hop < limit && current; hop += 1) {
    const id = entryId(current);
    if (!foundMark) {
      if (id === params.sinceEntryId) {
        foundMark = true;
        markAt = walked.length;
        if (reachBackTo === undefined || reachBackIsNearer) {
          break;
        }
        // Past the mark, the mark's own row is one of the rows between.
      } else if (reachBackTo !== undefined && id === reachBackTo) {
        reachBackIsNearer = true;
      }
    } else if (reachBackTo !== undefined && id === reachBackTo) {
      reachedBack = true;
      break;
    }
    walked.push(current);
    const parent = parentId(current);
    current = parent ? reader.getEntry(parent) : undefined;
  }
  if (!foundMark) {
    return {
      ok: false,
      reason: "mark_not_on_branch",
      detail: `${params.sinceEntryId} is not on this chat's active branch within ${limit} entries`,
    };
  }
  if (markAt >= 0 && walked.length > markAt && !reachedBack) {
    // Not within the bound, or not on this branch: the mark's own answer.
    walked.length = markAt;
  }

  const replies: A2aConversationReply[] = [];
  // Asked once per read, of the one owner: the agent's sends, or a jailed
  // agent's assistant rows on a public link.
  const crossing = a2aHostedCrossing(params.localSessionKey);
  // Oldest first: the walk was backwards, and a peer reads a conversation in the
  // order it happened.
  for (const row of walked.toReversed()) {
    const id = entryId(row);
    if (!id) {
      continue;
    }
    const project = params.project ?? projectForPeer;
    const message = transcriptMessage(row);
    let item: A2aProjectable | null;
    if (crossing === "capture") {
      item = { kind: "transcript_message", message };
    } else {
      const sentText = readA2aPeerSendText(message, {
        localSessionKey: params.localSessionKey,
        ...(params.contextKey === undefined ? {} : { contextKey: params.contextKey }),
      });
      item = sentText === null ? null : { kind: "local_message", text: sentText };
    }
    const parts = item ? project(item) : null;
    if (parts?.length) {
      const prov =
        crossing === "send"
          ? normalizeInputProvenance((message as { provenance?: unknown } | null)?.provenance)
          : undefined;
      const turnOrigin = prov?.origin === "operator" && prov.scheduledJobs?.length ? undefined : prov?.origin;
      replies.push({ entryId: id, parts, ...(turnOrigin ? { turnOrigin } : {}) });
    }
  }
  const runEntryId = newestRunRowId(walked, params.localSessionKey);
  return {
    ok: true,
    replies,
    rowsRead: walked.length,
    ...(entryId(leaf) ? { leafEntryId: entryId(leaf) } : {}),
    ...(runEntryId ? { runEntryId } : {}),
  };
}

/**
 * What a watch reports: a row to send, or the reason it stopped.
 *
 * One union rather than a generator return value, because a caller driving this
 * with `for await` would have to reach for the return separately and the reason
 * it stopped is the half that decides whether the task completed.
 */
export type A2aConversationOutput =
  | { kind: "reply"; reply: A2aConversationReply }
  | {
      kind: "settled";
      /**
       * `turn_settled`  the chat has no turn in flight, so the answer is whole
       * `deadline`      the wait ran out with work still going on
       * `unreadable`    the chat or its transcript stopped answering
       */
      reason: "turn_settled" | "deadline" | "unreadable";
      detail?: string;
      /** Transcript entries walked across the whole watch. */
      rowsRead?: number;
      /** Replies yielded across the whole watch. Zero is legitimate, and loud. */
      projected?: number;
      /**
       * How many times the mark had to be dropped and the tail taken instead.
       *
       * Absent on an ordinary watch. Present is not an error -- the answer
       * still crossed -- but it is the one observable for a chat being
       * compacted or rewritten under a live exchange, so it is reported rather
       * than swallowed.
       */
      resynced?: number;
    };

export type A2aReplyWatchDeps = {
  /** Is a turn in flight for this chat? The runtime's own answer, by default. */
  turnInFlight?: (sessionKey: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often the transcript is read. */
  pollMs?: number;
  /** The whole wait, after which the task is left un-terminal on purpose. */
  deadlineMs?: number;
  /**
   * How long a chat may take to START the turn before silence is an answer.
   *
   * An accepted message is QUEUED, and the queue dispatches it a moment later,
   * so `turnInFlight` is legitimately false for a short while after admission.
   * Without this grace the watch would settle before the agent had begun and
   * report a conversation finished that had not started.
   */
  startGraceMs?: number;
  /**
   * Where the conversation's carried mark is kept. The store by default; a
   * test hands its own, and null leaves the mark alone entirely.
   */
  carriedMark?: A2aCarriedMarkStore | null;
};

/** The conversation's "carried up to", read at a watch's start and moved as its sends are taken. */
export type A2aCarriedMarkStore = {
  read: (contextKey: string) => string | undefined;
  record: (params: { contextKey: string; entryId: string; now?: () => number }) => Promise<void>;
};

const STORED_CARRIED_MARK: A2aCarriedMarkStore = {
  read: readA2aContextCarriedMark,
  record: recordA2aContextCarriedMark,
};

const DEFAULT_POLL_MS = 750;
/**
 * How long the HOST watches one conversation before it gives up.
 *
 * Exported because the client's outbound stream caps have to sit above it:
 * this stream sends nothing at all while an agent thinks, so an idle timeout
 * under this number cuts a legitimate turn. `outbound-fetch.test.ts` compares
 * the two, so moving this one without moving those goes red rather than
 * quietly shortening every conversation.
 */
export const A2A_REPLY_WATCH_DEADLINE_MS = 10 * 60 * 1000;
/** How long a chat may take to START a turn before silence is the answer. */
export const A2A_REPLY_WATCH_START_GRACE_MS = 30_000;
const DEFAULT_START_GRACE_MS = A2A_REPLY_WATCH_START_GRACE_MS;

/**
 * The watch as ONE BOUNDED READ: what a task that has already ended is owed.
 *
 * Told that no turn is in flight and given no start grace, the watch below
 * reads once, yields what it found and ends on its first pass: it never sleeps
 * and never looks at the runtime's turn state, so a turn that happens to be
 * running in the chat holds nothing open. It keeps the one thing worth keeping,
 * the fallback onto the tail when the mark is out of reach. A caller that wants
 * a finished task's late sends spreads this over its own deps
 * (`transport/server-handler.ts`, `resubscribe`); `reply-source.test.ts` pins
 * that these two values really do mean one read.
 */
export const A2A_FINISHED_TASK_READ = {
  turnInFlight: () => false,
  startGraceMs: 0,
} as const satisfies Pick<A2aReplyWatchDeps, "turnInFlight" | "startGraceMs">;

/**
 * The watch deadline, which a two-instance test may lower and nothing else may.
 *
 * Proving that a reply arrives after the host stopped watching means outliving
 * the watch, and ten minutes of two full instances per case is not a test
 * anybody runs. The number is read from the one test-only variable, and only in
 * two-instance test mode (`two-instance-test-mode.ts`, the one owner of that
 * condition); otherwise the variable is ignored, which `reply-source.test.ts`
 * pins. It can only lower the number.
 */
export function a2aReplyWatchDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  if (!isA2aTwoInstanceTestMode(env)) {
    return A2A_REPLY_WATCH_DEADLINE_MS;
  }
  const lowered = Number.parseInt(env[A2A_TWO_INSTANCE_TEST_ENV] ?? "", 10);
  return Number.isFinite(lowered) && lowered > 0
    ? Math.min(lowered, A2A_REPLY_WATCH_DEADLINE_MS)
    : A2A_REPLY_WATCH_DEADLINE_MS;
}

/**
 * The carried mark as one watch uses it, or null where there is none to keep.
 *
 * NEVER FAILS A STREAM. A mark that cannot be read reaches back nowhere, which
 * is what every read did before the column existed, and one that cannot be
 * written is only a mark left behind, which costs a later task a longer walk.
 */
function carriedMarkFor(
  contextKey: string | undefined,
  localSessionKey: string,
  store: A2aCarriedMarkStore | null | undefined,
): { read: () => string | undefined; record: (entryId: string, now: () => number) => Promise<void> } | null {
  if (contextKey === undefined || store === null || a2aHostedCrossing(localSessionKey) === "capture") {
    return null;
  }
  const kept = store ?? STORED_CARRIED_MARK;
  const detail = (error: unknown) => JSON.stringify(error instanceof Error ? error.message : String(error));
  return {
    read: () => {
      try {
        return kept.read(contextKey);
      } catch (error) {
        log.warn(`evt=a2a_carried_mark_unread context=${contextKey} detail=${detail(error)}`);
        return undefined;
      }
    },
    record: async (entryId, now) => {
      try {
        await kept.record({ contextKey, entryId, now });
      } catch (error) {
        log.warn(`evt=a2a_carried_mark_unwritten context=${contextKey} detail=${detail(error)}`);
      }
    },
  };
}

/**
 * Watch one conversation's chat and report what its agent says, until the turn
 * settles.
 *
 * ENDS ON RUNTIME STATE, NEVER ON WORDING OR ON A GUESS ABOUT COMPLETENESS.
 * `hasPendingSessionTurn` is the runtime's own record of a dispatched turn that
 * has not finished, so the stream closes because the work stopped, not because
 * a reply looked final. Until a turn has been SEEN in flight, silence is only
 * the queue not having started yet, which is what the start grace covers.
 *
 * A DEADLINE ENDS THE STREAM WITHOUT A TERMINAL STATE, deliberately. Saying
 * `completed` to a peer because we stopped listening would be the HTTP-write
 * optimism `docs/conversations.md` forbids; leaving the task un-terminal is the
 * truthful report that this instance stopped knowing.
 */
export async function* watchA2aConversationReplies(params: {
  localSessionKey: string;
  /** The conversation watching; see `readA2aConversationReplies`. */
  contextKey?: string;
  sinceEntryId?: string;
  /** Threaded to every row read; see `readA2aConversationReplies`. */
  project?: (item: A2aProjectable) => A2aPublicPart[] | null;
  deps?: A2aReplyWatchDeps;
}): AsyncGenerator<A2aConversationOutput, void, undefined> {
  const deps = params.deps ?? {};
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const turnInFlight = deps.turnInFlight ?? hasPendingSessionTurn;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const deadlineMs = deps.deadlineMs ?? a2aReplyWatchDeadlineMs();
  const startGraceMs = deps.startGraceMs ?? DEFAULT_START_GRACE_MS;

  const startedAt = now();
  const sent = new Set<string>();
  const readOptions = {
    ...(params.project ? { project: params.project } : {}),
    ...(params.contextKey === undefined ? {} : { contextKey: params.contextKey }),
  };
  let mark = params.sinceEntryId;
  let seenInFlight = false;
  // Counted across the whole watch, not per poll: a caller wants to know what
  // this turn produced, and a poll that walked nothing says nothing.
  let rowsRead = 0;
  let resynced = 0;

  // THE CARRIED MARK, for a conversation whose sends are what crosses. A
  // jailed agent's chat crosses by its replies and cannot send late, so it
  // neither reaches back nor moves the mark.
  const carried = carriedMarkFor(params.contextKey, params.localSessionKey, deps.carriedMark);
  // Read once, and asked of reads only until one has walked: after that the
  // watch's own mark is the later of the two. A read that could not walk at
  // all keeps it for the next poll, or the watch would carry past sends it
  // never walked.
  let reachBackTo = carried && mark ? carried.read() : undefined;

  for (;;) {
    const pending = turnInFlight(params.localSessionKey);
    seenInFlight ||= pending;

    let read = readA2aConversationReplies({
      localSessionKey: params.localSessionKey,
      ...(mark ? { sinceEntryId: mark } : {}),
      ...(reachBackTo ? { reachBackTo } : {}),
      ...readOptions,
    });
    if (read.ok || read.reason === "mark_not_on_branch") {
      // Walked, or about to walk the whole tail, which reaches as far back as
      // anything can.
      reachBackTo = undefined;
    }
    if (!read.ok && read.reason === "mark_not_on_branch") {
      // RESYNCHRONISE, IN THIS SAME POLL. The mark is unreachable -- the branch
      // moved under us, or the turn simply wrote more rows than one read walks
      // -- and no later poll puts it back. Settling here would tell the peer
      // its task failed while the answer sat finished in the transcript. The
      // `sent` set is what this costs instead: the tail is read whole and only
      // ids this watch has not already sent are yielded. Re-read NOW rather
      // than after the sleep, because the turn may settle in this same
      // iteration and the rows would go with it.
      resynced += 1;
      mark = undefined;
      read = readA2aConversationReplies({ localSessionKey: params.localSessionKey, ...readOptions });
    }
    if (!read.ok) {
      // A transcript that cannot be read YET is ordinary: the file is created
      // with the chat's first row, and a peer's message may still be in the
      // queue. A missing session is final, because that chat is gone.
      if (read.reason === "session_missing") {
        yield { kind: "settled", reason: "unreadable", detail: read.detail, ...(resynced ? { resynced } : {}) };
        return;
      }
    } else {
      rowsRead += read.rowsRead;
      let taken = 0;
      for (const reply of read.replies) {
        if (sent.has(reply.entryId)) {
          continue;
        }
        sent.add(reply.entryId);
        yield { kind: "reply", reply };
        taken += 1;
      }
      // Advance the mark, so the next walk is one hop rather than the distance
      // back to admission. The sent set is what keeps a row from going twice
      // when the mark falls out of the bound. WHILE A TURN IS IN FLIGHT the
      // leaf may be a second writer's row that is off the branch a moment
      // later, so the mark is the newest row the run wrote, and stays where it
      // was when this read walked none; between turns the leaf is the branch.
      mark = pending ? (read.runEntryId ?? mark) : (read.leafEntryId ?? mark);
      // EVERY SEND THIS READ FOUND HAS NOW BEEN TAKEN: the loop above only
      // gets here once the caller has asked for more after the last of them.
      // So the conversation's sends are carried up to the newest row the run
      // wrote here. Only after a read that handed something over: a watch that
      // projects nothing (the late-send watcher) carries nothing.
      if (carried && taken > 0 && read.runEntryId) {
        await carried.record(read.runEntryId, now);
      }
    }

    if (seenInFlight && !pending) {
      yield {
        kind: "settled",
        reason: "turn_settled",
        rowsRead,
        projected: sent.size,
        ...(resynced ? { resynced } : {}),
      };
      return;
    }
    if (!seenInFlight && now() - startedAt >= startGraceMs) {
      // The chat never started a turn. That is a settled conversation as far as
      // this exchange is concerned: the message was accepted and produced no
      // work, which a peer is entitled to be told rather than left waiting for.
      yield {
        kind: "settled",
        reason: "turn_settled",
        rowsRead,
        projected: sent.size,
        ...(resynced ? { resynced } : {}),
      };
      return;
    }
    if (now() - startedAt >= deadlineMs) {
      yield {
        kind: "settled",
        reason: "deadline",
        detail: `no settled turn within ${deadlineMs}ms`,
        ...(resynced ? { resynced } : {}),
      };
      return;
    }
    await sleep(pollMs);
  }
}
