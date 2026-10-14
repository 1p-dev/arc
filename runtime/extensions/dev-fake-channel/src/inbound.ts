import type { PluginRuntime } from "player-one/plugin-sdk/core";
import type { ReplyPayload } from "player-one/plugin-sdk/reply-runtime";
import { buttonsFromInteractive, DEV_FAKE_DEFAULT_CONVERSATION_ID, normalizeDevFakeTarget } from "./channel.js";
import { DEV_FAKE_CHANNEL_ID } from "./gate.js";
import { DEV_FAKE_DEFAULT_ACCOUNT_ID, getDevFakeOutbox, type DevFakeOutbox } from "./outbox.js";

/**
 * The fake operator: a message into the platform, on the path a real channel's
 * message takes.
 *
 * It builds the inbound context a channel monitor builds (the IRC and Telegram
 * monitors are the model: envelope, sender, `ReplyToId`, originating route),
 * records the inbound session, and hands it to the runtime's channel reply
 * dispatcher. That dispatcher runs `dispatchReplyFromConfig`, which fires the
 * `inbound_claim` hook where operator replies are correlated, and then the
 * agent's turn, whose replies come back through `deliver` into the outbox. No
 * operator code is called from here, and nothing downstream is told this
 * channel is fake.
 *
 * Three kinds:
 *   - `text`: a plain message in the conversation;
 *   - `reply`: a native reply, carrying the replied-to channel message id;
 *   - `button`: a press on a button the platform sent. As on Telegram, where a
 *     press arrives as an ordinary message whose text is the button's callback
 *     data, the text is the button's id (its value) and nothing else marks it:
 *     no reply-to, no button field. The operator channel recognises a choice
 *     by that value (`opr:<requestId>:<index>`, `channels/operator/choices.ts`).
 */

export type DevFakeInboundKind = "text" | "reply" | "button";

export type DevFakeInboundRequest = {
  kind: DevFakeInboundKind;
  /** The message text; for a button press, the button id. */
  text: string;
  replyToMessageId?: string;
  buttonId?: string;
  /** The message whose button was pressed; checked here, never sent in. */
  pressedMessageId?: string;
  conversationId: string;
  senderId: string;
  senderName: string;
  accountId: string;
};

export type DevFakeInboundAccepted = {
  kind: DevFakeInboundKind;
  messageId: string;
  conversationId: string;
  accountId: string;
  agentId: string;
  sessionKey: string;
  text: string;
  replyToMessageId?: string;
  /** False when the reply names a message this outbox does not hold (sent before a restart, say). */
  replyTargetKnown?: boolean;
  buttonId?: string;
  pressedMessageId?: string;
};

/** The parts of the plugin runtime a channel monitor uses to hand a message in. */
export type DevFakeInboundRuntime = {
  config: Pick<PluginRuntime["config"], "loadConfig">;
  channel: {
    routing: Pick<PluginRuntime["channel"]["routing"], "resolveAgentRoute">;
    session: Pick<
      PluginRuntime["channel"]["session"],
      "resolveStorePath" | "readSessionUpdatedAt" | "recordInboundSession"
    >;
    reply: Pick<
      PluginRuntime["channel"]["reply"],
      | "resolveEnvelopeFormatOptions"
      | "formatAgentEnvelope"
      | "finalizeInboundContext"
      | "dispatchReplyWithBufferedBlockDispatcher"
    >;
  };
};

type Log = { info?: (message: string) => void; warn: (message: string) => void };

const DEFAULT_SENDER_NAME = "Fake operator";
const KINDS: readonly DevFakeInboundKind[] = ["text", "reply", "button"];

function readString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

/**
 * Validate the gateway method's parameters into a request, checking a button
 * press against the outbox: a press can only name a button that message still
 * carries, as on a real platform.
 */
export function parseDevFakeInboundParams(
  params: Record<string, unknown>,
  outbox: DevFakeOutbox = getDevFakeOutbox(),
): { ok: true; request: DevFakeInboundRequest } | { ok: false; error: string } {
  const kind = readString(params, "kind") as DevFakeInboundKind | undefined;
  if (!kind || !KINDS.includes(kind)) {
    return { ok: false, error: `kind must be one of ${KINDS.join(", ")}` };
  }
  const accountId = readString(params, "accountId") ?? DEV_FAKE_DEFAULT_ACCOUNT_ID;
  const senderName = readString(params, "senderName") ?? DEFAULT_SENDER_NAME;
  const explicitConversation = normalizeDevFakeTarget(readString(params, "conversationId") ?? "");

  if (kind === "button") {
    const messageId = readString(params, "messageId");
    const buttonId = readString(params, "buttonId");
    if (!messageId || !buttonId) {
      return { ok: false, error: "a button press needs messageId and buttonId" };
    }
    const message = outbox.get(messageId);
    if (!message) {
      return { ok: false, error: `no message ${messageId} in the outbox` };
    }
    if (!message.buttons.some((button) => button.id === buttonId)) {
      const offered = message.buttons.map((button) => button.id).join(", ") || "none";
      return { ok: false, error: `message ${messageId} has no button ${buttonId} (buttons: ${offered})` };
    }
    const conversationId = explicitConversation ?? message.conversationId;
    return {
      ok: true,
      request: {
        kind,
        text: buttonId,
        buttonId,
        pressedMessageId: messageId,
        conversationId,
        senderId: readString(params, "senderId") ?? conversationId,
        senderName,
        accountId,
      },
    };
  }

  const text = readString(params, "text");
  if (!text) {
    return { ok: false, error: `a ${kind} message needs text` };
  }
  const replyToMessageId = kind === "reply" ? readString(params, "replyToMessageId") : undefined;
  if (kind === "reply" && !replyToMessageId) {
    return { ok: false, error: "a reply needs replyToMessageId" };
  }
  const repliedTo = replyToMessageId ? outbox.get(replyToMessageId) : undefined;
  const conversationId = explicitConversation ?? repliedTo?.conversationId ?? DEV_FAKE_DEFAULT_CONVERSATION_ID;
  return {
    ok: true,
    request: {
      kind,
      text,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      conversationId,
      senderId: readString(params, "senderId") ?? conversationId,
      senderName,
      accountId,
    },
  };
}

