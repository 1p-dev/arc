// Inbound dispatch.
//
// When an inbound email is accepted by the pipeline, we hand it off to
// OpenClaw's standard `dispatchReplyFromConfig` -- the same entry point
// every other channel plugin (Telegram, Mattermost, Feishu, Matrix, Signal)
// uses. That call:
//   1. Builds the per-agent session key + routes to the right agent
//   2. Fires the `message_received` plugin hook -- this is the hook every
//      flow-trigger system listens on. Once it fires, any flow with
//      `triggerSubscriptions: [{ channel: "email", accountId, ... }]`
//      gets dispatched and runs against the inbound.
//   3. Runs the agent's normal inbound processing (with our no-op dispatcher
//      so agent-generated replies don't actually go out; SMTP replies are
//      a separate path through plugin-email-channel's outbound side).
//
// This makes "email" a first-class channel from the framework's perspective:
// flows subscribe to `channel.message` events on channel="email" exactly the
// way they subscribe to channel="telegram" today. Multiple flows can
// subscribe on the same account; multiple accounts can be configured side
// by side; flows can filter by accountId, from, subject, etc.

import type { PluginRuntime } from "openclaw/plugin-sdk/core";
import type { AcceptedInbound, AutoReplyOutcome } from "./inbound/pipeline.js";

/** No-op dispatcher (same shape used by feishu's observer-agent path). */
const NOOP_DISPATCHER = {
  sendToolResult: () => false,
  sendBlockReply: () => false,
  sendFinalReply: () => false,
  waitForIdle: async () => {},
  getQueuedCounts: () => ({ tool: 0, block: 0, final: 0 }),
  markComplete: () => {},
};

/**
 * Build a MsgContext from an accepted-pipeline outcome and hand it to
 * dispatchReplyFromConfig. The shape mirrors what feishu/mattermost build
 * for their own inbound -- same fields, just email-specific values.
 */
export async function dispatchAcceptedEmail(params: {
  runtime: PluginRuntime;
  accountId: string;
  outcome: AcceptedInbound | AutoReplyOutcome;
}): Promise<void> {
  const { runtime, accountId, outcome } = params;
  const email = outcome.message;
  const sessionKey = outcome.sessionKey;

  // Load fresh config -- it can change between when the plugin was
  // registered and when this email arrives (operator edits openclaw.json).
  const cfg = await runtime.config.loadConfig();

  const fromAddress = email.from.address || "";
  const toAddress = email.to[0]?.address || "";

  // Build the legacy MsgContext shape. finalizeInboundContext fills in the
  // BodyForAgent / BodyForCommands derived fields and normalises types.
  const ctx = runtime.channel.reply.finalizeInboundContext({
    Body: email.strippedBodyText || email.bodyText || "",
    BodyForAgent: email.strippedBodyText || email.bodyText || "",
    RawBody: email.bodyText || "",
    CommandBody: email.strippedBodyText || email.bodyText || "",
    Subject: email.subject || "",
    From: fromAddress,
    To: toAddress,
    SessionKey: sessionKey,
    AccountId: accountId,
    ChatType: "direct" as const,
    SenderId: fromAddress,
    SenderName: email.from.name ?? undefined,
    Provider: "email" as const,
    Surface: "email" as const,
    MessageSid: email.messageId,
    MessageSidFull: email.messageId,
    ReplyToId: email.inReplyTo ?? undefined,
    RootMessageId: email.threadRoot,
    Timestamp:
      email.date instanceof Date ? email.date.getTime() : Date.now(),
    OriginatingChannel: "email" as const,
    OriginatingTo: toAddress,
    // Email has no concept of @-mention -- the message is always for "us"
    // by virtue of being delivered to our inbox.
    WasMentioned: true,
    CommandAuthorized: true,
  });

  // Fire dispatch. The framework runs the message_received hook (which the
  // flow-trigger runtime listens on), then attempts agent dispatch -- with
  // the no-op dispatcher, agent-generated replies are dropped rather than
  // being sent back. SMTP replies use the outbound channel adapter path.
  await runtime.channel.reply.withReplyDispatcher({
    dispatcher: NOOP_DISPATCHER,
    run: () =>
      runtime.channel.reply.dispatchReplyFromConfig({
        ctx,
        cfg,
        dispatcher: NOOP_DISPATCHER,
      }),
  });
}
