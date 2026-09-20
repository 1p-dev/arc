/**
 * `A2ARequestHandler` over Easy's ingress, its conversation rows and its
 * projection. The half of the protocol that arrives.
 *
 * WHY NOT `DefaultRequestHandler`. The SDK's own handler is built around an
 * `AgentExecutor` that runs inside the request and publishes events on a bus,
 * backed by a `TaskStore` that keeps whole `Task` objects with their history.
 * Easy's inbound model is neither: an accepted message goes onto the durable
 * session-input queue and the agent's answer arrives later through a different
 * path, and `docs/conversations.md` forbids relying on an in-memory SDK task
 * store or replaying a transcript on every request. `a2a_tasks` holds a state
 * and a sequence mark and deliberately holds no transcript, which is a
 * `TaskStore` this instance could not honestly implement. `JsonRpcTransportHandler`
 * takes any `A2ARequestHandler`, so the SDK keeps the framing, the parameter
 * parsing, the serialisation and the error mapping, and Easy keeps the handler.
 *
 * EVERY OUTBOUND SURFACE GOES THROUGH `projectForPeer`. Four of them --
 * `sendMessage`, `sendMessageStream`, `getTask`, `cancelTask` -- and one
 * subscription, `resubscribe`. A task state reaches a peer only by coming back
 * out of the projection, so a state the projection stops stops here too;
 * `server-handler.projection.test.ts` enumerates this object's own method names
 * and fails when one of them answers without the projection having been asked.
 *
 * WHAT IS REFUSED RATHER THAN BUILT. `listTasks`, the four push-notification
 * configuration methods and the extended agent card. None of them is advertised
 * on the card, and advertising what is not built is a promise a peer acts on.
 * They refuse with the SDK's unsupported-operation error rather than answering
 * emptily, because an empty list reads as "you have no tasks".
 *
 * WHAT ONE GRANT MAY SPEND. A human approved this peer to talk to an agent,
 * which is not approval to spend the host's model budget, storage and open
 * streams without bound. `grant-budget.ts` holds the four numbers and where
 * each came from; this module asks it at the three places work is accepted --
 * a new conversation, a turn, a stream -- and answers `grant_budget_exceeded`,
 * which is the one refusal on this surface a peer can act on by waiting.
 *
 * A PEER-SUPPLIED `contextId` IS ECHOED, NEVER TRUSTED. Continuity comes from
 * `findA2aContext(grantId, peerContextId)` -- this instance's own row, keyed by
 * the grant -- and an id with no row is refused rather than admitted. A peer
 * that restarted and reused an id therefore continues OUR conversation, and a
 * peer that invented one gets nothing.
 *
 * REUSE. `receiveA2aPeerMessage` (the ingress), `findA2aContext` /
 * `getA2aTask` / `touchA2aTask` / `markA2aTaskCancelRequested` (the stores),
 * `projectForPeer` (the projection), `a2aTaskKey` (the key grammar),
 * `sdk-mapping.ts` for the vocabulary and `refusals.ts` for the tokens. New
 * mechanism count: zero.
 */

