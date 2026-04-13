// Bounce / non-delivery report (NDR) classifier.
//
// Contract (SPEC): bounces are NEVER silently dropped. Every bounce is
// surfaced to the operator inbox, and if it can be tied to a task via the
// outbound Message-ID chain, that task is marked failed.
//
// This module does classification only. The caller (channel.ts in step 5)
// routes classified bounces to the operator-inbox adapter; auto-replies
// are processed as normal mail by default but can be filtered separately.

import type { BounceClassification, NormalisedInboundEmail } from "../types.js";

const MAILER_DAEMON_PATTERNS = [
  /^mailer-daemon@/i,
  /^postmaster@/i,
  /^mail-daemon@/i,
  /^bounce[@+]/i,
  /^bounces[@+]/i,
  /^noreply-daemon/i,
];

// Explicitly-null return paths (never the empty/absent header — that's just
// "no header set" and should not trigger bounce classification).
const NULL_RETURN_PATHS = new Set(["<>", "mailer-daemon"]);

const AUTO_REPLY_SUBJECT_HINTS = [
  /^(out of office|out-of-office|ooo)\b/i,
  /^auto(-|\s)?reply\b/i,
  /^automatic reply\b/i,
];

export function classifyBounce(msg: NormalisedInboundEmail): BounceClassification {
  // 1. Delivery-status MIME part — the canonical RFC 3464 marker.
  const contentType = (msg.headers["content-type"] ?? "").toLowerCase();
  const bodyHints = msg.bodyText.toLowerCase();
  if (
    contentType.includes("multipart/report") ||
    /report-type\s*=\s*"?delivery-status"?/i.test(contentType) ||
    bodyHints.includes("content-type: message/delivery-status")
  ) {
    return {
      kind: "bounce",
      originalMessageId: extractOriginalMessageId(msg.bodyText),
      diagnosticCode: extractDiagnosticCode(msg.bodyText),
    };
  }

  // 2. Return-Path: <> — envelope marker that this is a bounce. Some MTAs
  // only send this on delivery failures. Only fires when the header is
  // explicitly present (missing header is not a bounce signal).
  const rawReturnPath = msg.headers["return-path"];
  const returnPath = rawReturnPath != null ? rawReturnPath.trim().toLowerCase() : null;
  if (returnPath != null && NULL_RETURN_PATHS.has(returnPath)) {
    return {
      kind: "bounce",
      originalMessageId: extractOriginalMessageId(msg.bodyText),
      diagnosticCode: extractDiagnosticCode(msg.bodyText),
    };
  }

  // 3. Sender address matches daemon/postmaster pattern.
  const fromAddr = msg.from.address.toLowerCase();
  if (fromAddr && MAILER_DAEMON_PATTERNS.some((p) => p.test(fromAddr))) {
    return {
      kind: "bounce",
      originalMessageId: extractOriginalMessageId(msg.bodyText),
      diagnosticCode: extractDiagnosticCode(msg.bodyText),
    };
  }

  // 4. Auto-reply detection (doesn't block delivery but callers may want to
  // treat separately from real replies).
  const autoSubmitted = (msg.headers["auto-submitted"] ?? "").toLowerCase();
  if (autoSubmitted && autoSubmitted !== "no") {
    return { kind: "autoreply" };
  }
  if (AUTO_REPLY_SUBJECT_HINTS.some((p) => p.test(msg.subject))) {
    return { kind: "autoreply" };
  }

  return { kind: "delivery" };
}

function extractOriginalMessageId(body: string): string | null {
  // RFC 3464 delivery-status field.
  const match = body.match(/original-message-id:\s*<([^>]+)>/i);
  if (match) return match[1]!;
  // Some bounces put the original Message-ID in an X-Failed-Recipients
  // adjacent block or in the quoted body.
  const quoted = body.match(/^>?\s*message-id:\s*<([^>]+)>/im);
  if (quoted) return quoted[1]!;
  return null;
}

function extractDiagnosticCode(body: string): string | null {
  const match = body.match(/diagnostic-code:\s*(.+?)(?:\n[A-Z][a-z-]+:|$)/is);
  if (match) return match[1]!.trim().replace(/\s+/g, " ");
  const statusMatch = body.match(/status:\s*([0-9.]+)/i);
  if (statusMatch) return `status ${statusMatch[1]}`;
  return null;
}
