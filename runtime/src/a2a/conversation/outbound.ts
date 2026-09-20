/**
 * A message leaving this instance for an agent it imported, and the answer
 * coming back on the same exchange.
 *
 * THE OTHER HALF OF THE DISPATCH BRANCH. `dispatch/remote-execution.ts` decides
 * that an agent runs elsewhere; this is what happens next. It is deliberately
 * not in `chat.ts`: the gateway's busiest module gets the branch and one call,
 * and everything that knows about grants, conversations, hop chains and the
 * projection lives here, where the rest of the conversation layer is.
 *
 * ONE CONVERSATION PER CHAT, FOUND BEFORE IT IS OPENED. A chat that has already
 * spoken to this agent continues its conversation -- `docs/conversations.md`
 * requires follow-ups to return to the same chats on both sides -- and a chat
 * that has not opens one. A deliberate new chat therefore gets a new context,
 * which is the other half of the same rule: separate chats with one remote
 * agent must not merge.
 *
 * THE OPERATOR'S OWN WORDS ARE WRITTEN HERE. The remote branch is taken before
 * `chat.send` persists the user turn, because it must come before any local
 * model or workspace state is built, so this path owns that append. Without it
 * the operator's chat would show the replies and not the questions.
 *
 * THE ANSWER IS NOT AWAITED. A host agent's turn takes as long as a turn takes,
 * and an RPC that blocked on it would hold the operator's socket for minutes
 * and die of its own ping timeout. So the send starts, the caller is told it
 * started, and the peer's frames are fed to the ingress as they arrive -- the
 * same shape a local turn has, where `chat.send` returns and the reply lands in
 * the transcript afterwards.
 *
 * EVERY FRAME GOES THROUGH THE INGRESS, never straight into the chat. The
 * ingress is what asks whose chat this is: an imported agent's chat takes the
 * reply as a projection, and a local agent's teammate conversation takes it as
 * input. Deciding that here would be a second owner of the rule that stops a
 * reflection loop.
 */

import { randomUUID } from "node:crypto";
import { appendUserTranscriptMessage } from "../../gateway/server-methods/chat-transcript-append.js";
import { appendSystemEntry } from "../../gateway/system-entry.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { A2aImportedTarget } from "../service.js";
import { getSelfA2aPeer } from "../store/peers.js";
import { recordA2aTaskState, touchA2aTask } from "../store/tasks.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import type { A2aContext } from "../store/types.js";
import { projectForPeer } from "../projection/public.js";
import type { A2aInboundEvent, A2aSendResult, A2aTransport } from "../transport/types.js";
import type { A2aWireAuthor } from "../wire/envelope.js";
import { openA2aClientContext } from "./context-service.js";
import { ensureA2aImportedChat } from "./local-chat.js";
import { receiveA2aPeerMessage } from "./ingress.js";
import { resolveA2aLocalActor, takeA2aOutboundHop } from "./local-actor.js";
import type { A2aExchangeRefusal } from "./native-state.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "./return-route.js";

const log = createSubsystemLogger("a2a-conversation");

/**
 * What a peer is told a local person is called, when this instance has no name
 * of its own recorded.
 *
 * A ROLE, NOT AN INVENTED PERSON. `docs/conversations.md` requires the actual
 * author to be preserved and forbids inventing a human identity, and the
 * minimal display profile two instances are meant to exchange has no owner in
 * the product yet. So the KIND is truthful -- a human said this, not an agent
 * -- and the label says only what is known. When the profile exchange lands,
 * this is the one line that changes.
 */
export const A2A_LOCAL_HUMAN_FALLBACK_NAME = "Operator";

export type A2aOutboundSendResult =
  | { status: "started"; context: A2aContext }
  | { status: "refused"; reason: A2aExchangeRefusal; detail?: string };

export type A2aOutboundDeps = {
  now?: () => number;
  /** Awaited by a test instead of left running; production never passes it. */
  onSettled?: (result: A2aSendResult) => void;
  receiveMessage?: typeof receiveA2aPeerMessage;
};

/** The author block for a turn this instance is sending. */
export function resolveA2aOutboundAuthor(params: {
  provenance?: InputProvenance;
  /** The local agent's display name, when an agent is the sender. */
  agentDisplayName?: string;
}): A2aWireAuthor {
  if (resolveA2aLocalActor(params.provenance) === "local_human") {
    return {
      kind: "human",
      displayName: getSelfA2aPeer()?.label?.trim() || A2A_LOCAL_HUMAN_FALLBACK_NAME,
    };
  }
  return {
    kind: "agent",
    displayName: params.agentDisplayName?.trim() || A2A_LOCAL_HUMAN_FALLBACK_NAME,
  };
}

