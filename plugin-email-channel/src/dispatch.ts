// Inbound dispatch.
//
// When an inbound email is accepted by the pipeline, we hand it off to
// EasyClaw's standard `dispatchReplyFromConfig` -- the same entry point
// every other channel plugin (Telegram, Mattermost, Feishu, Matrix, Signal)
// uses. That call:
//   1. Fires the `message_received` plugin hook -- this is the hook every
//      flow-trigger system listens on. Once it fires, any flow with
//      `triggerSubscriptions: [{ channel: "email", accountId, ... }]`
//      gets dispatched and runs against the inbound.
//   2. Runs the agent's normal inbound processing (with our no-op dispatcher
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
import { buildSessionKey } from "./route/session-key.js";
import type { NormalisedInboundEmail } from "./types.js";

/** No-op dispatcher (same shape used by feishu's observer-agent path). */
const NOOP_DISPATCHER = {
  sendToolResult: () => false,
  sendBlockReply: () => false,
  sendFinalReply: () => false,
  waitForIdle: async () => {},
  getQueuedCounts: () => ({ tool: 0, block: 0, final: 0 }),
  getFailedCounts: () => ({ tool: 0, block: 0, final: 0 }),
  markComplete: () => {},
};

/**
 * Compose the agent-readable body for an inbound email.
 *
 * The EasyClaw plugin-event shape passed to `message_received` listeners
 * (and through to flow triggers) doesn't carry Subject, From, or auth-
 * results as separate envelope fields — it was built for short-form chat
 * channels (Telegram, Slack, WhatsApp) where the whole message is one
 * string. To make those email-specific fields visible to flows without
 * patching the framework, we prepend them to the body as a small header
 * block. The contract is:
 *
 *   Subject: <subject>
 *   From: <name <addr>> | <addr>
 *   Auth: dmarc=<status> spf=<status> dkim=<status>
 *
 *   <body>
 *
 * The blank line separates the header from the original body. Flows that
 * care about subject parse the first lines (see
 * references/channels/email.md in the flowdown-compiler-node skill). Flows
 * that don't care just see slightly longer text.
 *
 * `RawBody` (a separate MsgContext field) keeps the unprefixed original
 * body for callers that explicitly want it.
 */
export function composeAgentBody(email: NormalisedInboundEmail): string {
  const originalBody = email.strippedBodyText || email.bodyText || "";
  const headerLines: string[] = [];
  const subject = email.subject?.trim();
  if (subject) headerLines.push(`Subject: ${subject}`);
  const fromName = email.from.name?.trim();
  const fromAddress = email.from.address?.trim();
  if (fromName && fromAddress) headerLines.push(`From: ${fromName} <${fromAddress}>`);
  else if (fromAddress) headerLines.push(`From: ${fromAddress}`);
  const auth = email.authResults;
  if (auth) {
    headerLines.push(`Auth: dmarc=${auth.dmarc} spf=${auth.spf} dkim=${auth.dkim}`);
  }
  if (headerLines.length === 0) return originalBody;
  return `${headerLines.join("\n")}\n\n${originalBody}`;
}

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

  // Load fresh config -- it can change between when the plugin was
  // registered and when this email arrives (operator edits openclaw.json).
  const cfg = await runtime.config.loadConfig();

  const fromAddress = email.from.address || "";
  const toAddress = email.to[0]?.address || "";

  // Resolve account and peer bindings through the gateway before building
  // the email-specific session key. The pipeline deliberately has no access
  // to the live gateway config.
  const route = runtime.channel.routing.resolveAgentRoute({
    cfg,
    channel: "email",
    accountId,
    peer: { kind: "direct", id: outcome.peer.id },
  });
  if ((route as typeof route & { dropped?: boolean }).dropped) {
    throw new Error(
      `email route rejected for account=${accountId}: matched binding agent is unavailable`,
    );
  }

  // Keep email's DM/thread/list conversation semantics while using the
  // agent selected by the platform binding resolver.
  const sessionKey = buildSessionKey(outcome.peer, { agentId: route.agentId });

  const agentBody = composeAgentBody(email);

  // Build the legacy MsgContext shape. finalizeInboundContext fills in the
  // BodyForAgent / BodyForCommands derived fields and normalises types.
  // The header-prefixed body goes to Body / BodyForAgent / CommandBody so
  // agents, flow triggers (text/textRegex), and command parsers all see
  // Subject / From / Auth. RawBody keeps the original unprefixed body.
  const ctx = runtime.channel.reply.finalizeInboundContext({
    Body: agentBody,
    BodyForAgent: agentBody,
    RawBody: email.bodyText || "",
    CommandBody: agentBody,
    Subject: email.subject || "",
    From: fromAddress,
    To: toAddress,
    SessionKey: sessionKey,
    AccountId: route.accountId,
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
