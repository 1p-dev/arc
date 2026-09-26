// Filter pipeline.
//
// Ordered gate, first reject wins:
//
//   sender-allow → sender-block → DMARC → SPF → DKIM → auto-submitted →
//   no-reply → bulk → list-unsubscribe → required subject → subject regex
//   block → body regex block → body size → attachment policy → rate limit
//
// Every gate is one entry in FILTER_STAGES below, so `runFilters` (the live
// path) and `evaluateFilters` (the operator's dry run) walk exactly the same
// list in exactly the same order. Two implementations would drift, and a dry
// run that disagrees with the live filter is worse than no dry run at all.
//
// Returns FilterDecision with a stage tag so we can log WHY a message was
// dropped. Filter rejects are INFORMATIVE drops (spam, gated senders).
// Bounces are DIFFERENT — those go via bounce-classifier straight to the
// operator inbox before this pipeline runs.
//
// Rate limiting is LAST and is the one stage with side effects: it counts the
// message. The dry run therefore never runs it against the live limiter.

import { extname } from "node:path";
import { enforceDkim, enforceDmarc, enforceSpf } from "../security/header-auth.js";
import {
  blockableAddresses,
  canonicaliseSenders,
  checkAllowList,
  matchesSenderPattern,
} from "../security/sender-canonical.js";
import type { EmailFilterConfig, FilterDecision, FilterStage, NormalisedInboundEmail } from "../types.js";

export type RateLimiterSnapshot = Record<string, { count: number; resetAt: number }>;

export class RateLimiter {
  private sender = new Map<string, { count: number; windowStart: number }>();
  private domain = new Map<string, { count: number; windowStart: number }>();

  constructor(
    private readonly perSender: { count: number; windowMs: number } | undefined,
    private readonly perDomain: { count: number; windowMs: number } | undefined,
    private readonly now: () => number = () => Date.now(),
  ) {}

  check(address: string): { allowed: boolean; reason?: string } {
    const t = this.now();
    if (this.perSender) {
      const r = bump(this.sender, address, t, this.perSender.windowMs);
      if (r.count > this.perSender.count) {
        return { allowed: false, reason: `sender rate limit (${this.perSender.count}/${this.perSender.windowMs}ms)` };
      }
    }
    if (this.perDomain) {
      const domain = address.split("@")[1] ?? "unknown";
      const r = bump(this.domain, domain, t, this.perDomain.windowMs);
      if (r.count > this.perDomain.count) {
        return {
          allowed: false,
          reason: `domain rate limit (${this.perDomain.count}/${this.perDomain.windowMs}ms)`,
        };
      }
    }
    return { allowed: true };
  }
}

function bump(
  map: Map<string, { count: number; windowStart: number }>,
  key: string,
  now: number,
  windowMs: number,
): { count: number; windowStart: number } {
  const existing = map.get(key);
  if (!existing || now - existing.windowStart >= windowMs) {
    const fresh = { count: 1, windowStart: now };
    map.set(key, fresh);
    return fresh;
  }
  existing.count++;
  return existing;
}

/** Addresses that never reach a human: the sender cannot read a reply. */
const NO_REPLY_LOCAL_PARTS = new Set(["no-reply", "noreply", "do-not-reply", "donotreply"]);

const BULK_PRECEDENCE = new Set(["bulk", "junk", "list"]);

/**
 * Did the message carry one of the RFC 2369 list headers?
 *
 * mailparser folds `List-Id`, `List-Unsubscribe` and the rest of that family
 * into a SINGLE parsed `list` header object, so `headers["list-id"]` and
 * `headers["list-unsubscribe"]` are empty on a real message even when the wire
 * carried them. The normaliser stores that object's JSON under `headers.list`.
 *
 * Both shapes are read: the raw header when something put one there (a
 * hand-built fixture, or a relay that hands the headers over untouched), and
 * the folded object otherwise, which is the shape every real inbound actually
 * arrives in. Reading only the raw header is how `rejectListUnsubscribe` came
 * to be an option an operator could switch on that would then never fire.
 */
