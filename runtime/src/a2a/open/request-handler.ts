/**
 * `A2ARequestHandler` for the OPEN endpoint: the one a stranger reaches.
 *
 * WHY THIS IS NOT `transport/server-handler.ts` WITH A FLAG. Three reasons, and
 * each of them is a place where the paired handler does exactly the right thing
 * for a peer somebody approved and exactly the wrong thing for a stranger.
 *
 *   1  it reads the Player One envelope (`readPlayerOneWireEnvelope` at its delivery), and
 *      an anonymous caller controls the whole request body, so an author read
 *      out of it becomes a named person in the operator's chat;
 *   2  `resolveContext` ADMITS A NEW CONVERSATION for any unrecognised context
 *      id, so a visitor sending `contextId: "1"` would create the conversation
 *      keyed 1 and the next visitor sending `contextId: "1"` would walk into
 *      it, read the first one's replies and append to their chat;
 *   3  its task id is `message.taskId || randomUUID()`, which mints a task at a
 *      client-chosen id -- a conformance defect against A2A section 3.4.2 as
 *      well as a second way across the same wall.
 *
 * Importing it would also put the envelope reader and `authorizeA2aRequest`
 * back into the open route's module graph, which is the one structural claim
 * this feature makes and the one `open/route-graph.test.ts` proves.
 *
 * WHAT SEPARATES TWO VISITORS, since nothing else does. One `@open` grant is
 * shared by every caller of a link, so the grant half of `<grantId>:<peerId>`
 * separates nobody and `role === "server"` is true for all of them. The
 * discriminant is the server-issued id in the key, 256 bits, stored as its
 * digest: `visitor-ids.ts` owns that and states the authorisation model A2A
 * section 13.1 asks an implementer to state.
 *
 * ONE REFUSAL, FOR EVERY CAUSE, EVERYWHERE ON THIS SURFACE. An id that never
 * existed, an id belonging to another visitor, an id whose conversation has
 * ended, an id that is not even the right shape, and a task whose conversation
 * disagrees with the one named, all answer with the SAME error, the SAME
 * message and no detail at all. A2A section 3.3.2 requires it -- a server "MUST
 * NOT reveal the existence of resources the client is not authorized to access"
 * and "SHOULD NOT distinguish between 'does not exist' and 'not authorized'" --
 * and so does the threat model, because any difference is an oracle a visitor
 * can walk. It is one function, `refuseUnknown`, so the property is a line of
 * code rather than a rule five call sites have to remember.
 *
 * AND NO REFUSAL SPENDS WHAT A SUCCESS WOULD NOT. Every refusal below is
 * decided BEFORE anything durable, counted or timed happens, and nothing on
 * this path asks the per-grant budget at all -- deliberately, because a
 * grant-shaped cap on a grant shared by the whole internet is a cap on the
 * internet (the chunk B re-review's R5). The lesson of the section 02 review's
 * E1 is that a refusal placed above a window that spends a slot turns that
 * window into a free oracle, so there is ONE acceptance point (`deliver`), it
 * is after every refusal, and it is the one place a turn is counted.
 *
 * WHAT THE ACCEPTANCE POINT ENFORCES, AND WHAT IT DOES NOT. The two turn
 * counts an OPERATOR may have chosen: turns in one conversation and turns a
 * day across the link (`acceptA2aOpenTurn`). Null means unlimited and is the
 * default; nothing here invents a number (operator ruling, 2026-09-20). Beside
 * them, the flood guard (`flood-guard.ts`): per-address (IPv6 /64) sends a
 * minute, conversations opened an hour, and concurrent streams, plus
 * per-publication sends a minute (`turnsPerMinute`), new conversations a minute
 * (`newConversationsPerMinute`), concurrent streams (`concurrentStreams`), and
 * the stream deadline (`streamDeadlineMs`). The remaining always-on numbers in
 * `A2A_OPEN_DEFAULT_CAPS` (per conversation a minute, concurrent conversations,
 * the round-trip ceiling) are not enforced here yet.
 *
 * THE PLAINTEXT IDS ARE THREADED, NEVER READ BACK. The row holds a digest, so
 * every frame this handler emits carries the id the CALLER presented or the one
 * this request minted. The two ids reach the frames by two different routes,
 * and the difference is the whole of a defect this file once had.
 *
 *   the CONTEXT id   the reply stream reads `conversation.peerContextId` for
 *                    frame content and nothing else (it keys on `contextKey`
 *                    and `localSessionKey`), so it is handed a shallow copy of
 *                    the conversation carrying the plaintext.
 *
 *   the TASK id      the reply stream uses its ONE `peerTaskId` parameter for
 *                    the frame AND for the store key when it settles the task
 *                    (`recordA2aTaskState`, an upsert) AND in two log lines. So
 *                    it is handed the DIGEST, which is what the row is keyed
 *                    by, and `framesForVisitor` puts the plaintext back on each
 *                    frame on the way out. Handing it the plaintext does not
 *                    throw: the upsert misses the digest-keyed row and INSERTS
 *                    a second one holding both of a visitor's live secrets in
 *                    the clear, logs them, and leaves the true row `working`
 *                    for ever.
 *
 * Neither needs a change to the generator the paired conversations share. Both
 * work against a doubled store and only one of them works against the real one,
 * so the case that proves it runs over the real store and asserts the ROWS, not
 * only the frames.
 */

