// Reading Authentication-Results (RFC 8601) and the ARC headers beside it.
//
// The receiving server prepends its own Authentication-Results, so only the
// TOP of the message can be its; a header further down travelled with the
// message and may be the sender's. What is read:
//
// - THE TOPMOST BLOCK. The first Authentication-Results header, and the ones
//   straight after it that come from the same server: the same authserv-id or
//   one beside it under the same parent (iCloud writes `dmarc.icloud.com`,
//   `spf.icloud.com` and others; OpenDKIM, OpenDMARC and OpenARC milters each
//   write their own header under one id). The block ends at the first header
//   from anywhere else. Within the block a repeated method takes its worst
//   result, so a sender's header that slipped in under the same id can add a
//   result the server did not write but never turn its "fail" into a "pass".
// - ENTRY STARTS ONLY. Each `;`-separated entry is read for the
//   `method=result` it starts with, after quoted strings and comments are
//   dropped in one quote-aware pass. Text a sender controls (a MAIL FROM local
//   part, a HELO name, a quoted reason) sits inside an entry, a comment or a
//   quoted string, and cannot start one of its own.
// - ARC, as evidence and not as a verdict. `arc=pass` means only that the
//   chain's signatures check out, and anyone can build a valid chain. What
//   counts is what the newest sealer BEFORE the receiving server recorded at
//   its own hop (its ARC-Authentication-Results, which its seal signs), and
//   who that sealer is; `security/sender-trust.ts` decides whom to believe.

import type { ParsedMail } from "mailparser";
import type { NormalisedInboundEmail } from "../types.js";

type AuthResults = NormalisedInboundEmail["authResults"];
type AuthHeader = NonNullable<NormalisedInboundEmail["authHeader"]>;

export type ParsedAuthResultsHeader = {
  /** Lowercased; null when the header starts with a result (Microsoft 365 writes no authserv-id). */
  authServId: string | null;
  /** The `method=result` each entry starts with, lowercased, in order. */
  entries: Array<{ method: string; result: string }>;
  /** An unterminated quoted string or comment: the header cannot be read with confidence. */
  malformed: boolean;
};

const ENTRY_START = /^([a-z][a-z0-9_-]*)(?:\s*\/\s*\d+)?\s*=\s*([a-z][a-z0-9_-]*)/i;

/**
 * One pass over the header: quoted strings and comments are dropped (a quote
 * inside a comment still quotes, so a `)` inside a quoted address does not end
 * the comment), a backslash escapes the next character, and only a top-level
 * `;` ends an entry.
 */
export function parseAuthResultsHeader(header: string): ParsedAuthResultsHeader {
  const segments: string[] = [];
  let current = "";
  let depth = 0;
  let inQuote = false;
  for (let index = 0; index < header.length; index += 1) {
    const ch = header[index];
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (inQuote) {
      if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      current += " ";
      continue;
    }
    if (depth > 0) {
      if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      continue;
    }
    if (ch === "(") {
      depth = 1;
      current += " ";
      continue;
    }
    if (ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);

  const first = segments[0]?.trim() ?? "";
  // The authserv-id is the first entry, unless that entry is already a result.
  const firstIsResult = ENTRY_START.test(first);
  const authServId = !firstIsResult && first ? (first.split(/\s+/)[0]?.toLowerCase() ?? null) : null;
  const entries: Array<{ method: string; result: string }> = [];
  for (const segment of firstIsResult ? segments : segments.slice(1)) {
    const match = ENTRY_START.exec(segment.trim());
    if (match?.[1] && match[2]) {
      entries.push({ method: match[1].toLowerCase(), result: match[2].toLowerCase() });
    }
  }
  return { authServId: authServId || null, entries, malformed: inQuote || depth > 0 };
}

// Worst first: within one block, a repeated method takes the first of these
// it carries. DKIM is the exception: each result is a separate signature, and
// one good signature is a pass whatever the others say (RFC 6376), so it takes
// the BEST.
const DMARC_ORDER = ["fail", "reject", "quarantine", "pass", "none"] as const;
const SPF_ORDER = ["fail", "softfail", "neutral", "pass", "none"] as const;
const DKIM_ORDER = ["pass", "fail", "none"] as const;
const ARC_ORDER = ["fail", "pass", "none"] as const;

function pick<T extends string>(order: readonly T[], seen: Set<string>): T {
  return order.find((status) => seen.has(status)) ?? order[order.length - 1];
}

export type MergedAuthResults = AuthResults & { arc: AuthHeader["arc"] };

export function mergeAuthResults(headers: readonly ParsedAuthResultsHeader[]): MergedAuthResults {
  const seen: Record<string, Set<string>> = { spf: new Set(), dkim: new Set(), dmarc: new Set(), arc: new Set() };
  for (const header of headers) {
    for (const { method, result } of header.entries) {
      seen[method]?.add(result);
    }
  }
  return {
    spf: pick(SPF_ORDER, seen.spf),
    dkim: pick(DKIM_ORDER, seen.dkim),
    dmarc: pick(DMARC_ORDER, seen.dmarc),
    arc: pick(ARC_ORDER, seen.arc),
  };
}

/** The server an authserv-id belongs to: its parent, when it has one with two labels or more. */
export function authServFamily(authServId: string | null): string | null {
  if (!authServId) {
    return null;
  }
  const labels = authServId.split(".").filter(Boolean);
  return labels.length >= 3 ? labels.slice(1).join(".") : labels.join(".");
}

function headerValues(headers: ParsedMail["headers"], key: string): string[] {
  const value = headers.get(key);
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return list.map((item) => (typeof item === "string" ? item : JSON.stringify(item)));
}

/** `tag=value` pairs of an ARC-Seal (or any DKIM-style tag list), lowercased tags. */
function tagList(value: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of value.split(";")) {
    const at = part.indexOf("=");
    if (at > 0) {
      tags.set(part.slice(0, at).trim().toLowerCase(), part.slice(at + 1).replace(/\s+/g, ""));
    }
  }
  return tags;
}