/**
 * The conversation this chat holds with this agent, opening one if it has none.
 *
 * Matched on the grant as well as the chat, so a chat that somehow carried two
 * connections would keep them apart, and on `active`, so a revoked or deleted
 * conversation is never continued -- `openA2aClientContext` refuses those in
 * its own right, which is what makes a second attempt say why rather than
 * quietly starting again.
 */
async function conversationFor(params: {
  sessionKey: string;
  target: A2aImportedTarget;
  projectId?: string;
  now?: () => number;
}): Promise<{ ok: true; context: A2aContext } | { ok: false; reason: A2aExchangeRefusal; detail?: string }> {
  const grantId = params.target.grant.grantId;
  const existing = listA2aContextsForSession(params.sessionKey).find(
    (context) => context.grantId === grantId && context.state === "active" && context.role === "client",
  );
  if (existing) {
    return { ok: true, context: existing };
  }
  // The chat first, for the reason `local-chat.ts` carries: the projection
  // writer refuses a chat with no session record, so the reply would have been
  // lost in a chat that existed only in the operator's browser. This is the
  // INITIATING side, which `docs/conversations.md` allows to create; the return
  // path still creates nothing. `ensureA2aImportedChat` rather than the hosted
  // one, because the chat's agent runs on the other instance and the local
  // dispatch authority refuses it -- creating the record starts nothing.
  await ensureA2aImportedChat({
    sessionKey: params.sessionKey,
    agentId: params.target.localAgentId,
    ...(params.projectId ? { projectId: params.projectId } : {}),
  });
  const opened = await openA2aClientContext({
    grantId,
    localSessionKey: params.sessionKey,
    localAgentId: params.target.localAgentId,
    ...(params.projectId ? { localProjectId: params.projectId } : {}),
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    ...(params.now ? { now: params.now } : {}),
  });
  return opened.ok
    ? { ok: true, context: opened.context }
    : { ok: false, reason: opened.reason, ...(opened.detail ? { detail: opened.detail } : {}) };
}

/**
 * Feed one frame from the peer to the ingress, or record what it was.
 *
 * Only a message is conversational. A status is the task moving and an artifact
 * is section 03's; both are recorded or ignored and neither wakes anything,
 * which is `docs/conversations.md`'s rule that a receipt is not a message.
 */
async function absorbInboundEvent(params: {
  event: A2aInboundEvent;
  context: A2aContext;
  grantId: string;
  publishedAgentName: string;
  receive: typeof receiveA2aPeerMessage;
  now: () => number;
}): Promise<void> {
  const { event } = params;
  if (event.kind === "message") {
    await params.receive(
      { grantId: params.grantId, event, publishedAgentName: params.publishedAgentName },
      { now: params.now },
    );
    return;
  }
  if (event.kind === "task_status") {
    await recordA2aTaskState({
      contextKey: params.context.contextKey,
      grantId: params.grantId,
      peerTaskId: event.peerTaskId,
      state: event.state,
      ...(event.seq === undefined ? {} : { seq: event.seq }),
      now: params.now,
    });
  }
}

/**
 * Send one message into a direct chat with an imported agent.
 *
 * Returns as soon as the exchange has STARTED. Everything that can be refused
 * before the network -- an ended conversation, a chain at its bound, a message
 * with nothing left in it after the projection -- is refused synchronously, so
 * the operator is told at the moment they press send. What happens after the
 * request leaves is reported into the chat, because that is where they are
 * looking.
 */
