// Normalise a raw IMAP-fetched or webhook-delivered email into our canonical
// NormalisedInboundEmail shape. Thin wrapper over mailparser.simpleParser()
// that extracts just the fields downstream stages care about.
//
// Does NOT run filters, bounce classification, or security checks. Those are
// separate stages in the inbound pipeline. This is pure I/O-free parsing.

import { createHash } from "node:crypto";
import { simpleParser, type ParsedMail } from "mailparser";
import { resolveThreadRoot, unbracket } from "../outbound/threading.js";
import type { NormalisedInboundEmail } from "../types.js";
import { stripQuotedText } from "./quote-strip.js";
import { stripTrackingLinks } from "./tracking-strip.js";

export type RawInboundSource =
  | { source: "imap"; accountId: string; raw: Buffer | string }
  | { source: "webhook"; accountId: string; raw: Buffer | string };

export async function normaliseInbound(input: RawInboundSource): Promise<NormalisedInboundEmail> {
  const parsed = await simpleParser(input.raw);
  return mapParsed(parsed, input.source, input.accountId);
}

export function mapParsed(parsed: ParsedMail, source: "imap" | "webhook", accountId: string): NormalisedInboundEmail {
  const messageId = unbracket(parsed.messageId ?? generatePlaceholderId(parsed));
  const references = toArray(parsed.references).map((r) => unbracket(r));
  const inReplyToRaw = parsed.inReplyTo ?? null;
  const inReplyTo = inReplyToRaw ? unbracket(inReplyToRaw) : null;

  const threadRoot = resolveThreadRoot({
    messageId,
    inReplyTo,
    references,
  });

  const headers = headersToObject(parsed.headers);
  // Only the TOPMOST Authentication-Results counts. The receiving server
  // prepends its own, so anything below it travelled with the message and
  // could have been written by the sender; merging them let a forged lower
  // "dmarc=pass" override the server's "dmarc=fail".
  const topAuthHeader = topmostHeaderValue(parsed.headers, "authentication-results");
  const authResults = parseAuthenticationResults(topAuthHeader ?? "");
  const authHeader = describeAuthenticationResults(topAuthHeader);

  return {
    messageId,
    threadRoot,
    inReplyTo,
    references,
    from: mapFirstAddress(parsed.from),
    to: mapAllAddresses(parsed.to),
    cc: mapAllAddresses(parsed.cc),
    subject: parsed.subject ?? "",
    date: parsed.date ?? new Date(),
    bodyText: parsed.text ?? "",
    bodyHtml: parsed.html === false ? null : (parsed.html ?? null),
    strippedBodyText: stripTrackingLinks(stripQuotedText(parsed.text ?? "")),
    attachments: (parsed.attachments ?? []).map((a) => ({
      filename: a.filename ?? "unnamed",
      contentType: a.contentType ?? "application/octet-stream",
      sizeBytes: a.size ?? 0,
      contentId: a.contentId ?? null,
    })),
    headers,
    authResults,
    authHeader,
    raw: { source, accountId },
  };
}

function generatePlaceholderId(parsed: ParsedMail): string {
  // Emails without a Message-ID are rare and malformed; dedupe still needs a
  // STABLE identifier, so derive it from the message's own content. The old
  // now+random id contradicted its own comment -- the same email got a fresh
  // identity on every normalise, so dedupe could never hold -- and tripped
  // the weak-randomness ratchet (temp-path-guard) when the email channel
  // moved into the gateway tree as a bundled extension.
  const digest = createHash("sha256")
    .update(parsed.date instanceof Date ? parsed.date.toISOString() : "")
    .update("\n")
    .update(parsed.subject ?? "")
    .update("\n")
    .update(parsed.from?.text ?? "")
    .update("\n")
    .update((parsed.text ?? "").slice(0, 512))
    .digest("hex")
    .slice(0, 24);
  return `no-id.${digest}@unknown`;
}

function toArray(v: string | string[] | undefined): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v;
  return v.split(/\s+/).filter(Boolean);
}

type AddrList = { address: string; name: string | null };

function mapFirstAddress(field: ParsedMail["from"]): AddrList {
  if (!field) return { address: "", name: null };
  const val = Array.isArray(field) ? field[0] : field;
  const first = val?.value?.[0];
  return {
    address: (first?.address ?? "").toLowerCase(),
    name: first?.name ?? null,
  };
}

function mapAllAddresses(field: ParsedMail["to"] | ParsedMail["cc"]): AddrList[] {
  if (!field) return [];
  const arr = Array.isArray(field) ? field : [field];
  const out: AddrList[] = [];
  for (const item of arr) {
    for (const entry of item.value ?? []) {
      if (!entry.address) continue;
      out.push({ address: entry.address.toLowerCase(), name: entry.name ?? null });
    }
  }
  return out;
}

