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
import type { AgentCard, Message, SendMessageRequest, StreamResponse, Task } from "@a2a-js/sdk";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import { a2aTaskKey, parseA2aContextKey } from "../conversation/correlation.js";
import type { A2aExchangeRefusal } from "../conversation/native-state.js";
import type { A2aPublicTaskState } from "../conversation/task-state.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { markA2aConversationLeaf } from "../conversation/reply-source.js";
import type { A2aReplyWatchDeps } from "../conversation/reply-source.js";
import { streamA2aConversationReplies, type A2aReplyWatcher } from "./reply-stream.js";
import { projectForPeer as realProjectForPeer, type A2aProjectable, type A2aPublicPart } from "../projection/public.js";
import { findA2aContext } from "../store/contexts.js";
import { getA2aTask, markA2aTaskCancelRequested, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { readEasyWireEnvelope } from "../wire/envelope.js";
import { a2aExchangeRefusalToken, logA2aRefusal } from "./refusals.js";
import { A2A_SDK_TASK_STATE_UNSPECIFIED, a2aSdkPartsText, a2aSdkTaskStateName, mapA2aSdkTaskStateName } from "./sdk-mapping.js";
import type { A2aSdk } from "./sdk-load.js";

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
    if (peerContextId) {
      const existing = findA2aContext({ grantId: call.grantId, peerContextId });
      if (existing) {
        return existing;
      }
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
    // The mark comes BEFORE the delivery, so everything the agent writes in
    // answer is new and the conversation's existing history -- which is this
    // instance's own and private -- is never walked at all.
    const mark = (deps.markLeaf ?? markA2aConversationLeaf)(conversation.localSessionKey);
    // The server names a new task; a peer continuing one names it. The row is
    // grant-scoped either way, so two peers cannot collide on one id.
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
        yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });
        // And then the agent's answer, on this same stream, which is the
        // standard A2A shape and the only one that works for a peer with no
        // inbound endpoint of its own. `reply-stream.ts` carries the reasoning
        // and `conversation/reply-source.ts` decides when the turn has settled.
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
      })();
    },

    async getTask(params, context): Promise<Task> {
      const call = requireCall(context);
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
      const taskKey = a2aTaskKey(call.grantId, params.id);
      const row = getA2aTask(taskKey);
      if (!row) {
        throw new sdk.TaskNotFoundError({ message: "no such task" });
      }
      // A requested cancellation is recorded as a REQUEST. The state column is
      // untouched, because the two facts disagree until the work actually stops
      // and a late completion has to stay visible.
      const updated = (await markA2aTaskCancelRequested(taskKey, now)) ?? row;
      return taskFor({
        peerTaskId: updated.peerTaskId,
        peerContextId: peerContextIdOf(updated.contextKey),
        state: updated.state,
      });
    },

    resubscribe(params, context): AsyncGenerator<StreamResponse, void, undefined> {
      const self = handler;
      return (async function* stream() {
        // One honest frame: what this instance currently knows about the task.
        // A resubscribe that replayed history would be the transcript replay
        // `docs/conversations.md` forbids, and there is no live event stream to
        // attach to because the run is not bound to a socket.
        const task = await self.getTask({ tenant: "", id: params.id }, context);
        yield sdk.StreamResponse.fromJSON({ task: sdk.Task.toJSON(task) });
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
