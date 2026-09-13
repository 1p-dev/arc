// The operator's dry run: what would this account's filters do with a message
// from X with subject Y?
//
// An operator tuning a rule should not have to send real mail to find out what
// it does, and on a live mailbox they often cannot: the sender they want to
// test is a customer, and the rule they are tuning is the one that decides
// whether the customer is heard.
//
// The message is synthesised from a short description rather than parsed from
// bytes, so a caller can pin SPF, DKIM and DMARC to any verdict without
// forging headers. It then goes through `evaluateFilters`, the same ordered
// gate the live pipeline walks, so the answer is the pipeline's answer.

import type { EmailFilterConfig, NormalisedInboundEmail } from "../types.js";
import { evaluateFilters, type FilterEvaluation } from "./filtering.js";

export type DryRunMessageInput = {
  from: string;
  fromName?: string;
  to?: string;
  subject?: string;
  body?: string;
  /** Extra raw headers, keyed lower case, exactly as the normaliser stores them. */
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; sizeBytes?: number; contentType?: string }>;
  spf?: NormalisedInboundEmail["authResults"]["spf"];
  dkim?: NormalisedInboundEmail["authResults"]["dkim"];
  dmarc?: NormalisedInboundEmail["authResults"]["dmarc"];
};

const SPF_VALUES = new Set(["pass", "fail", "softfail", "neutral", "none"]);
const DKIM_VALUES = new Set(["pass", "fail", "none"]);
const DMARC_VALUES = new Set(["pass", "fail", "quarantine", "reject", "none"]);

/**
 * An unset or unrecognised auth verdict is "none", the same value the
 * normaliser records when a message carries no Authentication-Results at all.
 */
function authValue<T extends string>(value: unknown, allowed: Set<string>, fallback: T): T {
  return typeof value === "string" && allowed.has(value) ? (value as T) : fallback;
}

export function buildDryRunMessage(input: DryRunMessageInput, accountId: string): NormalisedInboundEmail {
  const from = (input.from ?? "").trim().toLowerCase();
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.headers ?? {})) {
    if (typeof value === "string") {
      headers[key.trim().toLowerCase()] = value;
    }
  }
  if (from && !headers.from) {
    headers.from = input.fromName ? `${input.fromName} <${from}>` : from;
  }
  const body = input.body ?? "";
  return {
    messageId: `<dry-run-${Date.now()}@easy.local>`,
    threadRoot: `<dry-run-${Date.now()}@easy.local>`,
    inReplyTo: null,
    references: [],
    from: { address: from, name: input.fromName?.trim() || null },
    to: input.to ? [{ address: input.to.trim().toLowerCase(), name: null }] : [],
    cc: [],
    subject: input.subject ?? "",
    date: new Date(),
    bodyText: body,
    bodyHtml: null,
    strippedBodyText: body,
    attachments: (input.attachments ?? []).map((attachment) => ({
      filename: attachment.filename,
      contentType: attachment.contentType ?? "application/octet-stream",
      sizeBytes: typeof attachment.sizeBytes === "number" ? attachment.sizeBytes : 0,
      contentId: null,
    })),
    headers,
    authResults: {
      spf: authValue(input.spf, SPF_VALUES, "none"),
      dkim: authValue(input.dkim, DKIM_VALUES, "none"),
      dmarc: authValue(input.dmarc, DMARC_VALUES, "none"),
    },
    raw: { source: "webhook", accountId },
  };
}

export type FilterDryRunResult = FilterEvaluation & {
  accountId: string;
  message: { from: string; subject: string; bodySizeKb: number; attachments: number };
};

export function dryRunFilters(params: {
  accountId: string;
  filters: EmailFilterConfig;
  message: DryRunMessageInput;
}): FilterDryRunResult {
  const message = buildDryRunMessage(params.message, params.accountId);
  const evaluation = evaluateFilters(message, params.filters);
  return {
    ...evaluation,
    accountId: params.accountId,
    message: {
      from: message.from.address,
      subject: message.subject,
      bodySizeKb: Math.ceil(Buffer.byteLength(message.bodyText, "utf8") / 1024),
      attachments: message.attachments.length,
    },
  };
}