function headersToObject(headers: ParsedMail["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of headers) {
    out[key.toLowerCase()] = typeof value === "string" ? value : stringify(value);
  }
  return out;
}

/**
 * Stringify a mailparser header value WITHOUT pulling in the rendered HTML.
 *
 * mailparser parses address headers (From, To, Sender, Reply-To, Return-Path)
 * into an object shaped roughly `{ value: [{address, name}, ...], html: "<span ...>", text: "Display <addr@x>, ..." }`.
 * JSON-stringifying that object dragged the `html` field into our raw-header
 * cache, where the sender canonicaliser's regex then matched `mp_address_group`
 * etc. as bogus "extra addresses" and rejected legitimate inbound mail.
 *
 * Preference order:
 *   1. plain string  -> use as-is
 *   2. object with `.text` (mailparser address header) -> use the clean text
 *   3. anything else -> JSON.stringify as a last-resort fallback
 */
function stringify(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const obj = v as { text?: unknown };
    if (typeof obj.text === "string" && obj.text.trim()) return obj.text;
  }
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * The first value of a header that may repeat. mailparser keeps a repeated
 * header as an array in wire order, so the first entry is the topmost line.
 */
function topmostHeaderValue(headers: ParsedMail["headers"], key: string): string | null {
  const value = headers.get(key);
  const first = Array.isArray(value) ? value[0] : value;
  if (first == null) return null;
  return typeof first === "string" ? first : stringify(first);
}

/**
 * RFC 5322 comments, removed before the header is read: Gmail writes the ARC
 * chain's own verdicts inside one (`arc=pass (i=1 spf=pass ... dmarc=pass)`),
 * and those are not this server's results.
 */
function withoutComments(header: string): string {
  let text = header;
  let previous = "";
  while (text !== previous) {
    previous = text;
    text = text.replace(/\([^()]*\)/g, " ");
  }
  return text;
}

/** Who wrote an Authentication-Results header, and its ARC verdict. */
export function describeAuthenticationResults(
  header: string | null,
): NonNullable<NormalisedInboundEmail["authHeader"]> {
  if (!header?.trim()) return { present: false, authServId: null, arc: "none" };
  const text = withoutComments(header);
  // The authserv-id is the first `;`-separated part, unless that part is
  // already a result (`spf=pass ...`), as in Microsoft 365's header.
  const first = text.split(";")[0]?.trim() ?? "";
  const authServId = first && !first.includes("=") ? (first.split(/\s+/)[0]?.toLowerCase() ?? null) : null;
  const arcMatch = /(?:^|[;\s])arc\s*=\s*([a-z]+)/i.exec(text);
  const arcStatus = arcMatch?.[1]?.toLowerCase();
  const arc = arcStatus === "pass" || arcStatus === "fail" ? arcStatus : "none";
  return { present: true, authServId: authServId || null, arc };
}

/**
 * Parse an RFC 8601 Authentication-Results header for SPF/DKIM/DMARC status.
 * Accepts the common comma/semicolon-separated form emitted by Gmail, Outlook,
 * and most MTAs. Non-present mechanisms default to "none". Comments are
 * ignored, so a verdict quoted inside one (Gmail's ARC summary) never counts.
 */
export function parseAuthenticationResults(header: string): NormalisedInboundEmail["authResults"] {
  const result = { spf: "none", dkim: "none", dmarc: "none" } as NormalisedInboundEmail["authResults"];
  if (!header) return result;
  const text = withoutComments(header);
  const mechRegex = /(?<![\w.-])(spf|dkim|dmarc)\s*=\s*([a-z]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = mechRegex.exec(text)) !== null) {
    const mech = m[1]!.toLowerCase() as "spf" | "dkim" | "dmarc";
    const status = m[2]!.toLowerCase();
    if (mech === "spf" && isSpfStatus(status)) {
      result.spf = status;
    } else if (mech === "dkim" && isDkimStatus(status)) {
      result.dkim = status;
    } else if (mech === "dmarc" && isDmarcStatus(status)) {
      result.dmarc = status;
    }
  }
  return result;
}

function isSpfStatus(s: string): s is NormalisedInboundEmail["authResults"]["spf"] {
  return s === "pass" || s === "fail" || s === "softfail" || s === "neutral" || s === "none";
}
function isDkimStatus(s: string): s is NormalisedInboundEmail["authResults"]["dkim"] {
  return s === "pass" || s === "fail" || s === "none";
}
function isDmarcStatus(s: string): s is NormalisedInboundEmail["authResults"]["dmarc"] {
  return s === "pass" || s === "fail" || s === "quarantine" || s === "reject" || s === "none";
}
