// Outbound send orchestrator.
//
// Single entry point `sendEmail(ctx, msg)` that:
//   1. Looks up the current thread record for the session key
//   2. Builds the threading headers (Message-ID, In-Reply-To, References)
//   3. Renders the markdown body to text+html
//   4. Calls the SMTP transport
//   5. Appends the sent message to the thread store
//
// Inputs are already resolved (account + transport + thread store). The
// channel.ts adapter assembles those from live config in step 5; tests can
// provide mocks directly.

import type { ThreadStore } from "../thread-store.js";
import type { ResolvedEmailAccount } from "../types.js";
import { renderBody } from "./render.js";
import type { SmtpSendResult, SmtpTransport } from "./smtp-adapter.js";
import { bracket, buildOutboundHeaders, unbracket } from "./threading.js";

export type OutboundSendInput = {
  /** Canonical session key, e.g. agent:main:email:thread:<root>. */
  sessionKey: string;
  to: Array<{ address: string; name?: string }>;
  cc?: Array<{ address: string; name?: string }>;
  bcc?: Array<{ address: string; name?: string }>;
  subject: string;
  /** Agent-authored body, markdown. */
  body: string;
  attachments?: Array<{
    filename: string;
    contentType: string;
    content: Buffer | string;
    /** Set for a picture embedded in the body (`<img src="cid:…">`): sent inline with this Content-ID. */
    cid?: string;
  }>;
  /** Optional extra headers (e.g. List-Id for mailing-list-style replies). */
  extraHeaders?: Record<string, string>;
};

export type OutboundSendContext = {
  account: ResolvedEmailAccount;
  transport: SmtpTransport;
  threadStore: ThreadStore;
};

export type OutboundSendOutcome = {
  messageId: string;
  smtp: SmtpSendResult;
};

export async function sendEmail(ctx: OutboundSendContext, msg: OutboundSendInput): Promise<OutboundSendOutcome> {
  if (msg.to.length === 0) {
    throw new Error("sendEmail: at least one recipient in `to` required");
  }

  const existing = await ctx.threadStore.get(msg.sessionKey);
  const fromDomain = extractDomain(ctx.account.address);
  const headers = buildOutboundHeaders(
    {
      inReplyTo: existing?.lastMessageId,
      references: existing?.references,
    },
    fromDomain,
  );

  const { text, html } = await renderBody(msg.body);

  const mergedHeaders: Record<string, string> = { ...msg.extraHeaders };
  for (const [k, v] of Object.entries(headers)) {
    if (v != null) mergedHeaders[k] = v;
  }

  const result = await ctx.transport.send({
    from: ctx.account.outbound.from,
    to: msg.to,
    cc: msg.cc,
    bcc: msg.bcc,
    subject: msg.subject,
    text,
    html,
    headers: mergedHeaders,
    ...(existing?.gmailThreadId ? { threadId: existing.gmailThreadId } : {}),
    attachments: msg.attachments,
  });

  const sentMessageId = unbracket(result.messageId || headers["Message-ID"]);
  await ctx.threadStore.append(
    msg.sessionKey,
    sentMessageId,
    result.threadId ? { gmailThreadId: result.threadId } : undefined,
  );

  return {
    messageId: bracket(sentMessageId),
    smtp: result,
  };
}

function extractDomain(address: string): string {
  const at = address.lastIndexOf("@");
  if (at === -1) return "localhost";
  return address.slice(at + 1).trim();
}
