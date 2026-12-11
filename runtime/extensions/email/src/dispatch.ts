// Inbound dispatch.
//
// When an inbound email is accepted by the pipeline, we hand it off to
// Player One's standard `dispatchReplyFromConfig` -- the same entry point
// every other channel plugin (Telegram, Mattermost, Feishu, Matrix, Signal)
// uses. That call:
//   1. Fires the `message_received` plugin hook -- this is the hook every
//      flow-trigger system listens on. Once it fires, any flow with
//      `triggerSubscriptions: [{ channel: "email", accountId, ... }]`
//      gets dispatched and runs against the inbound.
//   2. Runs the agent's normal inbound processing (with our no-op dispatcher
//      so agent-generated replies don't actually go out; SMTP replies are
//      a separate path through this extension's outbound side).
//
// This makes "email" a first-class channel from the framework's perspective:
// flows subscribe to `channel.message` events on channel="email" exactly the
// way they subscribe to channel="telegram" today. Multiple flows can
// subscribe on the same account; multiple accounts can be configured side
// by side; flows can filter by accountId, from, subject, etc.

import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { unverifiedPeerId } from "player-one/plugin-sdk/routing";
import { normaliseAddress } from "./accounts.js";
import type { AcceptedInbound, AutoReplyOutcome } from "./inbound/pipeline.js";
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
 * The Player One plugin-event shape passed to `message_received` listeners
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
export function composeAgentBody(
  email: NormalisedInboundEmail,
  options: { senderUnverifiedReason?: string } = {},
): string {
  const originalBody = email.strippedBodyText || email.bodyText || "";
  const headerLines: string[] = [];
  // One line each: an encoded line break in a Subject or display name would
  // otherwise start a header line of the sender's choosing ("Auth: ...pass").
  const subject = oneLine(email.subject);
  if (subject) headerLines.push(`Subject: ${subject}`);
  const fromName = oneLine(email.from.name);
  const fromAddress = oneLine(email.from.address);
  if (fromName && fromAddress) headerLines.push(`From: ${fromName} <${fromAddress}>`);
  else if (fromAddress) headerLines.push(`From: ${fromAddress}`);
  const auth = email.authResults;
  if (auth) {
    headerLines.push(`Auth: dmarc=${auth.dmarc} spf=${auth.spf} dkim=${auth.dkim}`);
  }
  // A line of its own, present only on a downgrade, so the lines above stay
  // byte-identical for any flow that matches them: the From is on the
  // allowlist but the mail did not show it came from there
  // (security/sender-trust.ts).
  if (options.senderUnverifiedReason) {
    headerLines.push(`Sender trust: unverified (${options.senderUnverifiedReason})`);
  }
  if (headerLines.length === 0) return originalBody;
  return `${headerLines.join("\n")}\n\n${originalBody}`;
}