function hasListHeader(headers: Record<string, string>, key: "id" | "unsubscribe"): boolean {
  if (headers[`list-${key}`]?.trim()) {
    return true;
  }
  const folded = headers.list;
  if (!folded?.trim()) {
    return false;
  }
  try {
    const parsed = JSON.parse(folded) as Record<string, unknown> | null;
    return Boolean(parsed && typeof parsed === "object" && parsed[key]);
  } catch {
    return false;
  }
}

type FilterInput = {
  msg: NormalisedInboundEmail;
  cfg: EmailFilterConfig;
  senders: ReturnType<typeof canonicaliseSenders>;
  /** Absent in a dry run: the limiter counts, so it is never touched there. */
  rateLimiter?: RateLimiter;
};

type StageVerdict = { outcome: "accept" } | { outcome: "skip" } | { outcome: "reject"; reason: string };

type FilterStageDefinition = {
  stage: FilterStage;
  /** The config key an operator changes to alter this stage's verdict. */
  option: string;
  run: (input: FilterInput) => StageVerdict;
};

const OFF: StageVerdict = { outcome: "skip" };
const PASS: StageVerdict = { outcome: "accept" };

/**
 * The gate, in order. Adding an option means adding an entry here and nothing
 * else: the live filter, the dry run and the operator-facing stage list all
 * read this array.
 */
