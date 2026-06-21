// Outbound send adapter for the email channel.
//
// This is the seam that lets the agent's `message` tool actually SEND email.
// The host's createPluginHandler (easyclaw infra/outbound/deliver.ts) returns
// null unless the channel's outbound adapter implements `sendText`; without it
// `message({ channel: "email" })` throws "Outbound not configured for channel:
// email" (which is why agents used to fall back to raw smtplib).
//
// sendText maps the host ChannelOutboundContext onto EmailChannelRuntime.send,
// which goes through the existing nodemailer SMTP transport. So it works for
// the operator's own inbox AND any sending service's SMTP relay
// (Brevo/SendGrid/Mailgun/Postmark/SES) with no per-provider code.

import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import { createAttachedChannelResultAdapter } from "openclaw/plugin-sdk/channel-send-result";
import { getEmailChannelRuntime } from "./channel.js";

type Recipient = { address: string; name?: string };

/** Split a recipient string ("a@example.com, B <b@example.org>; c@example.net") into recipients. */
function parseRecipients(raw: string): Recipient[] {
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((tok) => {
      const m = tok.match(/^(.*?)\s*<([^>]+)>$/);
      return m ? { address: m[2]!.trim(), name: m[1]!.trim() || undefined } : { address: tok };
    });
}

/** Email requires a subject; derive one from the body when the agent gives none. */
function defaultSubject(body: string): string {
  const firstLine = (body.split(/\n/)[0] ?? "").trim();
  return firstLine ? firstLine.slice(0, 78) : "(no subject)";
}

async function sendViaRuntime(input: {
  accountId: string;
  to: Recipient[];
  cc?: Recipient[];
  bcc?: Recipient[];
  subject: string;
  body: string;
}): Promise<{ messageId: string }> {
  const runtime = getEmailChannelRuntime();
  if (!runtime) throw new Error("email channel runtime not initialised");
  const primary = input.to[0]!.address;
  // Derive the session key + build the message on each attempt so the lazy
  // start-then-retry below re-derives against a freshly started account.
  const build = () => ({
    sessionKey: runtime.sessionKeyForOutbound(input.accountId, primary),
    to: input.to,
    cc: input.cc && input.cc.length ? input.cc : undefined,
    bcc: input.bcc && input.bcc.length ? input.bcc : undefined,
    subject: input.subject,
    body: input.body,
  });
  try {
    return await runtime.send(input.accountId, build());
  } catch (err) {
    if (/account not started/.test((err as Error).message)) {
      await runtime.startAccount(input.accountId);
      return await runtime.send(input.accountId, build());
    }
    throw err;
  }
}

export const emailOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunkerMode: "markdown",
  textChunkLimit: 100_000,
  ...createAttachedChannelResultAdapter({
    channel: "email",
    sendText: async (ctx) => {
      const to = parseRecipients(ctx.to);
      if (to.length === 0) throw new Error("email sendText: no recipients in `to`");
      const accountId = ctx.accountId ?? getEmailChannelRuntime()?.listAccountIds()[0];
      if (!accountId) throw new Error("email sendText: no account id and no default account");
      // subject/cc/bcc are added to the host ChannelOutboundContext in easyclaw,
      // but the plugin compiles against the pinned openclaw dist which predates
      // them, so read them through a cast. At runtime the host populates them.
      const extra = ctx as { subject?: string; cc?: string; bcc?: string };
      const subject = extra.subject?.trim() || defaultSubject(ctx.text);
      const cc = extra.cc ? parseRecipients(extra.cc) : undefined;
      const bcc = extra.bcc ? parseRecipients(extra.bcc) : undefined;
      const outcome = await sendViaRuntime({ accountId, to, cc, bcc, subject, body: ctx.text });
      return { messageId: outcome.messageId };
    },
  }),
};