import { randomUUID } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { AgentCard, Message, SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { a2aTaskKey, isKeyableSegment, parseA2aContextKey } from "../conversation/correlation.js";
import type { A2aExchangeRefusal } from "../conversation/native-state.js";
import { isTerminalA2aTaskState, type A2aPublicTaskState } from "../conversation/task-state.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { markA2aConversationLeaf } from "../conversation/reply-source.js";
import type { A2aReplyWatchDeps } from "../conversation/reply-source.js";
import { streamA2aConversationReplies, type A2aReplyWatcher } from "./reply-stream.js";
import { projectForPeer as realProjectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { advanceA2aContextChain, findA2aContext, getA2aContext, listA2aContextsForGrant } from "../store/contexts.js";
import type { A2aHopAdvance } from "../conversation/hop-guard.js";
import { admitA2aGrantConversation, admitA2aGrantTurn, openA2aGrantStream } from "./grant-budget.js";
import { getA2aTask, markA2aTaskCancelRequested, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { readEasyWireEnvelope } from "../wire/envelope.js";
import { a2aExchangeRefusalToken, logA2aRefusal } from "./refusals.js";
import { A2A_SDK_TASK_STATE_UNSPECIFIED, a2aSdkPartsText, a2aSdkTaskStateName, mapA2aSdkTaskStateName } from "./sdk-mapping.js";
import type { A2aSdk } from "./sdk-load.js";

const log = createSubsystemLogger("a2a-protocol");

/** The key the route stamps the authenticated caller under. Ours, not the SDK's. */
export const A2A_CALL_STATE_KEY = "easy.a2a.call";

/** What the route proved before the SDK saw the body. */
export type A2aAuthorizedCall = {
  grantId: string;
  /** The local agent the grant executes. Derived from the grant, never the body. */
  localAgentId: string;
  /** The publication's display name, for the envelope's degrade path. */
  publishedAgentName: string;
  peerId: string;
};

export function readA2aAuthorizedCall(context: ServerCallContext): A2aAuthorizedCall | null {
  const value = context.state.get(A2A_CALL_STATE_KEY);
  return value && typeof value === "object" ? (value as A2aAuthorizedCall) : null;
}

/**
 * A refusal a peer receives as a JSON-RPC error.
 *
 * Built against the SDK's unsupported-operation error because A2A has no member
 * for "that conversation is not one I know"; the machine-readable cause travels
 * in `ErrorInfo.metadata`, which is the one place the spec leaves for it. The
 * operator-facing sentence is logged, never returned.
 */
export function a2aHandlerRefusal(sdk: A2aSdk, params: { reason: string; stage: string; detail?: string }): Error {
  logA2aRefusal({
    stage: params.stage,
    reason: params.reason,
    ...(params.detail ? { detail: params.detail } : {}),
  });
  return new sdk.UnsupportedOperationError({
    message: params.reason,
    metadata: { easyReason: params.reason },
  });
}

export type A2aServerHandlerDeps = {
  sdk: A2aSdk;
  card: (agentId: string) => AgentCard;
  /**
   * Admit a peer's FIRST message to a published agent.
   *
   * ABSENT BY DEFAULT, AND ON PURPOSE. Admission has to choose which local chat
   * a new conversation lands in, which is the native side's decision and not
   * this module's; with no admitter an unknown context is refused, which is
   * what `docs/conversations.md` requires of the return path anyway. The lane
   * that owns the native side passes one here in the same edit that binds the
   * transport.
   */
  admitContext?: (params: {
    call: A2aAuthorizedCall;
    peerContextId: string;
  }) => Promise<A2aContext | null>;
  receiveMessage?: typeof receiveA2aPeerMessage;
  /**
   * How many conversations this grant already has open, for the per-grant
   * bound. The store's own answer by default; injected so a handler test can
   * drive the bound without opening sixty-four chats.
   */
  countOpenConversations?: (grantId: string) => number;
  projectForPeer?: (item: A2aProjectable) => A2aPublicPart[] | null;
  /**
   * What the conversation's agent says while the stream is open.
   *
   * Injected so a test drives the stream without a transcript, and defaulted to
   * the real watcher so a production route needs no wiring for the reply path:
   * an answer that came back only when somebody remembered to pass a dependency
   * is an answer that does not come back.
   */
  watchReplies?: A2aReplyWatcher;
  replyWatchDeps?: A2aReplyWatchDeps;
  /** The transcript mark taken before a message is admitted. Injected for tests. */
  markLeaf?: (localSessionKey: string) => string | undefined;
  /**
   * Stop the turn running in a hosted conversation's chat. Answers whether one
   * was running.
   *
   * INJECTED, BECAUSE THE ABORT LIVES ON THE OTHER SIDE OF A GRAPH BOUNDARY.
   * The only thing that can stop a turn is the embedded runner, and importing
   * it here would drag the whole agent execution graph into every process that
   * merely answers A2A -- which is what `plugin-graph-budget` measures. So the
   * gateway passes it in where the route is registered, the same way admission
   * arrives. With no hook the cancel is still RECORDED, which is the honest
   * degradation: the peer is told the request was taken and the state column
   * keeps saying what the task is actually doing.
   */
  stopLocalTurn?: (localSessionKey: string) => boolean;
  now?: () => number;
};

/**
 * The methods that answer with something a peer can see, and the methods that
 * refuse. Every member of `A2ARequestHandler` is in exactly one list, which is
 * what the projection enumeration test asserts.
 */
export const A2A_PROJECTING_HANDLER_METHODS = [
  "sendMessage",
  "sendMessageStream",
  "getTask",
  "cancelTask",
  "resubscribe",
] as const;

export const A2A_REFUSING_HANDLER_METHODS = [
  "getAuthenticatedExtendedAgentCard",
  "listTasks",
  "createTaskPushNotificationConfig",
  "getTaskPushNotificationConfig",
  "listTaskPushNotificationConfigs",
  "deleteTaskPushNotificationConfig",
] as const;

/** Conversations this grant still holds open, which is what the bound counts. */
function countOpenA2aConversations(grantId: string): number {
  return listA2aContextsForGrant(grantId).filter((context) => context.state === "active").length;
}

/**
 * The HOSTED conversation a task belongs to, when it is still one a peer may act on.
 *
 * `role === "server"` IS THE LOAD-BEARING HALF, and leaving it out was a real
 * hole rather than a tidiness point. A task row is not necessarily hosted: the
 * importer writes one for its OWN client-role conversation under the IMPORT
 * grant (`conversation/outbound.ts`, `touchA2aTask`), with the host's chosen
 * task id and the operator's own chat as `localSessionKey`. And
 * `authorizeReturnToOurImport` is exactly the arm that hands a host calling
 * back that import grant. Without this check, a host could name the importer's
 * own task id and reach two things it must never reach: `cancelTask` would
 * abort the run in the OPERATOR's chat, and `resubscribe` would stream that
 * chat's tail back through the projection.
 *
 * It is latent at the time of writing for one reason and one only:
 * `authorizeA2aRequest` has a single caller (`http/protocol-route.ts`) and it
 * passes no `peerContextId`, so the return arm always denies
 * `cannot_open_context`. Section 02 chunk C part 2 is the lane that threads a
 * context id to that call, which is the moment this stops being latent. Found
 * by the independent review of part 1 (K2).
 */
function findA2aConversationForTask(contextKey: string): A2aContext | null {
  const context = getA2aContext(contextKey);
  return context && context.state === "active" && context.role === "server" ? context : null;
}

/**
 * The chain a RECONNECT rides, which is the one already spent.
 *
 * A HOP IS A CAUSAL STEP, NOT A DELIVERY. Charging again for the same answer
 * arriving by a second route would let a flaky network shorten a conversation's
 * life, which is the ratchet the chunk B review found on the hosting side (F1)
 * coming back through another door. So a resubscribe takes the conversation's
 * current chain as it stands and advances nothing. A conversation with no chain
 * yet has had no reply cross, so the first one still costs a hop.
 *
 * WHAT THAT UNDER-COUNTS, stated rather than left to be discovered. A stream
 * that dropped before any row went out never spent the turn's hop, and a
 * reattach will not spend it either, so a peer that takes every reply by
 * `message/send` plus `tasks/resubscribe` ratchets the host's half of the chain
 * once per ROUND TRIP rather than once per causal step. The bound still holds
 * -- the importer advances on each of its own sends through
 * `takeA2aOutboundHop` -- and against F7 (the inbound chain is the sender's
 * assertion anyway) the delta is small. Raised by the independent review (K11).
 */
async function reattachChain(contextKey: string): Promise<A2aHopAdvance> {
  const chain = getA2aContext(contextKey)?.chain;
  return chain ? { ok: true, chain } : await advanceA2aContextChain(contextKey);
}

export function createEasyA2aRequestHandler(deps: A2aServerHandlerDeps): A2ARequestHandler {
  const sdk = deps.sdk;
  const now = deps.now ?? Date.now;
  const project = deps.projectForPeer ?? realProjectForPeer;
  const receive = deps.receiveMessage ?? receiveA2aPeerMessage;

  function requireCall(context: ServerCallContext): A2aAuthorizedCall {
    const call = readA2aAuthorizedCall(context);
    if (!call) {
      // The route stamps this before the SDK is handed the body, so its absence
      // is a wiring fault in this process, not something a peer can cause.
      throw new Error("a2a: the request handler was reached without an authorized call");
    }
    return call;
  }

  function refuse(reason: string, stage: string, detail?: string): Error {
    return a2aHandlerRefusal(sdk, { reason, stage, ...(detail ? { detail } : {}) });
  }

  function refuseExchange(reason: A2aExchangeRefusal, stage: string, detail?: string): Error {
    return refuse(a2aExchangeRefusalToken(reason), stage, detail ?? reason);
  }

  /**
   * A task state as a peer may see it.
   *
   * Through the projection, not around it: `projectForPeer` answers null for a
   * state that may not cross, and this returns the SDK's "unspecified" for that
   * rather than the state itself. Telling a peer `unknown` about its own task
   * is noise that reads as information.
   */
  function projectedStateName(state: A2aPublicTaskState): string {
    const parts = project({ kind: "task_state", state });
    if (!parts?.length) {
      return A2A_SDK_TASK_STATE_UNSPECIFIED;
    }
    const first = parts[0];
    const crossed = first && first.kind === "text" ? first.text : undefined;
    return (crossed ? a2aSdkTaskStateName(crossed as A2aPublicTaskState) : null) ?? A2A_SDK_TASK_STATE_UNSPECIFIED;
  }

  /** The task row as an A2A task. No history and no artifacts ever leave here. */
  function taskFor(params: { peerTaskId: string; peerContextId: string; state: A2aPublicTaskState }): Task {
    return sdk.Task.fromJSON({
      id: params.peerTaskId,
      contextId: params.peerContextId,
      status: { state: projectedStateName(params.state), timestamp: new Date(now()).toISOString() },
      artifacts: [],
      history: [],
    });
  }

  /**
   * The peer's own spelling of the context, read back out of the row key.
   *
   * Through the key grammar's own parser rather than a split here: a peer's
   * context id may contain a colon, and only the FIRST one separates the grant.
   */
  function peerContextIdOf(contextKey: string): string {
    return parseA2aContextKey(contextKey)?.peerContextId ?? "";
  }

  function taskStateOf(grantId: string, peerTaskId: string): A2aPublicTaskState {
    return getA2aTask(a2aTaskKey(grantId, peerTaskId))?.state ?? "submitted";
  }

  /** Resolve the conversation this message belongs to, or refuse. */
  async function resolveContext(call: A2aAuthorizedCall, peerContextId: string | undefined): Promise<A2aContext> {
    // A REFUSAL TOKEN, NEVER A THROW. The raw id went straight to
    // `findA2aContext`, which builds the key, which THREW for an empty id, an
    // id holding a control character or -- once the grammar gained a bound --
    // an id longer than a key may be. On `message/stream` that reached the
    // peer as an SSE `stream_failed` frame after the headers had gone out, and
    // the route's own tagged refusal line never ran. The ingress has always
    // asked this question; on the admission path the ingress runs AFTER this
    // function, so the guard sat behind the door it was guarding.
    if (peerContextId !== undefined && !isKeyableSegment(peerContextId)) {
      throw refuse("unknown_context", "resolve_context", "the peer's context id is not one a key may be built from");
    }
    if (peerContextId) {
      const existing = findA2aContext({ grantId: call.grantId, peerContextId });
      if (existing) {
        return existing;
      }
    }
    // A NEW conversation, which is the expensive one: a chat record, a
    // transcript, a catalogue row and a project assignment, all durable. The
    // grant's budget is asked before any of it exists.
    const countOpen = deps.countOpenConversations ?? countOpenA2aConversations;
    const budget = admitA2aGrantConversation({ grantId: call.grantId, openConversations: countOpen(call.grantId) });
    if (!budget.ok) {
      throw refuseExchange("grant_budget_exceeded", "grant_budget", budget.detail);
    }
    const opened = await deps.admitContext?.({ call, peerContextId: peerContextId ?? randomUUID() });
    if (!opened) {
      // FAILS CLOSED, and says the same word whichever of the several causes it
      // was: an unknown id, an id belonging to another grant, or an instance
      // whose native side is not wired. Which one is a log line, not a reply.
      throw refuse(
        "unknown_context",
        "resolve_context",
        peerContextId ? `no conversation for context ${peerContextId}` : "the peer opened a conversation and admission is not wired",
      );
    }
    return opened;
  }

  async function deliver(
    params: SendMessageRequest,
    context: ServerCallContext,
  ): Promise<{ task: Task; conversation: A2aContext; peerTaskId: string; call: A2aAuthorizedCall; mark?: string }> {
    const call = requireCall(context);
    const message: Message | undefined = params.message;
    if (!message) {
      throw new sdk.RequestMalformedError({ message: "a message is required" });
    }
    const conversation = await resolveContext(call, message.contextId || undefined);
    // One accepted turn is one model call on the host, which is the host's
    // money. Asked after the conversation resolves so a refused message leaves
    // nothing behind, and before the ingress so nothing durable is written.
    const turnBudget = admitA2aGrantTurn(call.grantId);
    if (!turnBudget.ok) {
      throw refuseExchange("grant_budget_exceeded", "grant_budget", turnBudget.detail);
    }
    // The mark comes BEFORE the delivery, so everything the agent writes in
    // answer is new and the conversation's existing history -- which is this
    // instance's own and private -- is never walked at all.
    const mark = (deps.markLeaf ?? markA2aConversationLeaf)(conversation.localSessionKey);
    // The server names a new task; a peer continuing one names it. The row is
    // grant-scoped either way, so two peers cannot collide on one id.
    if (message.taskId && !isKeyableSegment(message.taskId)) {
      throw refuse("unknown_context", "resolve_task", "the peer's task id is not one a key may be built from");
    }
    const peerTaskId = message.taskId || randomUUID();
    const outcome = await receive(
      {
        grantId: call.grantId,
        event: {
          kind: "message",
          peerMessageId: message.messageId,
          peerContextId: conversation.peerContextId,
          peerTaskId,
          text: a2aSdkPartsText(message.parts),
          envelope: readEasyWireEnvelope(message.metadata),
        },
        publishedAgentName: call.publishedAgentName,
      },
      { now },
    );
    if (outcome.state.status === "refused" || outcome.state.status === "failed") {
      // NOTHING DURABLE ON A REFUSAL. The row is written only once the ingress
      // has accepted, so a refused message leaves no task behind for a later
      // reader to mistake for work that was started.
      throw refuseExchange(outcome.state.reason, "ingress", outcome.state.detail);
    }
    // Idempotent, and the ingress has usually written it already: a message is
    // evidence the task EXISTS and no evidence that it is working, which is why
    // this touches rather than recording a state.
    await touchA2aTask({
      contextKey: conversation.contextKey,
      grantId: call.grantId,
      peerTaskId,
      initialState: "working",
      now,
    });
    return {
      task: taskFor({ peerTaskId, peerContextId: conversation.peerContextId, state: taskStateOf(call.grantId, peerTaskId) }),
      conversation,
      peerTaskId,
      call,
      ...(mark ? { mark } : {}),
    };
  }

  const handler: A2ARequestHandler = {
    async getAgentCard(): Promise<AgentCard> {
      return deps.card("");
    },

    async getAuthenticatedExtendedAgentCard(): Promise<AgentCard> {
      throw refuse("extended_card_unsupported", "extended_card", "this instance serves one card");
    },

    async sendMessage(params, context): Promise<Message | Task> {
      return (await deliver(params, context)).task;
    },

    sendMessageStream(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      return (async function* stream() {
        // The SDK's stream contract: the first frame is a task or a message.
        const { task, conversation, peerTaskId, call, mark } = await deliver(params, context);
        // A STREAMING SLOT, HELD FOR AS LONG AS THE STREAM IS. Each one polls
        // the chat's transcript every 750 ms for up to ten minutes, so an
        // unbounded number of them is an unbounded number of file reads on the
        // host. Taken after the delivery so a refused message costs no slot,
        // and released in a `finally`, which runs when the consumer breaks out
        // of the `for await` as well as when the generator ends.
        const slot = openA2aGrantStream(call.grantId);
        if (!slot.ok) {
          throw refuseExchange("grant_budget_exceeded", "grant_stream_budget", slot.detail);
        }
        try {
          yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });
          // And then the agent's answer, on this same stream, which is the
          // standard A2A shape and the only one that works for a peer with no
          // inbound endpoint of its own. `reply-stream.ts` carries the
          // reasoning and `conversation/reply-source.ts` decides when the turn
          // has settled.
          yield* streamA2aConversationReplies({
            conversation,
            peerTaskId,
            grantId: call.grantId,
            publishedAgentName: call.publishedAgentName,
            ...(mark ? { sinceEntryId: mark } : {}),
            deps: {
              sdk,
              project,
              now,
              ...(deps.watchReplies ? { watchReplies: deps.watchReplies } : {}),
              ...(deps.replyWatchDeps ? { watchDeps: deps.replyWatchDeps } : {}),
            },
          });
        } finally {
          slot.release();
        }
      })();
    },

    async getTask(params, context): Promise<Task> {
      const call = requireCall(context);
      if (!isKeyableSegment(params.id)) {
        throw new sdk.TaskNotFoundError({ message: "no such task" });
      }
      const row = getA2aTask(a2aTaskKey(call.grantId, params.id));
      if (!row) {
        // Grant-scoped, so a peer asking after another grant's task id is told
        // the same thing as one asking after an id that never existed.
        throw new sdk.TaskNotFoundError({ message: "no such task" });
      }
      return taskFor({ peerTaskId: row.peerTaskId, peerContextId: peerContextIdOf(row.contextKey), state: row.state });
    },

    async cancelTask(params, context): Promise<Task> {
      const call = requireCall(context);
      if (!isKeyableSegment(params.id)) {
        throw new sdk.TaskNotFoundError({ message: "no such task" });
      }
      const taskKey = a2aTaskKey(call.grantId, params.id);
      const row = getA2aTask(taskKey);
      if (!row) {
        throw new sdk.TaskNotFoundError({ message: "no such task" });
      }
      // A TASK THAT HAS ALREADY FINISHED STOPS NOTHING. The hook is per
      // SESSION, not per task, so cancelling a settled task would abort
      // whatever turn happens to be running in that chat now -- which, in a
      // conversation where the peer has completed task A and started task B, is
      // task B. Asked before the request is even recorded: there is nothing to
      // cancel.
      if (isTerminalA2aTaskState(row.state)) {
        return taskFor({ peerTaskId: row.peerTaskId, peerContextId: peerContextIdOf(row.contextKey), state: row.state });
      }
      // A requested cancellation is recorded as a REQUEST. The state column is
      // untouched, because the two facts disagree until the work actually stops
      // and a late completion has to stay visible.
      const updated = (await markA2aTaskCancelRequested(taskKey, now)) ?? row;
      // AND THE WORK ACTUALLY STOPS. Recording the request and letting the turn
      // run to completion would spend this instance's model budget on an answer
      // the peer has said it no longer wants, and `docs/conversations.md` maps
      // cancellation onto "the peer's supported task operation" -- which is
      // only supported if it does something. The conversation's chat is the
      // one place that turn can be running, and the hosted-chat door keeps that
      // chat to this peer's own exchange, so stopping it cannot reach anybody
      // else's work.
      const conversation = findA2aConversationForTask(row.contextKey);
      if (conversation && deps.stopLocalTurn) {
        const stopped = deps.stopLocalTurn(conversation.localSessionKey);
        log.info(
          `evt=a2a_cancel_requested grant=${call.grantId} context=${row.contextKey}` +
            ` task=${row.peerTaskId} stoppedLocalTurn=${stopped}`,
        );
      }
      return taskFor({
        peerTaskId: updated.peerTaskId,
        peerContextId: peerContextIdOf(updated.contextKey),
        state: updated.state,
      });
    },

    resubscribe(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      const self = handler;
      return (async function* stream() {
        // The task's current state first, which is the SDK's stream contract and
        // is grant-scoped: an id this grant has no row for is a
        // `TaskNotFoundError` here exactly as it is on `getTask`.
        const call = requireCall(context);
        const task = await self.getTask({ tenant: "", id: params.id }, context);
        yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });

        // AND THEN THE ANSWER, WHICH IS THE POINT. This used to yield the state
        // and return, so a peer whose stream dropped could learn that its task
        // was `completed` and never learn what the agent had said -- with the
        // reply sitting finished in this instance's transcript the whole time.
        // The design's own claim is that a reconnect reconciling from the
        // transcript gives the same answer as the lost stream, and this is the
        // half that was missing. It is NOT the transcript replay
        // `docs/conversations.md` forbids: the same projection, the same reply
        // source and the same bounded tail as the live stream, and the peer
        // deduplicates on the entry ids it has already received.
        const row = getA2aTask(a2aTaskKey(call.grantId, params.id));
        const conversation = row ? findA2aConversationForTask(row.contextKey) : null;
        if (!row || !conversation) {
          return;
        }
        // A FINISHED TASK IS ANSWERED BY THE FRAME ABOVE AND NOTHING MORE.
        // Without this the watch finds no turn in flight, waits out the thirty
        // second start grace, and settles the task `completed` -- overwriting a
        // `canceled` state that `cancelTask` deliberately left alone, which is
        // the one rule the cancellation design is built around. It also held a
        // streaming slot and replayed the conversation's tail for a task that
        // had nothing left to say. Found by the independent review (K7).
        if (isTerminalA2aTaskState(row.state)) {
          return;
        }
        const slot = openA2aGrantStream(call.grantId);
        if (!slot.ok) {
          throw refuseExchange("grant_budget_exceeded", "grant_stream_budget", slot.detail);
        }
        try {
          yield* streamA2aConversationReplies({
            conversation,
            peerTaskId: row.peerTaskId,
            grantId: call.grantId,
            publishedAgentName: call.publishedAgentName,
            // NO MARK, deliberately, AND HERE IS WHAT THAT COSTS. The mark a
            // live stream uses is taken when the message is admitted and lives
            // in that stream's closure; a reconnect arrives with nothing but a
            // task id. So it reads the conversation's bounded tail -- up to
            // `REPLY_TAIL_ENTRY_LIMIT` rows, which is this conversation's
            // EARLIER exchanges as well as this task's, never another caller's,
            // because the door keeps a hosted chat to one writer.
            //
            // The importer appends each of those once, on a key that is the
            // host's own transcript entry id. That deduplication is a scan of
            // the last megabyte of the importer's transcript, NOT a uniqueness
            // index (`sessions/transcript-idempotency.ts` says so itself), so a
            // replayed row whose key has fallen out of that megabyte would
            // append twice. What keeps the exposure small is the check above:
            // a finished task returns before any replay, so the common recovery
            // path never reaches here. A mark stored on the task row would
            // remove the replay altogether and is the right fix; it needs a
            // schema slot, so it is section 02 chunk C part 2's.
            deps: {
              sdk,
              project,
              now,
              advanceChain: reattachChain,
              ...(deps.watchReplies ? { watchReplies: deps.watchReplies } : {}),
              ...(deps.replyWatchDeps ? { watchDeps: deps.replyWatchDeps } : {}),
            },
          });
        } finally {
          slot.release();
        }
      })();
    },

    async listTasks() {
      throw refuse("list_tasks_unsupported", "list_tasks", "this instance does not enumerate a peer's tasks");
    },

    async createTaskPushNotificationConfig() {
      throw refuse("push_notifications_unsupported", "push_config", "the card does not advertise push notifications");
    },

    async getTaskPushNotificationConfig() {
      throw refuse("push_notifications_unsupported", "push_config", "the card does not advertise push notifications");
    },

    async listTaskPushNotificationConfigs() {
      throw refuse("push_notifications_unsupported", "push_config", "the card does not advertise push notifications");
    },

    async deleteTaskPushNotificationConfig() {
      throw refuse("push_notifications_unsupported", "push_config", "the card does not advertise push notifications");
    },
  };

  return handler;
}

/** Re-exported so a caller reading a peer's state does not import two modules. */
export { mapA2aSdkTaskStateName };