export const FILTER_STAGES: readonly FilterStageDefinition[] = [
  {
    stage: "sender",
    option: "allowFrom",
    run: ({ cfg, senders }) => {
      if (!cfg.allowFrom?.length) return OFF;
      const allow = checkAllowList(senders, cfg.allowFrom);
      return allow.outcome === "reject" ? { outcome: "reject", reason: allow.reason } : PASS;
    },
  },
  {
    stage: "blocked-sender",
    option: "blockFrom",
    run: ({ cfg, senders }) => {
      if (!cfg.blockFrom?.length) return OFF;
      const blockFrom = cfg.blockFrom ?? [];
      // The wider set: From, Sender AND Reply-To. A banned party must not slip
      // through by sitting in Reply-To behind a clean From, even though
      // allowFrom deliberately does not read that header.
      const blocked = blockableAddresses(senders).filter((address) => matchesSenderPattern(address, blockFrom));
      return blocked.length > 0 ? { outcome: "reject", reason: `sender in blockFrom: ${blocked.join(", ")}` } : PASS;
    },
  },
  {
    stage: "dmarc",
    option: "requireDmarc",
    run: ({ msg, cfg }) => {
      if (!cfg.requireDmarc || cfg.requireDmarc === "off") return OFF;
      const result = enforceDmarc(msg.authResults, cfg.requireDmarc);
      return result.outcome === "reject" ? { outcome: "reject", reason: result.reason } : PASS;
    },
  },
  {
    stage: "spf",
    option: "requireSpf",
    run: ({ msg, cfg }) => {
      if (!cfg.requireSpf || cfg.requireSpf === "off") return OFF;
      const result = enforceSpf(msg.authResults, cfg.requireSpf);
      return result.outcome === "reject" ? { outcome: "reject", reason: result.reason } : PASS;
    },
  },
  {
    stage: "dkim",
    option: "requireDkim",
    run: ({ msg, cfg }) => {
      if (!cfg.requireDkim || cfg.requireDkim === "off") return OFF;
      const result = enforceDkim(msg.authResults, cfg.requireDkim);
      return result.outcome === "reject" ? { outcome: "reject", reason: result.reason } : PASS;
    },
  },
  {
    // Covers most vacation responders and server-side auto-replies.
    stage: "autosubmitted",
    option: "rejectAutoSubmitted",
    run: ({ msg, cfg }) => {
      if (!cfg.rejectAutoSubmitted) return OFF;
      const autoSubmitted = (msg.headers["auto-submitted"] ?? "").toLowerCase();
      if (autoSubmitted && autoSubmitted !== "no") {
        return { outcome: "reject", reason: `Auto-Submitted: ${autoSubmitted}` };
      }
      // Historical overlap: this stage has always caught Precedence too, and
      // an account that relies on it must keep being covered when rejectBulk
      // is left off.
      const precedence = (msg.headers["precedence"] ?? "").toLowerCase();
      if (BULK_PRECEDENCE.has(precedence)) {
        return { outcome: "reject", reason: `Precedence: ${precedence}` };
      }
      return PASS;
    },
  },
  {
    stage: "noreply",
    option: "rejectNoReply",
    run: ({ cfg, senders }) => {
      if (!cfg.rejectNoReply) return OFF;
      const address = senders.primary;
      if (!address) return PASS;
      const localPart = address.split("@")[0] ?? "";
      return NO_REPLY_LOCAL_PARTS.has(localPart)
        ? { outcome: "reject", reason: `sender is a no-reply address: ${address}` }
        : PASS;
    },
  },
  {
    stage: "bulk",
    option: "rejectBulk",
    run: ({ msg, cfg }) => {
      if (!cfg.rejectBulk) return OFF;
      const precedence = (msg.headers["precedence"] ?? "").toLowerCase();
      if (BULK_PRECEDENCE.has(precedence)) {
        return { outcome: "reject", reason: `Precedence: ${precedence}` };
      }
      if (hasListHeader(msg.headers, "id")) {
        return { outcome: "reject", reason: "List-Id header present" };
      }
      return PASS;
    },
  },
  {
    // Catches marketing newsletters.
    stage: "list-unsubscribe",
    option: "rejectListUnsubscribe",
    run: ({ msg, cfg }) => {
      if (!cfg.rejectListUnsubscribe) return OFF;
      return hasListHeader(msg.headers, "unsubscribe")
        ? { outcome: "reject", reason: "List-Unsubscribe header present" }
        : PASS;
    },
  },
  {
    stage: "subject-required",
    option: "requireSubject",
    run: ({ msg, cfg }) => {
      const requireSubject = cfg.requireSubject ?? [];
      if (requireSubject.length === 0) return OFF;
      for (const pattern of requireSubject) {
        if (tryRegex(pattern).test(msg.subject)) return PASS;
      }
      return {
        outcome: "reject",
        reason: `subject matches none of requireSubject: ${requireSubject.join(", ")}`,
      };
    },
  },
  {
    stage: "subject",
    option: "blockSubject",
    run: ({ msg, cfg }) => {
      if (!cfg.blockSubject?.length) return OFF;
      for (const pattern of cfg.blockSubject) {
        if (tryRegex(pattern).test(msg.subject)) {
          return { outcome: "reject", reason: `subject matches ${pattern}` };
        }
      }
      return PASS;
    },
  },
  {
    stage: "body",
    option: "blockBody",
    run: ({ msg, cfg }) => {
      if (!cfg.blockBody?.length) return OFF;
      for (const pattern of cfg.blockBody) {
        if (tryRegex(pattern).test(msg.bodyText)) {
          return { outcome: "reject", reason: `body matches ${pattern}` };
        }
      }
      return PASS;
    },
  },
  {
    stage: "body-size",
    option: "maxBodyKb",
    run: ({ msg, cfg }) => {
      if (!cfg.maxBodyKb) return OFF;
      const sizeKb = Math.ceil(Buffer.byteLength(msg.bodyText ?? "", "utf8") / 1024);
      return sizeKb > cfg.maxBodyKb
        ? { outcome: "reject", reason: `body ${sizeKb}KB exceeds maxBodyKb ${cfg.maxBodyKb}` }
        : PASS;
    },
  },
  {
    stage: "attachment",
    option: "attachment",
    run: ({ msg, cfg }) => {
      if (msg.attachments.length === 0) return OFF;
      const maxBytes = cfg.attachment.maxSizeMb * 1024 * 1024;
      const blockExt = cfg.attachment.blockExt.map((e) => e.toLowerCase());
      for (const att of msg.attachments) {
        if (att.sizeBytes > maxBytes) {
          return {
            outcome: "reject",
            // The reason is logged, so it gives the size and never the attachment's file name.
            reason: `attachment of ${att.sizeBytes} bytes exceeds ${cfg.attachment.maxSizeMb}MB`,
          };
        }
        const ext = extname(att.filename).toLowerCase();
        if (ext && blockExt.includes(ext)) {
          return { outcome: "reject", reason: `attachment extension ${ext} blocked` };
        }
      }
      return PASS;
    },
  },
  {
    // LAST so we don't count rejected-upstream messages.
    stage: "rate",
    option: "rateLimit",
    run: ({ senders, rateLimiter }) => {
      if (!rateLimiter || !senders.primary) return OFF;
      const rate = rateLimiter.check(senders.primary);
      return rate.allowed ? PASS : { outcome: "reject", reason: rate.reason ?? "rate limit exceeded" };
    },
  },
];

