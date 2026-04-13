// RFC 5322 threading headers.
//
// The root of a thread is the first Message-ID the chain ever saw. When we
// reply:
//   In-Reply-To: <last-message-id-in-thread>
//   References:  <...previous-References> + <last-message-id>
//
// Outbound needs to *add* the last message ID to References so downstream
// recipients can reconstruct the full chain. We also generate a fresh
// Message-ID for the reply itself.

import { randomBytes } from "node:crypto";

export type OutboundThreadContext = {
  /** Message-ID of the message we are replying to (no angle brackets). */
  inReplyTo?: string;
  /** Existing References chain (Message-IDs without angle brackets), oldest first. */
  references?: string[];
};

export type OutboundThreadHeaders = {
  "Message-ID": string;
  "In-Reply-To"?: string;
  References?: string;
};

export function generateMessageId(fromDomain: string): string {
  const rand = randomBytes(8).toString("hex");
  const ts = Date.now().toString(36);
  // Strip anything weird from the domain half.
  const domain = fromDomain.replace(/[^a-z0-9.-]/gi, "") || "localhost";
  return `<${ts}.${rand}@${domain}>`;
}

export function bracket(messageId: string): string {
  const trimmed = messageId.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed}>`;
}

export function unbracket(messageId: string): string {
  const trimmed = messageId.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function buildOutboundHeaders(
  ctx: OutboundThreadContext,
  fromDomain: string,
): OutboundThreadHeaders {
  const headers: OutboundThreadHeaders = {
    "Message-ID": generateMessageId(fromDomain),
  };

  if (ctx.inReplyTo) {
    headers["In-Reply-To"] = bracket(ctx.inReplyTo);
  }

  const refs: string[] = [];
  if (ctx.references && ctx.references.length > 0) {
    for (const ref of ctx.references) {
      refs.push(bracket(ref));
    }
  }
  if (ctx.inReplyTo) {
    const bracketed = bracket(ctx.inReplyTo);
    if (!refs.includes(bracketed)) {
      refs.push(bracketed);
    }
  }
  if (refs.length > 0) {
    headers.References = refs.join(" ");
  }

  return headers;
}

/**
 * Determine the thread root for storage given parsed inbound References and
 * In-Reply-To headers plus the message's own Message-ID.
 *
 * Priority: References[0] -> In-Reply-To -> Message-ID.
 */
export function resolveThreadRoot(params: {
  messageId: string;
  inReplyTo?: string | null;
  references?: string[] | null;
}): string {
  if (params.references && params.references.length > 0) {
    const first = params.references[0];
    if (first) return unbracket(first);
  }
  if (params.inReplyTo) return unbracket(params.inReplyTo);
  return unbracket(params.messageId);
}