function oneLine(text: string | null | undefined): string {
  return (text ?? "").replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

/**
 * Strip a trailing RFC 3676 signature block (`--` or `-- ` on its own line)
 * when preparing plain sender-written reply text so short answers like
 * `1\n-- \nName` still resolve cleanly.
 */
function stripEmailSignature(text: string): string {
  const lines = text.split(/\r?\n/);
  const sigIndex = lines.findIndex((line, i) => i > 0 && /^--\s*$/.test(line));
  if (sigIndex < 0) return text;
  const kept = lines.slice(0, sigIndex).join("\n").replace(/\s+$/, "");
  return kept.length > 0 ? kept : text;
}

/** Ordered candidate parent Message-IDs: `In-Reply-To` first, then `References` newest-first. */
function collectReplyToIds(email: NormalisedInboundEmail): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (id: string | null | undefined) => {
    const trimmed = id?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  push(email.inReplyTo);
  for (let i = email.references.length - 1; i >= 0; i--) {
    push(email.references[i]);
  }
  return out;
}

/**
 * Is this address one of the gateway's configured owners
 * (`commands.ownerAllowFrom`, bare or `email:`-prefixed)? The account
 * allowlist is the other way an email address becomes the owner, and the
 * pipeline already answered that one. Compared without a `+tag` on either
 * side, as routing keys a correspondent: `owner+x@` claims to be `owner@`.
 */
function isConfiguredOwner(address: string, cfg: unknown): boolean {
  const entries = (cfg as { commands?: { ownerAllowFrom?: unknown } } | null)?.commands?.ownerAllowFrom;
  if (!address || !Array.isArray(entries)) return false;
  const wanted = normaliseAddress(address);
  return entries.some(
    (entry) => typeof entry === "string" && normaliseAddress(entry.trim().replace(/^email:/i, "")) === wanted,
  );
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
  // registered and when this email arrives (operator edits 1p.json).
  const cfg = await runtime.config.loadConfig();

  const fromAddress = email.from.address || "";
  const toAddress = email.to[0]?.address || "";

  // Sender trust (security/sender-trust.ts). Delivery is unchanged either
  // way; an unverified From only loses the owner authority it would lend.
  const trust = outcome.senderTrust;
  const senderUnverified = trust?.kind === "unverified";
  const downgraded = senderUnverified && (trust.allowlisted || isConfiguredOwner(fromAddress, cfg));
  const fromDomain = fromAddress.includes("@") ? fromAddress.slice(fromAddress.lastIndexOf("@") + 1) : "unknown";

  // Resolve bindings and the canonical sender-isolated session key through
  // the gateway. The pipeline deliberately has no access to live config.
  // A downgraded mail gets a session of its own: it claims to be the owner,
  // so in the owner's own email chat it would read the owner's transcript and
  // be answered in their thread.
  const route = runtime.channel.routing.resolveAgentRoute({
    cfg,
    channel: "email",
    accountId,
    peer: { kind: "direct", id: downgraded ? unverifiedPeerId(outcome.peer.id) : outcome.peer.id },
  });
  if ((route as typeof route & { dropped?: boolean }).dropped) {
    throw new Error(`email route rejected for account=${accountId}: matched binding agent is unavailable`);
  }

  if (downgraded) {
    console.log(
      `[email-channel] sender trust downgraded account=${accountId} dmarc=${email.authResults.dmarc} ` +
        `arc=${email.authHeader?.arc ?? "none"} requirement=${trust.requirement} ` +
        `authserv=${email.authHeader?.authServId ?? "none"} source=${email.raw.source} fromDomain=${fromDomain}`,
    );
  }

  const agentBody = composeAgentBody(email, downgraded ? { senderUnverifiedReason: trust.reason } : {});
  const plainBody = stripEmailSignature(email.strippedBodyText || email.bodyText || "");
  const replyToIds = collectReplyToIds(email);

  // Build the legacy MsgContext shape. finalizeInboundContext fills in the
  // BodyForAgent / BodyForCommands derived fields and normalises types.
  // The header-prefixed body goes to Body / BodyForAgent / CommandBody so
  // agents, flow triggers (text/textRegex), and command parsers all see
  // Subject / From / Auth. RawBody keeps the original unprefixed body, and
  // PlainBody carries the freshly written reply text without headers,
  // quoted thread history, or trailing signature for answer matchers.
  const ctx = runtime.channel.reply.finalizeInboundContext({
    Body: agentBody,
    BodyForAgent: agentBody,
    RawBody: email.bodyText || "",
    PlainBody: plainBody,
    CommandBody: agentBody,
    Subject: email.subject || "",
    From: fromAddress,
    To: toAddress,
    SessionKey: route.sessionKey,
    AccountId: route.accountId,
    ChatType: "direct" as const,
    SenderId: fromAddress,
    SenderName: email.from.name ?? undefined,
    Provider: "email" as const,
    Surface: "email" as const,
    MessageSid: email.messageId,
    MessageSidFull: email.messageId,
    ReplyToId: replyToIds[0],
    ...(replyToIds.length > 0 ? { ReplyToIds: replyToIds } : {}),
    // Email answers require a native reply (`In-Reply-To` or `References`
    // matching our delivered Message-ID): a bare `From` can be forged where
    // DMARC is absent or unavailable, so never fall back to sole-pending.
    RequireNativeReplyForAnswer: true,
    RootMessageId: email.threadRoot,
    Timestamp: email.date instanceof Date ? email.date.getTime() : Date.now(),
    OriginatingChannel: "email" as const,
    OriginatingTo: toAddress,
    // Email has no concept of @-mention -- the message is always for "us"
    // by virtue of being delivered to our inbox.
    WasMentioned: true,
    // No inbound email ever counts as the owner or carries command authority
    // (D-1211): stamp every email turn external and unauthorized for commands
    // at ingress, whatever DMARC or allowlists say.
    CommandAuthorized: false,
    SenderIsExternalUser: true,
    ...(senderUnverified ? { SenderIdentityUnverified: true } : {}),
    // The conversation a reply belongs to: the unverified one, so an email
    // answer threads and is recorded there, never in the owner's thread
    // (`buildToolContext` in channel.ts reads it).
    ...(downgraded ? { NativeChannelId: unverifiedPeerId(outcome.peer.id) } : {}),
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
