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
import { mergeAuthResults, parseAuthResultsHeader, readAuthentication } from "./auth-results.js";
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
  // Only the receiving server's own Authentication-Results count: the topmost
  // block, never a header further down, which may be the sender's
  // (inbound/auth-results.ts). Merging every header let a forged lower
  // "dmarc=pass" override the server's "dmarc=fail".
  const { authResults, authHeader } = readAuthentication(parsed.headers);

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
    fromAddressCount: countFromAddresses(parsed),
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
 * Every address the From header(s) name, groups included. mailparser keeps
 * only the last of two From headers, so the raw lines are counted too.
 */
function countFromAddresses(parsed: ParsedMail): number {
  const fromLines = (parsed.headerLines ?? []).filter((line) => line.key === "from").length;
  const values = parsed.from?.value ?? [];
  let addresses = 0;
  for (const entry of values) {
    const group = (entry as { group?: unknown[] }).group;
    addresses += Array.isArray(group) ? group.length : entry.address ? 1 : 0;
  }
  return Math.max(addresses, fromLines);
}

/** Who wrote one Authentication-Results header, and its ARC verdict. */
export function describeAuthenticationResults(
  header: string | null,
): Pick<NonNullable<NormalisedInboundEmail["authHeader"]>, "present" | "authServId" | "arc"> {
  if (!header?.trim()) {
    return { present: false, authServId: null, arc: "none" };
  }
  const parsed = parseAuthResultsHeader(header);
  return { present: true, authServId: parsed.authServId, arc: mergeAuthResults([parsed]).arc };
}

/**
 * The SPF, DKIM and DMARC results of one Authentication-Results header: the
 * `method=result` each entry starts with, quoted strings and comments dropped,
 * a repeated method taking its worst result (DKIM its best). A method the
 * header does not name is "none".
 */
export function parseAuthenticationResults(header: string): NormalisedInboundEmail["authResults"] {
  const merged = mergeAuthResults([parseAuthResultsHeader(header)]);
  return { spf: merged.spf, dkim: merged.dkim, dmarc: merged.dmarc };
}