function instanceOf(value: string): number | null {
  const match = /^\s*i\s*=\s*(\d+)\s*;/i.exec(value);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

/**
 * What the newest sealer before the receiving server vouched for: who sealed
 * (`d=` of its ARC-Seal) and the DMARC result it recorded at its own hop.
 * Null when there is no such sealer or the chain is ambiguous (two sets
 * claiming one instance).
 */
function arcVouch(headers: ParsedMail["headers"], receiverFamily: string | null): AuthHeader["arcVouch"] {
  const seals = headerValues(headers, "arc-seal").map((value) => ({ i: instanceOf(value), tags: tagList(value) }));
  const results = headerValues(headers, "arc-authentication-results").map((value) => {
    const i = instanceOf(value);
    return { i, parsed: parseAuthResultsHeader(value.replace(/^\s*i\s*=\s*\d+\s*;/i, "")) };
  });
  const own = receiverFamily
    ? results.filter((row) => row.i !== null && authServFamily(row.parsed.authServId) === receiverFamily)
    : [];
  const instances = seals.map((seal) => seal.i).filter((i): i is number => i !== null);
  const judged = own.length > 0 ? Math.min(...own.map((row) => row.i!)) - 1 : Math.max(0, ...instances);
  if (judged < 1) {
    return null;
  }
  const seal = seals.filter((row) => row.i === judged);
  const recorded = results.filter((row) => row.i === judged);
  const sealer = seal[0]?.tags.get("d")?.toLowerCase();
  if (seal.length !== 1 || recorded.length !== 1 || !sealer || recorded[0].parsed.malformed) {
    return null;
  }
  return { sealer, dmarc: mergeAuthResults([recorded[0].parsed]).dmarc };
}

/** The message's own authentication, as its receiving server recorded it. */
export function readAuthentication(headers: ParsedMail["headers"]): {
  authResults: AuthResults;
  authHeader: AuthHeader;
} {
  const all = headerValues(headers, "authentication-results").map(parseAuthResultsHeader);
  const top = all[0];
  if (!top) {
    return {
      authResults: { spf: "none", dkim: "none", dmarc: "none" },
      authHeader: { present: false, authServId: null, arc: "none", malformed: false, arcVouch: null },
    };
  }
  const family = authServFamily(top.authServId);
  const block: ParsedAuthResultsHeader[] = [];
  for (const header of all) {
    if (authServFamily(header.authServId) !== family) {
      break;
    }
    block.push(header);
  }
  const merged = mergeAuthResults(block);
  return {
    authResults: { spf: merged.spf, dkim: merged.dkim, dmarc: merged.dmarc },
    authHeader: {
      present: true,
      authServId: top.authServId,
      arc: merged.arc,
      malformed: block.some((header) => header.malformed),
      arcVouch: arcVouch(headers, family),
    },
  };
}