import { randomUUID } from "node:crypto";
import type { AgentCard, Message, SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { INLINE_USER_TURN_LIMIT_BYTES } from "../../gateway/inline-user-turn-limit.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { a2aContextKey, a2aTaskKey } from "../conversation/correlation.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { markA2aConversationLeaf } from "../conversation/reply-source.js";
import type { A2aReplyWatchDeps } from "../conversation/reply-source.js";
import { isTerminalA2aTaskState, type A2aPublicTaskState } from "../conversation/task-state.js";
import { rewriteA2aWorkspaceLinksForCrossing } from "../files/workspace-links-crossing.js";
import { projectForPeer as realProjectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { findA2aContext } from "../store/contexts.js";
import {
  getA2aTask,
  markA2aTaskCancelRequested,
  recordA2aTaskReplyMark,
  recordA2aTaskState,
  touchA2aTask,
} from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { findA2aConversationForTask } from "../transport/hosted-task.js";
import { streamA2aConversationReplies, type A2aReplyWatcher } from "../transport/reply-stream.js";
import type { A2aSdk } from "../transport/sdk-load.js";
import { A2A_SDK_TASK_STATE_UNSPECIFIED, a2aSdkPartsText, a2aSdkTaskStateName } from "../transport/sdk-mapping.js";
import { deleteA2aEnvelopeBags } from "../wire/metadata-key.js";
import { writeA2aReplyAuthorMetadata } from "../wire/reply-author.js";
import { readA2aOpenCallerDeclaration } from "./caller-declaration.js";
import { resolveA2aOpenEligibility } from "./eligibility.js";
import type { A2aOpenFloodGuard } from "./flood-guard.js";
import {
  A2A_OPEN_VISITOR_REFUSAL_METADATA_KEY,
  a2aOpenVisitorRefusalText,
  type A2aOpenVisitorRefusalReason,
} from "./limits.js";
import { recordA2aOpenRefusal } from "./refusal-tally.js";
import { acceptA2aOpenTurn } from "./store.js";
import type { A2aOpenPublication } from "./types.js";
import { a2aOpenDeclaredVisitorKey, readA2aOpenVisitorDeclaration } from "./visitor-declaration.js";
import {
  a2aOpenVisitorIdHandle,
  mintA2aOpenTaskId,
  mintA2aOpenVisitorId,
  readA2aOpenTaskId,
  storedA2aOpenVisitorId,
} from "./visitor-ids.js";

const log = createSubsystemLogger("a2a-open");

/**
 * How long a plain `SendMessage` waits, INSIDE the request, for the agent's
 * answer.
 *
 * A2A's `SendMessage` is blocking unless the caller sets `returnImmediately`,
 * and the simplest third-party integration is exactly that call. Forty-five
 * seconds because a JSON response cannot carry a keep-alive and a reverse
 * proxy commonly cuts an idle connection at sixty. Past it the caller gets the
 * task, still working, and reads the answer by subscribing to it.
 */
export const A2A_OPEN_BLOCKING_SEND_CEILING_MS = 45_000;

/** The key the open route stamps its admitted call under. Ours, not the SDK's. */
export const A2A_OPEN_CALL_STATE_KEY = "player-one.a2a.open.call";

/**
 * What the route proved before the SDK saw the body.
 *
 * No peer and no signature, because nobody authenticated and none was asked
 * for. Everything here is derived from the open row the token hash found, never
 * from the request.
 */
export type A2aOpenAuthorizedCall = {
  grantId: string;
  /** The local agent that executes. From the publication, never the body. */
  localAgentId: string;
  /** The publication's display name, for the operator's own chat list. */
  publishedAgentName: string;
  /** The author every message on this link is attributed to. Built by the server. */
  author: TeamChatRemoteAuthor;
  /** The open row: the visitor's notice, the stream cap, the publication id. */
  open: A2aOpenPublication;
  /** The flood guard, already bound to the address a trusted proxy vouched for. */
  flood: A2aOpenFloodGuard;
};

/**
 * A visitor's text with every attachment-manifest marker made plain text.
 *
 * A `<chat-attachments>[...]</chat-attachments>` block in a user message is how
 * this platform's own composer says which files came with it, and more than one
 * reader believes it: the operator's chat draws a file card from it, the chat
 * list and search leave it out, and the inline limit does not count it. A
 * stranger's text is none of those, so a well-shaped block in it drew a file
 * card of the visitor's choosing in the operator's chat and carried whatever it
 * held into a paid turn uncounted (the public endpoint review's N3).
 *
 * THE WORDS STAY; ONLY THE MARKERS CHANGE, `<` and `>` to `[` and `]`, in any
 * case. The operator and the agent read what the visitor sent, it is counted
 * byte for byte (the same bytes, so the size check does not care which side of
 * this it runs), and no parser finds a block. ONE PASS IS ENOUGH, which a
 * deleting loop would not be: deleting can join the text around a marker into a
 * new one (`<chat-<chat-attachments>attachments>`), but every replacement holds
 * a `[`, which no marker contains, so no marker can form across one.
 */
export function withoutA2aOpenManifestMarkers(text: string): string {
  return text.replace(/<(\/?)(chat-attachments)>/gi, "[$1$2]");
}

export function readA2aOpenAuthorizedCall(context: ServerCallContext): A2aOpenAuthorizedCall | null {
  const value = context.state.get(A2A_OPEN_CALL_STATE_KEY);
  return value && typeof value === "object" ? (value as A2aOpenAuthorizedCall) : null;
}

export type A2aOpenHandlerDeps = {
  sdk: A2aSdk;
  card: () => AgentCard;
  /**
   * Open the local chat a visitor's first message lands in.
   *
   * INJECTED, exactly as the paired route injects it and for the same
   * pre-existing reason: admission has to choose which local chat a new
   * conversation belongs in, which is the native side's decision and not this
   * module's. With no admitter a first message is refused, which fails closed.
   */
  admitContext?: (params: {
    call: { grantId: string; localAgentId: string };
    peerContextId: string;
  }) => Promise<A2aContext | null>;
  receiveMessage?: typeof receiveA2aPeerMessage;
  projectForPeer?: (item: A2aProjectable) => A2aPublicPart[] | null;
  watchReplies?: A2aReplyWatcher;
  replyWatchDeps?: A2aReplyWatchDeps;
  markLeaf?: (localSessionKey: string) => string | undefined;
  /** Stop the turn running in a visitor's chat. Injected across the graph edge. */
  stopLocalTurn?: (localSessionKey: string) => boolean;
  /** For a test that cannot wait forty-five seconds. Production leaves it unset. */
  blockingSendCeilingMs?: number;
  now?: () => number;
};

/** Every member of `A2ARequestHandler`, in exactly one of two lists. */
export const A2A_OPEN_PROJECTING_METHODS = [
  "sendMessage",
  "sendMessageStream",
  "getTask",
  "cancelTask",
  "resubscribe",
] as const;

export const A2A_OPEN_REFUSING_METHODS = [
  "getAuthenticatedExtendedAgentCard",
  "listTasks",
  "createTaskPushNotificationConfig",
  "getTaskPushNotificationConfig",
  "listTaskPushNotificationConfigs",
  "deleteTaskPushNotificationConfig",
] as const;

/**
 * What a visitor is told when anything at all is wrong with the ids it named.
 *
 * One sentence, no detail, no id. It is deliberately the word a task lookup
 * uses, because on this route a conversation and a task are the same kind of
 * object -- a capability this server issued -- and giving them two errors would
 * tell a caller which of the two it had guessed right.
 */
export const A2A_OPEN_UNKNOWN_MESSAGE = "no such task";

/** What the open conversation and task ids are resolved to, or a refusal. */
type ResolvedExchange = {
  /** Absent for a FIRST message: nothing is opened until the turn is accepted. */
  conversation?: A2aContext;
  /** The PLAINTEXT, for the answer and the frames. Never off the row. */
  contextId: string;
  /** The digest, for the key and the log. */
  contextStoredId: string;
  taskId: string;
  taskStoredId: string;
  /** True when this request minted a fresh task id rather than continuing an existing task. */
  isNewTask: boolean;
};

/** A message that was taken, or the plain `Message` a visitor is told no with. */
type Delivery =
  | { refusal: Message }
  | {
      task: Task;
      conversation: A2aContext;
      exchange: ResolvedExchange;
      call: A2aOpenAuthorizedCall;
      mark?: string;
    };

export function createA2aOpenRequestHandler(deps: A2aOpenHandlerDeps): A2ARequestHandler {
  const sdk = deps.sdk;
  const now = deps.now ?? Date.now;
  const project = deps.projectForPeer ?? realProjectForPeer;
  const receive = deps.receiveMessage ?? receiveA2aPeerMessage;

  function requireCall(context: ServerCallContext): A2aOpenAuthorizedCall {
    const call = readA2aOpenAuthorizedCall(context);
    if (!call) {
      // The route stamps this before the SDK is handed the body, so its absence
      // is a wiring fault in this process, not something a caller can cause.
      throw new Error("a2a: the open request handler was reached without an admitted call");
    }
    return call;
  }

  /**
   * THE ONLY REFUSAL THIS SURFACE HAS.
   *
   * `stage` and `handle` go to the log for the operator and never to the
   * caller. The handle is the first eight hex of a DIGEST: a plaintext id is a
   * live capability and would be in the journal on most requests, because a
   * public endpoint refuses most of what reaches it.
   */
  function refuseUnknown(stage: string, storedId?: string): Error {
    log.info(`evt=a2a_refused stage=open_${stage} reason=unknown_exchange link=${a2aOpenVisitorIdHandle(storedId)}`);
    return new sdk.TaskNotFoundError({ message: A2A_OPEN_UNKNOWN_MESSAGE });
  }

  /** A task state as a visitor may see it, through the projection and not around it. */
  function projectedStateName(state: A2aPublicTaskState): string {
    const parts = project({ kind: "task_state", state });
    if (!parts?.length) {
      return A2A_SDK_TASK_STATE_UNSPECIFIED;
    }
    const first = parts[0];
    const crossed = first && first.kind === "text" ? first.text : undefined;
    return (crossed ? a2aSdkTaskStateName(crossed as A2aPublicTaskState) : null) ?? A2A_SDK_TASK_STATE_UNSPECIFIED;
  }

  /** The task as A2A sees it. The ids are the plaintext ones, always. */
  function taskFor(params: { taskId: string; contextId: string; state: A2aPublicTaskState }): Task {
    return sdk.Task.fromJSON({
      id: params.taskId,
      contextId: params.contextId,
      status: { state: projectedStateName(params.state), timestamp: new Date(now()).toISOString() },
      artifacts: [],
      history: [],
    });
  }

  /**
   * The conversation and the task this message belongs to, or one refusal.
   *
   * THE WHOLE VISITOR BINDING IS HERE, in the order the specification and the
   * threat model both ask for:
   *
   *   no contextId          a new conversation, with an id this server mints.
   *                         A taskId WITHOUT one is refused: a task id alone
   *                         must never admit, so a leaked one is not a key.
   *   a contextId           resolved by DIGEST under this publication's grant.
   *                         One that resolves to nothing is REFUSED and never
   *                         adopted -- A2A 3.4.1 requires exactly that of an
   *                         agent that cannot accept a client-provided id, and
   *                         the isolation requires it independently.
   *   a taskId with it      resolved the same way, and the pair MUST AGREE
   *                         (A2A 3.4.2), so holding one visitor's task id
   *                         without their conversation id buys nothing.
   *   no taskId             a new task in that conversation, minted here.
   */
  function resolveExchange(call: A2aOpenAuthorizedCall, message: Message): ResolvedExchange {
    const presentedContextId = message.contextId || undefined;
    const presentedTaskId = message.taskId || undefined;

    if (!presentedContextId) {
      if (presentedTaskId) {
        // A TASK ID ALONE NEVER OPENS ANYTHING. A2A 3.4.2 makes task ids
        // server-generated, so a caller naming one on a first message is
        // either confused or probing, and admitting on it would make a task id
        // a second way to start a conversation.
        throw refuseUnknown("task_without_context");
      }
      // MINTED, NOT YET OPENED. The conversation and its local chat are
      // durable work, so they wait for the acceptance point like the turn does.
      const contextId = mintA2aOpenVisitorId();
      const task = mintA2aOpenTaskId(contextId.id);
      return {
        contextId: contextId.id,
        contextStoredId: contextId.storedId,
        taskId: task.id,
        taskStoredId: task.storedId,
        isNewTask: true,
      };
    }

    const contextStoredId = storedA2aOpenVisitorId(presentedContextId);
    if (!contextStoredId) {
      // Not a value this endpoint could have minted. The same answer as an id
      // that never existed, so "malformed" and "unknown" are not two facts.
      throw refuseUnknown("context_shape");
    }
    const conversation = findA2aContext({ grantId: call.grantId, peerContextId: contextStoredId });
    if (!conversation || conversation.role !== "server" || conversation.state !== "active") {
      // A row under ANOTHER grant is already invisible, because the grant is
      // half the key. The role and the state are asked anyway: one open
      // publication's grant is shared by every visitor of it, so this is the
      // belt that does not depend on the key's shape staying what it is.
      throw refuseUnknown("context", contextStoredId);
    }

    if (!presentedTaskId) {
      const task = mintA2aOpenTaskId(presentedContextId);
      return {
        conversation,
        contextId: presentedContextId,
        contextStoredId,
        taskId: task.id,
        taskStoredId: task.storedId,
        isNewTask: true,
      };
    }
    const named = readA2aOpenTaskId(presentedTaskId);
    if (!named) {
      throw refuseUnknown("task_shape", contextStoredId);
    }
    // A2A 3.4.2: "MUST reject messages containing mismatching contextId and
    // taskId". Asked of the id's OWN conversation half first, which is the
    // cheap structural half, and then of the row, which is the half that
    // stops one visitor naming another's task inside its own conversation.
    if (named.contextStoredId !== contextStoredId) {
      throw refuseUnknown("task_pair", contextStoredId);
    }
    const row = getA2aTask(a2aTaskKey(call.grantId, named.taskStoredId));
    if (!row || row.contextKey !== conversation.contextKey) {
      throw refuseUnknown("task", named.taskStoredId);
    }
    return {
      conversation,
      contextId: presentedContextId,
      contextStoredId,
      taskId: presentedTaskId,
      taskStoredId: named.taskStoredId,
      isNewTask: false,
    };
  }

  /**
   * The conversation a task belongs to, for the three host-side operations.
   *
   * Scoped to THIS publication's grant by the key, to a live server-role row by
   * the lookup, and to nothing else -- there is nothing else to scope by, which
   * is why the id had to be unguessable in the first place.
   */
  function resolveTask(call: A2aOpenAuthorizedCall, presentedId: string) {
    const named = readA2aOpenTaskId(presentedId);
    if (!named) {
      throw refuseUnknown("task_shape");
    }
    const row = getA2aTask(a2aTaskKey(call.grantId, named.taskStoredId));
    if (!row) {
      throw refuseUnknown("task", named.taskStoredId);
    }
    // THE ID'S OWN CLAIM ABOUT ITS CONVERSATION, CHECKED RATHER THAN BELIEVED.
    // The conversation half is what makes the answer's required `contextId`
    // possible at all, and it is caller-supplied bytes until this line: hashed
    // and compared against the row's own key, so swapping it for another
    // visitor's fails here rather than answering about somebody else's chat.
    if (row.contextKey !== a2aContextKey(call.grantId, named.contextStoredId)) {
      throw refuseUnknown("task_pair", named.taskStoredId);
    }
    const conversation = findA2aConversationForTask(row.contextKey);
    if (!conversation) {
      // The row exists and its conversation is gone, ended or not server-role.
      // Same word: which of those it was is an operator's log line.
      throw refuseUnknown("task_conversation", named.taskStoredId);
    }
    return { row, conversation, taskStoredId: named.taskStoredId, contextId: named.contextId };
  }

  /**
   * "No", said so that a person can read it: an ordinary agent `Message`.
   *
   * For the operator's own two limits, their line when they wrote one; for
   * everything else, and when they did not, this build's sentence
   * (`a2aOpenVisitorRefusalText`); and the token either way. The operator is told through the
   * refusal tally the page reads. The conversation id rides along only when
   * the conversation exists, so a refused FIRST message names nothing.
   */
  function refusalMessage(
    call: A2aOpenAuthorizedCall,
    reason: A2aOpenVisitorRefusalReason,
    contextId?: string,
  ): Message {
    recordA2aOpenRefusal({ publicationId: call.open.publicationId, reason, atMs: now() });
    log.info(`evt=a2a_refused stage=open_acceptance reason=${reason}`);
    return sdk.Message.fromJSON({
      messageId: randomUUID(),
      role: "ROLE_AGENT",
      ...(contextId ? { contextId } : {}),
      parts: [{ text: a2aOpenVisitorRefusalText(reason, call.open.visitorNotice) }],
      metadata: { [A2A_OPEN_VISITOR_REFUSAL_METADATA_KEY]: reason },
    });
  }

  /**
   * Take the visitor's message, once everything about it has been decided.
   *
   * THE ORDER IS THE PROPERTY, and it has three parts.
   *
   *   1  EVERY REFUSAL, none of which writes, counts or waits. The flood
   *      guard is ASKED first, before any id is looked at, so its answer
   *      cannot depend on whether an id was real. Then the ids. Then the
   *      agent's principal, once more (design decision D4): admission asked
   *      it at the door, and an operator can take the agent out of the jail
   *      at any moment after that. Then the message's size, and for a first
   *      message the address's conversations this hour.
   *   2  THE ACCEPTANCE POINT, which is here and nowhere else: the operator's
   *      own limits, checked and counted in one write, and then the flood
   *      guard's one recorded send, and for a first message its one opened
   *      conversation. A met limit has spent nothing and reset nothing, so
   *      asking again is free and buys nothing.
   *   3  THE COST OF AN ACCEPTED MESSAGE: the conversation and its chat for a
   *      first message, the delivery, the task row.
   */
  async function deliver(params: SendMessageRequest, context: ServerCallContext): Promise<Delivery> {
    const call = requireCall(context);
    const message: Message | undefined = params.message;
    if (!message) {
      throw new sdk.RequestMalformedError({ message: "a message is required" });
    }
    if (
      !call.flood.maySend() ||
      !call.flood.maySendPublication({
        publicationId: call.open.publicationId,
        perMinute: call.open.caps.turnsPerMinute,
        atMs: now(),
      })
    ) {
      return { refusal: refusalMessage(call, "too_many_messages") };
    }
    const exchange = resolveExchange(call, message);
    if (!resolveA2aOpenEligibility(call.localAgentId).eligible) {
      // The same word as a link that is not there, which is what the next
      // request will find: admission suspends the publication when it asks.
      throw refuseUnknown("not_sandboxed", exchange.contextStoredId);
    }

    // THE VISITOR'S WORDS, AND THEIR SIZE, BEFORE ANYTHING IS SPENT. The input
    // queue refuses a turn over its inline limit, but it sits below this
    // point: a long message used to be counted, open a chat for a first
    // message, drop a notice into it, and come back as "no such task", a word
    // that told the visitor nothing (the public endpoint review's N2). Measured
    // here, in the queue's own number, on the text exactly as it is delivered,
    // and said in words. It depends on nothing but the text, so it is no
    // oracle for which ids are real. An attachment manifest in it is plain
    // text by now, and counted (`withoutA2aOpenManifestMarkers`).
    const text = withoutA2aOpenManifestMarkers(a2aSdkPartsText(message.parts));
    if (Buffer.byteLength(text, "utf8") > INLINE_USER_TURN_LIMIT_BYTES) {
      return {
        refusal: refusalMessage(call, "message_too_large", exchange.conversation ? exchange.contextId : undefined),
      };
    }

    // A FIRST MESSAGE OPENS A CONVERSATION, and a chat in the operator's own
    // list with it, so an address may open only so many an hour on one link
    // (`flood-guard.ts`, the public endpoint review's N8), and the link itself
    // may open only `newConversationsPerMinute` across all addresses. Whether a
    // message is a first one was settled above without reading any row, so this
    // is no oracle either.
    if (
      !exchange.conversation &&
      (!call.flood.mayOpenConversation({
        publicationId: call.open.publicationId,
        perHour: call.open.caps.newConversationsPerHourPerAddress,
        atMs: now(),
      }) ||
        !call.flood.mayOpenPublicationConversation({
          publicationId: call.open.publicationId,
          perMinute: call.open.caps.newConversationsPerMinute,
          atMs: now(),
        }))
    ) {
      return { refusal: refusalMessage(call, "too_many_conversations") };
    }

    // A CONTACT KEY, NEVER AUTHORITY (`visitor-declaration.ts`). Read only
    // here, after every refusal, and only for a FIRST message: the ids were
    // resolved above without it, so it cannot open, join or name anything, and
    // a conversation that exists is already bound to the key it began with.
    const declaredVisitorId = exchange.conversation ? undefined : readA2aOpenVisitorDeclaration(message.metadata);
    const declaredVisitorKey = declaredVisitorId
      ? a2aOpenDeclaredVisitorKey(call.open.publicationId, declaredVisitorId)
      : undefined;

    // ---- THE ACCEPTANCE POINT --------------------------------------------
    const accepted = await acceptA2aOpenTurn({
      contextKey: a2aContextKey(call.grantId, exchange.contextStoredId),
      publicationId: call.open.publicationId,
      ...(declaredVisitorKey ? { visitorKey: declaredVisitorKey } : {}),
      now,
    });
    if (!accepted.accepted) {
      if (accepted.reason === "unknown_publication") {
        throw refuseUnknown("publication_gone", exchange.contextStoredId);
      }
      return {
        refusal: refusalMessage(
          call,
          accepted.reason === "dailyAllowance" ? "daily_allowance" : "conversation_turn_limit",
          exchange.conversation ? exchange.contextId : undefined,
        ),
      };
    }
    call.flood.recordAcceptedSend();
    call.flood.recordAcceptedPublicationSend({ publicationId: call.open.publicationId, atMs: now() });
    if (!exchange.conversation) {
      call.flood.recordOpenedConversation({ publicationId: call.open.publicationId, atMs: now() });
      call.flood.recordOpenedPublicationConversation({ publicationId: call.open.publicationId, atMs: now() });
    }
    // ----------------------------------------------------------------------

    const conversation =
      exchange.conversation ??
      (await deps.admitContext?.({
        call: { grantId: call.grantId, localAgentId: call.localAgentId },
        peerContextId: exchange.contextStoredId,
      }));
    if (!conversation) {
      // Fails closed, and says the same word as everything else: an instance
      // whose native side is not wired refuses rather than half-admitting.
      throw refuseUnknown("admit", exchange.contextStoredId);
    }

    const callerDeclaration = readA2aOpenCallerDeclaration(message.metadata);

    // The mark comes BEFORE the delivery, so everything the agent writes in
    // answer is new and this instance's own earlier history is never walked.
    const mark = (deps.markLeaf ?? markA2aConversationLeaf)(conversation.localSessionKey);

    const settleOrphanedTask = async (state: "rejected" | "failed"): Promise<void> => {
      if (!exchange.isNewTask) {
        return;
      }
      const taskKey = a2aTaskKey(call.grantId, exchange.taskStoredId);
      const existing = getA2aTask(taskKey);
      if (!existing || isTerminalA2aTaskState(existing.state)) {
        return;
      }
      await recordA2aTaskState({
        contextKey: conversation.contextKey,
        grantId: call.grantId,
        peerTaskId: exchange.taskStoredId,
        state,
        now,
      });
    };

    let outcome: Awaited<ReturnType<typeof receive>>;
    try {
      outcome = await receive(
        {
          grantId: call.grantId,
          // BUILT BY THE SERVER, FROM THE PUBLICATION. The ingress, given this,
          // never asks the envelope who said it -- which is the second of the two
          // defences, the first being that the route already deleted the envelope
          // from the body.
          author: call.author,
          // Agent or person, as the caller says, for the contact it becomes and
          // nothing else (`caller-declaration.ts`).
          ...(callerDeclaration ? { callerDeclaration } : {}),
          // The key the conversation's contact is filed under, when it began
          // with a declared visitor id. The same: a contact and nothing else.
          ...(accepted.visitorKey ? { visitorKey: accepted.visitorKey } : {}),
          event: {
            kind: "message",
            peerMessageId: message.messageId,
            // THE DIGEST, because that is what the row is keyed by.
            peerContextId: conversation.peerContextId,
            peerTaskId: exchange.taskStoredId,
            text,
            // NO ENVELOPE, EVER, and this is the value that says so rather than a
            // comment. A visitor sends none -- the route strips the key before
            // anything parses the body -- and there is nothing here to degrade to
            // because the author above is not a degrade, it is the truth.
            envelope: { ok: false, reason: "absent" },
          },
          publishedAgentName: call.publishedAgentName,
        },
        { now },
      );
    } catch (error) {
      await settleOrphanedTask("failed").catch(() => {});
      throw error;
    }
    if (outcome.state.status === "duplicate") {
      // A `messageId` THIS CONVERSATION HAS ALREADY USED, which the ingress
      // keys on and delivers once (`conversation/correlation.ts`). It used to
      // fall through to a fresh `working` task that no turn would ever answer:
      // a widget that numbers messages from one and keeps its conversation
      // across a reload met exactly that, all day, with nothing to say why (the
      // public endpoint review's N1). So it is answered in words, with the
      // conversation it belongs to, and no task is handed out. The ingress has
      // already made the minted task's row (it does for every message it is
      // given a task on), so that row is settled `rejected`, which is true:
      // nothing will run for it, and a `working` row nobody can name would
      // read as a turn in flight for ever. No mark is written. It is below the
      // acceptance point, so it has cost one counted turn; telling a repeat
      // from a new message above that point would mean reading the input
      // queue's receipts from here, a second owner of them.
      await recordA2aTaskState({
        contextKey: conversation.contextKey,
        grantId: call.grantId,
        peerTaskId: exchange.taskStoredId,
        state: "rejected",
        now,
      });
      return { refusal: refusalMessage(call, "duplicate_message", exchange.contextId) };
    }
    if (outcome.state.status === "refused" || outcome.state.status === "failed") {
      // The ingress touches a task row before delivery, so a late refusal or
      // failure after that touch would leave a newly minted row `working` with
      // nobody holding its id. Settle that row when it was created, and write
      // nothing when the refusal happened before the touch.
      await settleOrphanedTask(outcome.state.status === "failed" ? "failed" : "rejected");
      log.info(
        `evt=a2a_refused stage=open_ingress reason=${outcome.state.reason}` +
          ` link=${a2aOpenVisitorIdHandle(exchange.taskStoredId)}`,
      );
      throw new sdk.TaskNotFoundError({ message: A2A_OPEN_UNKNOWN_MESSAGE });
    }
    await touchA2aTask({
      contextKey: conversation.contextKey,
      grantId: call.grantId,
      peerTaskId: exchange.taskStoredId,
      initialState: "working",
      now,
    });
    if (mark) {
      await recordA2aTaskReplyMark({
        taskKey: a2aTaskKey(call.grantId, exchange.taskStoredId),
        contextKey: conversation.contextKey,
        replyMark: mark,
        now,
      });
    }
    return {
      task: taskFor({
        taskId: exchange.taskId,
        contextId: exchange.contextId,
        state: getA2aTask(a2aTaskKey(call.grantId, exchange.taskStoredId))?.state ?? "submitted",
      }),
      conversation,
      exchange,
      call,
      ...(mark ? { mark } : {}),
    };
  }

  /**
   * The conversation as the FRAMES must see it: the plaintext in the one field
   * they read it from.
   *
   * The row holds a digest and the reply stream puts `conversation.peerContextId`
   * on every frame's `contextId`. It reads nothing else off this object except
   * `contextKey` and `localSessionKey`, both of which stay exactly as they are,
   * so threading the presented id is a shallow copy here rather than a
   * parameter added to a generator the paired conversations share.
   */
  function conversationForFrames(conversation: A2aContext, contextId: string): A2aContext {
    return { ...conversation, peerContextId: contextId };
  }

  /**
   * The conversation's replies, with the task id a VISITOR holds on each frame.
   *
   * The shared generator is given the DIGEST as its task id, because it keys
   * the store with that same value when it settles the task. So every frame it
   * yields names the task by its stored form, and this puts the plaintext back:
   * on the status update, and on the message inside it when there is one.
   *
   * EXACT MATCH, NOT A BLIND OVERWRITE. A field is rewritten only when it holds
   * the digest this request resolved, so a frame about anything else passes
   * through untouched rather than being stamped with this visitor's id.
   *
   * AND THE PLAYER_ONE ENVELOPE DOES NOT LEAVE BY THIS DOOR (`{a80}`, ruling of
   * 2026-09-21). The shared generator writes one on every reply, for a paired
   * peer that reads it. A stranger's client has no use for most of it and it
   * names internals: the causal chain's id and hop, and the subject digest. It
   * is deleted here, by the key's OWNER (`wire/metadata-key.ts`), which is the
   * same constant the route deletes on the way in, so the two cannot drift;
   * and the generator is untouched. WHO ANSWERED is put back in its place, the
   * author alone (`{a80}`, team-room round, 2026-09-23: a client must be able
   * to show who answered): kind and the published agent's name, which the
   * link's card already shows (`wire/reply-author.ts`).
   *
   * NOR DOES A LINK THAT ONLY WORKS ON THIS INSTANCE (operator, 2026-09-21;
   * `{a80}`'s ruling for this door). An agent names a file in a reply as
   * `workspace://<id>/<path>`, which to a stranger is a workspace id and a path:
   * internals, and a link that opens nothing. A public link never carries files,
   * so every such link leaves as the file's plain name with `(not sent)`, by the
   * rewrite's ONE owner (`files/workspace-links-crossing.ts`, a leaf: pure text,
   * so this route's module graph gains nothing by it). Here and not in the
   * generator, for the same reason as the envelope: the paired route offers the
   * files and says which were sent, and this one never makes a set at all.
   */
  async function* framesForVisitor(params: {
    conversation: A2aContext;
    contextId: string;
    taskId: string;
    taskStoredId: string;
    call: A2aOpenAuthorizedCall;
    sinceEntryId?: string;
    /** Stop watching after this long and leave the task un-terminal. */
    deadlineMs?: number;
  }): AsyncGenerator<StreamResponse, void, undefined> {
    const streamDeadlineMs =
      deps.replyWatchDeps?.deadlineMs === undefined
        ? params.call.open.caps.streamDeadlineMs
        : Math.min(deps.replyWatchDeps.deadlineMs, params.call.open.caps.streamDeadlineMs);
    const effectiveDeadlineMs =
      params.deadlineMs === undefined ? streamDeadlineMs : Math.min(params.deadlineMs, streamDeadlineMs);
    const watchDeps: A2aReplyWatchDeps = { ...deps.replyWatchDeps, deadlineMs: effectiveDeadlineMs };
    const frames = streamA2aConversationReplies({
      conversation: conversationForFrames(params.conversation, params.contextId),
      // THE DIGEST. See this file's header for what the plaintext does here.
      peerTaskId: params.taskStoredId,
      grantId: params.call.grantId,
      publishedAgentName: params.call.publishedAgentName,
      ...(params.sinceEntryId ? { sinceEntryId: params.sinceEntryId } : {}),
      deps: {
        sdk,
        project,
        now,
        // EVERY VISITOR'S MESSAGE STARTS A FRESH CAUSAL CHAIN (operator ruling,
        // 2026-09-20: "a conversation with a person is never ended by the
        // causal-hop bound"). The shared generator charges the conversation's
        // DURABLE chain one hop for each turn whose reply crosses, and on the
        // paired wire only a person's send resets that count. Here the sender
        // IS a person and no envelope ever arrives to say so, so the count
        // climbed one a turn until the hundred-and-first reply of a long chat
        // was refused `hop_limit_exceeded`, and every reply after it. So this
        // door hands the generator its own answer: hop one of a chain of this
        // turn's own, and the row is never written. Nothing is lost by it. The
        // chain exists to ride the Player One envelope, and the envelope is deleted
        // from every frame below before it leaves.
        advanceChain: async () => ({ ok: true, chain: { id: randomUUID(), hop: 1 } }),
        ...(deps.watchReplies ? { watchReplies: deps.watchReplies } : {}),
        ...(watchDeps ? { watchDeps } : {}),
      },
    });
    for await (const frame of frames) {
      const json = sdk.StreamResponse.toJSON(frame) as {
        statusUpdate?: {
          taskId?: unknown;
          status?: {
            message?: { taskId?: unknown; metadata?: Record<string, unknown>; parts?: Array<{ text?: unknown }> };
          };
        };
      };
      const update = json.statusUpdate;
      if (update?.taskId === params.taskStoredId) {
        update.taskId = params.taskId;
      }
      const message = update?.status?.message;
      if (message?.taskId === params.taskStoredId) {
        message.taskId = params.taskId;
      }
      for (const part of Array.isArray(message?.parts) ? message.parts : []) {
        if (typeof part?.text === "string") {
          part.text = rewriteA2aWorkspaceLinksForCrossing(part.text, () => false);
        }
      }
      if (message) {
        // The envelope the generator wrote goes; who answered stays, as the
        // author alone (`wire/reply-author.ts`).
        const kept = message.metadata && typeof message.metadata === "object" ? { ...message.metadata } : {};
        deleteA2aEnvelopeBags(kept);
        message.metadata = { ...kept, ...writeA2aReplyAuthorMetadata(params.call.publishedAgentName) };
      }
      yield sdk.StreamResponse.fromJSON(json);
    }
  }

  /**
   * A plain `SendMessage`: wait for the agent's answer inside the request, up
   * to the ceiling, and give it back as the agent's `Message`.
   *
   * THE SAME REPLY SOURCE THE STREAM USES, drained here instead of by the
   * caller, so nothing is decided twice: the projection, the visitor's ids on
   * the frames, the envelope strip, and the SETTLE. When the turn finishes in
   * time the task is settled on its true row by the generator, exactly as a
   * stream would have settled it, and a later `GetTask` says so.
   *
   * IT SPENDS NOTHING A STREAM WOULD NOT HAVE. The acceptance point was passed
   * once, in `deliver`, before this began.
   *
   * AT THE CEILING the watch ends ITSELF (the reply source's own `deadlineMs`)
   * and leaves the task un-terminal ON PURPOSE, and the caller gets the working
   * task it would have got with `returnImmediately`. Its answer is read by
   * subscribing, which replays from the mark this message left. NOTHING settles
   * that task until somebody subscribes, and that is deliberate: a finished task
   * is answered with one frame and no replay, so settling it behind the
   * caller's back would make the reply unreadable.
   *
   * A turn that ended with no words, or did not end well, answers the task in
   * its terminal state rather than an empty message.
   */
  async function answerInsideTheRequest(delivery: Exclude<Delivery, { refusal: Message }>): Promise<Message | Task> {
    const { conversation, exchange, call, mark } = delivery;
    const said: unknown[] = [];
    for await (const frame of framesForVisitor({
      conversation,
      contextId: exchange.contextId,
      taskId: exchange.taskId,
      taskStoredId: exchange.taskStoredId,
      call,
      deadlineMs: deps.blockingSendCeilingMs ?? A2A_OPEN_BLOCKING_SEND_CEILING_MS,
      ...(mark ? { sinceEntryId: mark } : {}),
    })) {
      const update = (
        sdk.StreamResponse.toJSON(frame) as {
          statusUpdate?: { status?: { state?: unknown; message?: { parts?: unknown[] } } };
        }
      ).statusUpdate;
      said.push(...(update?.status?.message?.parts ?? []));
    }
    const state = getA2aTask(a2aTaskKey(call.grantId, exchange.taskStoredId))?.state ?? "working";
    if (state === "completed" && said.length > 0) {
      return sdk.Message.fromJSON({
        messageId: randomUUID(),
        role: "ROLE_AGENT",
        contextId: exchange.contextId,
        taskId: exchange.taskId,
        parts: said,
        metadata: writeA2aReplyAuthorMetadata(call.publishedAgentName),
      });
    }
    return taskFor({ taskId: exchange.taskId, contextId: exchange.contextId, state });
  }

  /**
   * One of this address's stream slots, or the plain `Message` that says why not.
   *
   * ASKED BEFORE ANY ID IS LOOKED AT, like the flood guard's other half, so the
   * answer at the cap is the same for a real id and an invented one. The slot
   * is released when the generator ends, however it ends: the route breaks out
   * of its loop when the socket closes, which returns the generator and runs
   * the `finally`.
   */
  function holdStream(call: A2aOpenAuthorizedCall): { release: () => void } | { refusal: StreamResponse } {
    const release = call.flood.holdStream(call.open.caps.concurrentStreamsPerAddress, {
      publicationId: call.open.publicationId,
      limit: call.open.caps.concurrentStreams,
    });
    return release
      ? { release }
      : {
          refusal: sdk.StreamResponse.fromJSON({
            message: sdk.Message.toJSON(refusalMessage(call, "too_many_streams")),
          }),
        };
  }

  async function* resubscribed(
    call: A2aOpenAuthorizedCall,
    presentedId: string,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    const { row, conversation, contextId, taskStoredId } = resolveTask(call, presentedId);
    // The state first, which is the SDK's stream contract. Both ids are the
    // caller's own, threaded through: the row cannot supply either.
    yield sdk.StreamResponse.fromJSON({
      task: sdk.Task.toJSON(taskFor({ taskId: presentedId, contextId, state: row.state })),
    });
    if (isTerminalA2aTaskState(row.state)) {
      // A finished task is answered by the frame above and nothing more.
      // Without this the watch finds no turn in flight, waits out its start
      // grace and settles the task `completed`, overwriting a `canceled`
      // state that `cancelTask` deliberately left alone.
      return;
    }
    yield* framesForVisitor({
      conversation,
      contextId,
      taskId: presentedId,
      taskStoredId,
      call,
      ...(row.replyMark ? { sinceEntryId: row.replyMark } : {}),
    });
  }

  const handler: A2ARequestHandler = {
    async getAgentCard(): Promise<AgentCard> {
      return deps.card();
    },

    async getAuthenticatedExtendedAgentCard(): Promise<AgentCard> {
      throw new sdk.UnsupportedOperationError({ message: "this endpoint serves one card" });
    },

    async sendMessage(params, context): Promise<Message | Task> {
      const delivery = await deliver(params, context);
      if ("refusal" in delivery) {
        return delivery.refusal;
      }
      if (params.configuration?.returnImmediately) {
        // The caller asked not to wait, in the specification's own field.
        return delivery.task;
      }
      // A wait inside the request holds a transcript watch exactly as a stream
      // does, so it takes one of the address's stream slots. With none free the
      // message has still been TAKEN: the caller gets the working task, as if
      // it had asked not to wait, rather than a refusal for something it never
      // asked for.
      const release = delivery.call.flood.holdStream(delivery.call.open.caps.concurrentStreamsPerAddress, {
        publicationId: delivery.call.open.publicationId,
        limit: delivery.call.open.caps.concurrentStreams,
      });
      if (!release) {
        return delivery.task;
      }
      try {
        return await answerInsideTheRequest(delivery);
      } finally {
        release();
      }
    },

    sendMessageStream(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      return (async function* stream() {
        const held = holdStream(requireCall(context));
        if ("refusal" in held) {
          yield held.refusal;
          return;
        }
        try {
          const delivery = await deliver(params, context);
          if ("refusal" in delivery) {
            // A stream of one `Message` is a whole A2A answer: the client
            // shows it and the stream ends.
            yield sdk.StreamResponse.fromJSON({ message: sdk.Message.toJSON(delivery.refusal) });
            return;
          }
          const { task, conversation, exchange, call, mark } = delivery;
          yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });
          yield* framesForVisitor({
            conversation,
            contextId: exchange.contextId,
            taskId: exchange.taskId,
            taskStoredId: exchange.taskStoredId,
            call,
            ...(mark ? { sinceEntryId: mark } : {}),
          });
        } finally {
          held.release();
        }
      })();
    },

    async getTask(params, context): Promise<Task> {
      const call = requireCall(context);
      const { row, contextId } = resolveTask(call, params.id);
      // BOTH IDS ARE THE CALLER'S OWN, not the row's: the row holds digests.
      // The conversation half came out of the task id the caller presented and
      // was verified against the row above, so this is an echo of something
      // they already held rather than a disclosure.
      return taskFor({ taskId: params.id, contextId, state: row.state });
    },

    async cancelTask(params, context): Promise<Task> {
      const call = requireCall(context);
      const { row, conversation, taskStoredId, contextId } = resolveTask(call, params.id);
      if (isTerminalA2aTaskState(row.state)) {
        // A TASK THAT HAS ALREADY FINISHED STOPS NOTHING. The hook is per
        // SESSION rather than per task, so cancelling a settled task would
        // abort whatever turn is running in that chat now -- which, for a
        // visitor who finished one question and asked another, is the second
        // one.
        return taskFor({ taskId: params.id, contextId, state: row.state });
      }
      const updated =
        (await markA2aTaskCancelRequested({
          taskKey: a2aTaskKey(call.grantId, taskStoredId),
          contextKey: row.contextKey,
          now,
        })) ?? row;
      if (deps.stopLocalTurn) {
        const stopped = deps.stopLocalTurn(conversation.localSessionKey);
        log.info(
          `evt=a2a_open_cancel_requested link=${a2aOpenVisitorIdHandle(taskStoredId)} stoppedLocalTurn=${stopped}`,
        );
      }
      return taskFor({ taskId: params.id, contextId, state: updated.state });
    },

    resubscribe(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      return (async function* stream() {
        const call = requireCall(context);
        const held = holdStream(call);
        if ("refusal" in held) {
          yield held.refusal;
          return;
        }
        try {
          yield* resubscribed(call, params.id);
        } finally {
          held.release();
        }
      })();
    },

    async listTasks() {
      // §3.1.4's own reason: an anonymous caller has no set of tasks that are
      // "visible to the authenticated client", because there is no client.
      throw new sdk.UnsupportedOperationError({ message: "this endpoint does not enumerate tasks" });
    },

    async createTaskPushNotificationConfig() {
      throw new sdk.PushNotificationNotSupportedError({ message: "this endpoint does not push" });
    },

    async getTaskPushNotificationConfig() {
      throw new sdk.PushNotificationNotSupportedError({ message: "this endpoint does not push" });
    },

    async listTaskPushNotificationConfigs() {
      throw new sdk.PushNotificationNotSupportedError({ message: "this endpoint does not push" });
    },

    async deleteTaskPushNotificationConfig() {
      throw new sdk.PushNotificationNotSupportedError({ message: "this endpoint does not push" });
    },
  };

  return handler;
}