export function runFilters(
  msg: NormalisedInboundEmail,
  cfg: EmailFilterConfig,
  rateLimiter: RateLimiter,
): FilterDecision {
  const input: FilterInput = {
    msg,
    cfg,
    senders: canonicaliseSenders({
      from: msg.from.address ? { address: msg.from.address, name: msg.from.name } : null,
      headers: msg.headers,
    }),
    rateLimiter,
  };
  for (const definition of FILTER_STAGES) {
    const verdict = definition.run(input);
    if (verdict.outcome === "reject") {
      return { outcome: "reject", stage: definition.stage, reason: verdict.reason };
    }
  }
  return { outcome: "accept" };
}

export type FilterStageReport = {
  stage: FilterStage;
  option: string;
  /** "off" when the option is not configured, so nothing was tested. */
  outcome: "accept" | "reject" | "off";
  reason?: string;
};

export type FilterEvaluation = {
  outcome: "accept" | "reject";
  /** The stage that rejected, when one did. */
  stage?: FilterStage;
  reason?: string;
  /** Every stage's verdict, in gate order, including the ones not reached. */
  stages: FilterStageReport[];
  /** The parsed Authentication-Results the three auth gates read. */
  authResults: NormalisedInboundEmail["authResults"];
  /**
   * The addresses the two sender gates read, reported apart because they read
   * a different span: `all` is From and Sender, which allowFrom gates, and
   * `replyTo` joins it only for blockFrom.
   */
  senders: { primary: string; all: string[]; replyTo: string[] };
};

/**
 * What this account's filters would do with this message, without sending it.
 *
 * Walks the same gate as `runFilters` and reports every stage, so an operator
 * testing a rule sees which option would have fired and which options are not
 * configured at all. Stages after the first reject are reported as not
 * reached: the live filter stops there, and pretending otherwise would invite
 * the operator to fix the wrong rule.
 *
 * The rate limiter is deliberately not run: it counts, and a dry run must not
 * consume a real sender's budget.
 */
export function evaluateFilters(msg: NormalisedInboundEmail, cfg: EmailFilterConfig): FilterEvaluation {
  const senders = canonicaliseSenders({
    from: msg.from.address ? { address: msg.from.address, name: msg.from.name } : null,
    headers: msg.headers,
  });
  const input: FilterInput = { msg, cfg, senders };
  const stages: FilterStageReport[] = [];
  let rejected: { stage: FilterStage; reason: string } | null = null;
  for (const definition of FILTER_STAGES) {
    if (rejected) {
      break;
    }
    const verdict = definition.run(input);
    if (verdict.outcome === "reject") {
      rejected = { stage: definition.stage, reason: verdict.reason };
      stages.push({ stage: definition.stage, option: definition.option, outcome: "reject", reason: verdict.reason });
      continue;
    }
    stages.push({
      stage: definition.stage,
      option: definition.option,
      outcome: verdict.outcome === "skip" ? "off" : "accept",
    });
  }
  return {
    outcome: rejected ? "reject" : "accept",
    ...(rejected ? { stage: rejected.stage, reason: rejected.reason } : {}),
    stages,
    authResults: msg.authResults,
    senders: { primary: senders.primary, all: [...senders.all], replyTo: [...senders.replyTo] },
  };
}

function tryRegex(pattern: string): RegExp {
  try {
    // Support inline flag syntax like `(?i)foo` — common in filter configs
    // copied from grep/PCRE. JS regex uses flags instead.
    const inline = pattern.match(/^\(\?([a-z]+)\)(.*)$/);
    if (inline) {
      return new RegExp(inline[2]!, inline[1]!);
    }
    return new RegExp(pattern);
  } catch {
    // Invalid config regex: match nothing rather than throw during hot path.
    return /^\b$/;
  }
}