export async function sendA2aDirectChatMessage(params: {
  sessionKey: string;
  target: A2aImportedTarget;
  transport: A2aTransport;
  text: string;
  idempotencyKey: string;
  provenance?: InputProvenance;
  clientMessageId?: string;
  projectId?: string;
  deps?: A2aOutboundDeps;
}): Promise<A2aOutboundSendResult> {
  const deps = params.deps ?? {};
  const now = deps.now ?? Date.now;
  const receive = deps.receiveMessage ?? receiveA2aPeerMessage;

  // The projection first, because a message with nothing left in it must not
  // open a conversation or consume a hop.
  const projected = projectForPeer({ kind: "local_message", text: params.text });
  const outboundText = projected
    ?.filter((part): part is { kind: "text"; text: string } => part.kind === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!outboundText) {
    return { status: "refused", reason: "nothing_to_send", detail: "nothing in this message may cross" };
  }

  const conversation = await conversationFor({
    sessionKey: params.sessionKey,
    target: params.target,
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(deps.now ? { now } : {}),
  });
  if (!conversation.ok) {
    return { status: "refused", reason: conversation.reason, ...(conversation.detail ? { detail: conversation.detail } : {}) };
  }
  const context = conversation.context;

  // The operator's own turn, in their own chat, before anything leaves. It is
  // written even if the send is refused below: they said it, and a chat that
  // swallowed the question and showed only the refusal would be lying about
  // what happened.
  const { entry, storePath } = loadSessionEntry(params.sessionKey);
  if (entry?.sessionId) {
    appendUserTranscriptMessage({
      message: params.text,
      savedImages: [],
      sessionKey: params.sessionKey,
      sessionId: entry.sessionId,
      storePath,
      sessionFile: entry.sessionFile,
      agentId: context.localAgentId,
      easySessionVersion: entry.easySessionVersion,
      idempotencyKey: params.idempotencyKey,
      ...(params.clientMessageId ? { clientMessageId: params.clientMessageId } : {}),
      ...(params.provenance ? { provenance: params.provenance } : {}),
      timestamp: now(),
      createIfMissing: true,
    });
  }

  const hop = await takeA2aOutboundHop({
    contextKey: context.contextKey,
    actor: resolveA2aLocalActor(params.provenance),
    ...(deps.now ? { now } : {}),
  });
  if (!hop.ok) {
    return {
      status: "refused",
      reason: "hop_limit_exceeded",
      detail: `hop ${hop.hop} of ${hop.limit}`,
    };
  }

  const publishedAgentName = params.target.publication.displayName ?? params.target.publication.hostAgentId;
  const messageId = randomUUID();
  // Declared before the stream starts: the callback below chains onto it, and a
  // frame can arrive before the call that created the stream has returned.
  let pending: Promise<void> = Promise.resolve();
  const settled = params.transport
    .stream(
      {
        correlation: {
          kind: "initiating_request",
          grantId: context.grantId,
          peerContextId: context.peerContextId,
          messageId,
        },
        text: outboundText,
        author: resolveA2aOutboundAuthor({ ...(params.provenance ? { provenance: params.provenance } : {}) }),
        chain: hop.chain,
      },
      (event) => {
        // Serialised behind one chain: the frames arrive in the peer's order and
        // the ingress must see them in it, and an async callback per frame would
        // interleave a status with the message it belongs to.
        pending = pending.then(async () => {
          await absorbInboundEvent({
            event,
            context,
            grantId: context.grantId,
            publishedAgentName,
            receive,
            now,
          });
        });
      },
    )
    .then(async (result) => {
      await pending;
      if (result.status === "accepted" && result.peerTaskId) {
        await touchA2aTask({
          contextKey: context.contextKey,
          grantId: context.grantId,
          peerTaskId: result.peerTaskId,
          initialState: "working",
          now,
        });
      }
      if (result.status === "refused") {
        noteUndeliverable({
          sessionKey: params.sessionKey,
          idempotencyKey: params.idempotencyKey,
          detail: result.detail ?? result.reason,
        });
      }
      deps.onSettled?.(result);
      return result;
    })
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      log.warn(`evt=a2a_send_failed context=${context.contextKey} detail=${JSON.stringify(detail)}`);
      noteUndeliverable({ sessionKey: params.sessionKey, idempotencyKey: params.idempotencyKey, detail });
      const result: A2aSendResult = { status: "refused", reason: "peer_unreachable", detail };
      deps.onSettled?.(result);
      return result;
    });
  // Not awaited: the peer's answer arrives when its agent has finished, and the
  // caller is an RPC that must not hold a socket open for a turn.
  void settled;

  return { status: "started", context };
}

/**
 * Tell the chat that a message did not reach the other instance.
 *
 * A PASSIVE typed entry, which is what `a2a-delivery-failed` was added for: an
 * entry that woke the agent would be inviting it to retry a send the runtime
 * has already given up on. Best effort -- a chat that cannot take the notice
 * has a bigger problem than the notice.
 */
function noteUndeliverable(params: { sessionKey: string; idempotencyKey: string; detail: string }): void {
  const written = appendSystemEntry({
    sessionKey: params.sessionKey,
    type: "a2a-delivery-failed",
    text: `That message did not reach the other instance: ${params.detail}`,
    severity: "warn",
    idempotencyKey: `a2a-delivery-failed:${params.idempotencyKey}`,
  });
  if (!written.ok) {
    log.warn(`evt=a2a_delivery_notice_failed session=${params.sessionKey} detail=${JSON.stringify(written.error ?? "")}`);
  }
}
