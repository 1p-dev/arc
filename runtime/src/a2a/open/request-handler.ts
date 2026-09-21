/**
 * `A2ARequestHandler` for the OPEN endpoint: the one a stranger reaches.
 *
 * WHY THIS IS NOT `transport/server-handler.ts` WITH A FLAG. Three reasons, and
 * each of them is a place where the paired handler does exactly the right thing
 * for a peer somebody approved and exactly the wrong thing for a stranger.
 *
 *   1  it reads the Easy envelope (`readEasyWireEnvelope` at its delivery), and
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
 * AND NO REFUSAL SPENDS WHAT A SUCCESS WOULD NOT. Every decision below is taken
 * BEFORE anything durable, counted or timed happens, and nothing on this path
 * asks the per-grant budget at all -- deliberately, because a grant-shaped cap
 * on a grant shared by the whole internet is a cap on the internet (the chunk B
 * re-review's R5). The caps that belong here are per conversation, per vouched
 * address and per publication, they are chunk C's, and the place they go is
 * marked. What this file owes them is the ORDER: the lesson of the section 02
 * review's E1 is that a refusal placed above a sliding window that spends a
 * slot turns that window into a free oracle, so the acceptance point is one
 * place and it is after every refusal.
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

import type { AgentCard, Message, SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";

import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { TeamChatRemoteAuthor } from "../../sessions/team-chat.js";
import { a2aContextKey, a2aTaskKey } from "../conversation/correlation.js";
import { markA2aConversationLeaf } from "../conversation/reply-source.js";
import type { A2aReplyWatchDeps } from "../conversation/reply-source.js";
import { isTerminalA2aTaskState, type A2aPublicTaskState } from "../conversation/task-state.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { projectForPeer as realProjectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { findA2aContext } from "../store/contexts.js";
import { getA2aTask, markA2aTaskCancelRequested, recordA2aTaskReplyMark, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { findA2aConversationForTask } from "../transport/hosted-task.js";
import { streamA2aConversationReplies, type A2aReplyWatcher } from "../transport/reply-stream.js";
import {
  A2A_SDK_TASK_STATE_UNSPECIFIED,
  a2aSdkPartsText,
  a2aSdkTaskStateName,
} from "../transport/sdk-mapping.js";
import type { A2aSdk } from "../transport/sdk-load.js";
import { A2A_EASY_METADATA_KEY } from "../wire/metadata-key.js";
import type { A2aOpenPublication } from "./types.js";
import {
  a2aOpenVisitorIdHandle,
  mintA2aOpenTaskId,
  mintA2aOpenVisitorId,
  readA2aOpenTaskId,
  storedA2aOpenVisitorId,
} from "./visitor-ids.js";

const log = createSubsystemLogger("a2a-open");

/** The key the open route stamps its admitted call under. Ours, not the SDK's. */
export const A2A_OPEN_CALL_STATE_KEY = "easy.a2a.open.call";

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
  /** The open row, which carries the caps chunk C enforces and the tool switch. */
  open: A2aOpenPublication;
};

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
  conversation: A2aContext;
  /** The PLAINTEXT, for the answer and the frames. Never off the row. */
  contextId: string;
  taskId: string;
  /** The digest, for the key and the log. */
  taskStoredId: string;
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
  async function resolveExchange(call: A2aOpenAuthorizedCall, message: Message): Promise<ResolvedExchange> {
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
      const contextId = mintA2aOpenVisitorId();
      const opened = await deps.admitContext?.({
        call: { grantId: call.grantId, localAgentId: call.localAgentId },
        peerContextId: contextId.storedId,
      });
      if (!opened) {
        // Fails closed, and says the same word as everything else: an instance
        // whose native side is not wired refuses rather than half-admitting.
        throw refuseUnknown("admit", contextId.storedId);
      }
      const task = mintA2aOpenTaskId(contextId.id);
      return { conversation: opened, contextId: contextId.id, taskId: task.id, taskStoredId: task.storedId };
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
      return { conversation, contextId: presentedContextId, taskId: task.id, taskStoredId: task.storedId };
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
    return { conversation, contextId: presentedContextId, taskId: presentedTaskId, taskStoredId: named.taskStoredId };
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
   * Take the visitor's message, once everything about it has been decided.
   *
   * THE ACCEPTANCE POINT IS HERE AND NOWHERE ELSE. Everything above refuses
   * without writing, counting or waiting; everything below is the cost of an
   * accepted message. Chunk C's per-conversation, per-address and
   * per-publication caps go immediately before this line, so that no refusal
   * spends a bucket a successful call would not have.
   */
  async function deliver(
    params: SendMessageRequest,
    context: ServerCallContext,
  ): Promise<{ task: Task; exchange: ResolvedExchange; call: A2aOpenAuthorizedCall; mark?: string }> {
    const call = requireCall(context);
    const message: Message | undefined = params.message;
    if (!message) {
      throw new sdk.RequestMalformedError({ message: "a message is required" });
    }
    const exchange = await resolveExchange(call, message);

    // The mark comes BEFORE the delivery, so everything the agent writes in
    // answer is new and this instance's own earlier history is never walked.
    const mark = (deps.markLeaf ?? markA2aConversationLeaf)(exchange.conversation.localSessionKey);

    const outcome = await receive(
      {
        grantId: call.grantId,
        // BUILT BY THE SERVER, FROM THE PUBLICATION. The ingress, given this,
        // never asks the envelope who said it -- which is the second of the two
        // defences, the first being that the route already deleted the envelope
        // from the body.
        author: call.author,
        event: {
          kind: "message",
          peerMessageId: message.messageId,
          // THE DIGEST, because that is what the row is keyed by.
          peerContextId: exchange.conversation.peerContextId,
          peerTaskId: exchange.taskStoredId,
          text: a2aSdkPartsText(message.parts),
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
    if (outcome.state.status === "refused" || outcome.state.status === "failed") {
      // NO TASK ROW AND NO MARK ON A REFUSAL, and the same word as every other
      // refusal on this surface: an ingress reason is an operator fact, and
      // telling a stranger which of them fired is telling them their id was
      // real. A refused FIRST message has still opened its conversation, above,
      // exactly as an accepted one would have: that is the same spend on both
      // branches, which is the property, and it is not "nothing durable".
      log.info(
        `evt=a2a_refused stage=open_ingress reason=${outcome.state.reason}` +
          ` link=${a2aOpenVisitorIdHandle(exchange.taskStoredId)}`,
      );
      throw new sdk.TaskNotFoundError({ message: A2A_OPEN_UNKNOWN_MESSAGE });
    }
    await touchA2aTask({
      contextKey: exchange.conversation.contextKey,
      grantId: call.grantId,
      peerTaskId: exchange.taskStoredId,
      initialState: "working",
      now,
    });
    if (mark) {
      await recordA2aTaskReplyMark({
        taskKey: a2aTaskKey(call.grantId, exchange.taskStoredId),
        contextKey: exchange.conversation.contextKey,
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
   * AND THE EASY ENVELOPE DOES NOT LEAVE BY THIS DOOR (`{a80}`, ruling of
   * 2026-09-21). The shared generator writes one on every reply, for a paired
   * peer that reads it. A stranger's client has no use for it and it names
   * internals: the causal chain's id and hop, and the agent's published name as
   * an "author". The open card does not advertise the extension, so nothing is
   * being withheld that was offered. It is deleted here, by the key's OWNER
   * (`wire/metadata-key.ts`), which is the same constant the route deletes on
   * the way in, so the two cannot drift; and the generator is untouched.
   */
  async function* framesForVisitor(params: {
    conversation: A2aContext;
    contextId: string;
    taskId: string;
    taskStoredId: string;
    call: A2aOpenAuthorizedCall;
    sinceEntryId?: string;
  }): AsyncGenerator<StreamResponse, void, undefined> {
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
        ...(deps.watchReplies ? { watchReplies: deps.watchReplies } : {}),
        ...(deps.replyWatchDeps ? { watchDeps: deps.replyWatchDeps } : {}),
      },
    });
    for await (const frame of frames) {
      const json = sdk.StreamResponse.toJSON(frame) as {
        statusUpdate?: {
          taskId?: unknown;
          status?: { message?: { taskId?: unknown; metadata?: Record<string, unknown> } };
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
      if (message?.metadata && typeof message.metadata === "object") {
        delete message.metadata[A2A_EASY_METADATA_KEY];
        if (Object.keys(message.metadata).length === 0) {
          // An empty bag is not a fact worth sending, and leaving `{}` behind
          // would tell a careful reader that something had been removed.
          delete message.metadata;
        }
      }
      yield sdk.StreamResponse.fromJSON(json);
    }
  }

  const handler: A2ARequestHandler = {
    async getAgentCard(): Promise<AgentCard> {
      return deps.card();
    },

    async getAuthenticatedExtendedAgentCard(): Promise<AgentCard> {
      throw new sdk.UnsupportedOperationError({ message: "this endpoint serves one card" });
    },

    async sendMessage(params, context): Promise<Message | Task> {
      return (await deliver(params, context)).task;
    },

    sendMessageStream(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      return (async function* stream() {
        const { task, exchange, call, mark } = await deliver(params, context);
        yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });
        yield* framesForVisitor({
          conversation: exchange.conversation,
          contextId: exchange.contextId,
          taskId: exchange.taskId,
          taskStoredId: exchange.taskStoredId,
          call,
          ...(mark ? { sinceEntryId: mark } : {}),
        });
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
        const { row, conversation, contextId, taskStoredId } = resolveTask(call, params.id);
        // The state first, which is the SDK's stream contract. Both ids are the
        // caller's own, threaded through: the row cannot supply either.
        yield sdk.StreamResponse.fromJSON({
          task: sdk.Task.toJSON(taskFor({ taskId: params.id, contextId, state: row.state })),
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
          taskId: params.id,
          taskStoredId,
          call,
          ...(row.replyMark ? { sinceEntryId: row.replyMark } : {}),
        });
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