/**
 * Build the inbound context and start the turn. Resolves once the message is
 * accepted (routed, context built, session recorded); `done` settles when the
 * dispatch -- the claim hooks and the agent's whole turn -- has finished.
 */
export async function injectDevFakeInbound(params: {
  request: DevFakeInboundRequest;
  runtime: DevFakeInboundRuntime;
  outbox?: DevFakeOutbox;
  log: Log;
}): Promise<{ accepted: DevFakeInboundAccepted; done: Promise<void> }> {
  const { request, runtime, log } = params;
  const outbox = params.outbox ?? getDevFakeOutbox();
  const cfg = runtime.config.loadConfig();
  const route = runtime.channel.routing.resolveAgentRoute({
    cfg,
    channel: DEV_FAKE_CHANNEL_ID,
    accountId: request.accountId,
    peer: { kind: "direct", id: request.conversationId },
  });
  const messageId = outbox.nextInboundId();
  const repliedTo = request.replyToMessageId ? outbox.get(request.replyToMessageId) : undefined;
  const address = `${DEV_FAKE_CHANNEL_ID}:${request.conversationId}`;
  const timestamp = Date.now();

  const storePath = runtime.channel.session.resolveStorePath(cfg.session?.store, { agentId: route.agentId });
  const envelopeOptions = runtime.channel.reply.resolveEnvelopeFormatOptions(cfg, {
    agentId: route.agentId,
    sessionKey: route.sessionKey,
  });
  const previousTimestamp = runtime.channel.session.readSessionUpdatedAt({ storePath, sessionKey: route.sessionKey });
  const body = runtime.channel.reply.formatAgentEnvelope({
    channel: "Dev fake channel",
    from: request.senderName,
    timestamp,
    previousTimestamp,
    envelope: envelopeOptions,
    body: request.text,
  });

  const ctx = runtime.channel.reply.finalizeInboundContext({
    Body: body,
    RawBody: request.text,
    CommandBody: request.text,
    From: `${DEV_FAKE_CHANNEL_ID}:${request.senderId}`,
    To: address,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: "direct",
    ConversationLabel: request.senderName,
    SenderName: request.senderName,
    SenderId: request.senderId,
    Provider: DEV_FAKE_CHANNEL_ID,
    Surface: DEV_FAKE_CHANNEL_ID,
    MessageSid: messageId,
    ...(request.replyToMessageId
      ? { ReplyToId: request.replyToMessageId, ...(repliedTo ? { ReplyToBody: repliedTo.text } : {}) }
      : {}),
    Timestamp: timestamp,
    OriginatingChannel: DEV_FAKE_CHANNEL_ID,
    OriginatingTo: address,
    // Only a caller holding the operator's gateway scope can speak here.
    CommandAuthorized: true,
  });

  await runtime.channel.session.recordInboundSession({
    storePath,
    sessionKey: ctx.SessionKey ?? route.sessionKey,
    ctx,
    // The fake chat's own session, never the agent's main one (a real DM may
    // move main's last route; a fixture must not steer main's deliveries).
    updateLastRoute: {
      sessionKey: route.sessionKey,
      channel: DEV_FAKE_CHANNEL_ID,
      to: address,
      accountId: route.accountId,
    },
    onRecordError: (err) => log.warn(`[dev-fake-channel] failed updating session meta: ${String(err)}`),
  });

  const done = runtime.channel.reply
    .dispatchReplyWithBufferedBlockDispatcher({
      ctx,
      cfg,
      dispatcherOptions: {
        deliver: async (payload: ReplyPayload) => {
          const buttons = buttonsFromInteractive(payload.interactive);
          const mediaUrls = [...(payload.mediaUrls ?? []), ...(payload.mediaUrl ? [payload.mediaUrl] : [])];
          if (!payload.text?.trim() && buttons.length === 0 && mediaUrls.length === 0) {
            return;
          }
          outbox.record({
            accountId: route.accountId,
            conversationId: request.conversationId,
            text: payload.text ?? "",
            buttons,
            mediaUrls,
            replyToId: payload.replyToId,
            via: "reply",
          });
        },
        onError: (err, info) => log.warn(`[dev-fake-channel] ${info.kind} reply failed: ${String(err)}`),
      },
    })
    .then(() => undefined);

  return {
    accepted: {
      kind: request.kind,
      messageId,
      conversationId: request.conversationId,
      accountId: route.accountId,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      text: request.text,
      ...(request.replyToMessageId
        ? { replyToMessageId: request.replyToMessageId, replyTargetKnown: Boolean(repliedTo) }
        : {}),
      ...(request.buttonId ? { buttonId: request.buttonId, pressedMessageId: request.pressedMessageId } : {}),
    },
    done,
  };
}
