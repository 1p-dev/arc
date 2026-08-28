// Filter pipeline.
//
// Ordered gate: sender-allow → DMARC → auto-submitted drop → list-unsubscribe
// drop → subject regex block → body regex block → attachment policy → rate
// limit.
//
// First reject wins. Returns FilterDecision with a stage tag so we can log
// WHY a message was dropped. Filter rejects are INFORMATIVE drops (spam,
// gated senders). Bounces are DIFFERENT — those go via bounce-classifier
// straight to the operator inbox before this pipeline runs.

import { extname } from "node:path";
import { canonicaliseSenders, checkAllowList } from "../security/sender-canonical.js";
import { enforceDmarc } from "../security/header-auth.js";
import type { EmailFilterConfig, FilterDecision, NormalisedInboundEmail } from "../types.js";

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

export function runFilters(
  msg: NormalisedInboundEmail,
  cfg: EmailFilterConfig,
  rateLimiter: RateLimiter,
): FilterDecision {
  const senders = canonicaliseSenders({
    from: msg.from.address ? { address: msg.from.address, name: msg.from.name } : null,
    headers: msg.headers,
  });

  // 1. sender-canonical + allowlist
  const allow = checkAllowList(senders, cfg.allowFrom);
  if (allow.outcome === "reject") {
    return { outcome: "reject", stage: "sender", reason: allow.reason };
  }

  // 2. DMARC
  const dmarc = enforceDmarc(msg.authResults, cfg.requireDmarc);
  if (dmarc.outcome === "reject") {
    return { outcome: "reject", stage: "dmarc", reason: dmarc.reason };
  }

  // 3. Auto-submitted drop (covers most vacation responders and server-side
  // auto-replies). Precedence: bulk catches mailing-list noise.
  if (cfg.rejectAutoSubmitted) {
    const autoSubmitted = (msg.headers["auto-submitted"] ?? "").toLowerCase();
    if (autoSubmitted && autoSubmitted !== "no") {
      return {
        outcome: "reject",
        stage: "autosubmitted",
        reason: `Auto-Submitted: ${autoSubmitted}`,
      };
    }
    const precedence = (msg.headers["precedence"] ?? "").toLowerCase();
    if (precedence === "bulk" || precedence === "junk" || precedence === "list") {
      return { outcome: "reject", stage: "autosubmitted", reason: `Precedence: ${precedence}` };
    }
  }

  // 4. List-Unsubscribe drop (catches marketing newsletters)
  if (cfg.rejectListUnsubscribe && msg.headers["list-unsubscribe"]) {
    return {
      outcome: "reject",
      stage: "list-unsubscribe",
      reason: "List-Unsubscribe header present",
    };
  }

  // 5. Subject regex blocks
  for (const pattern of cfg.blockSubject) {
    if (tryRegex(pattern).test(msg.subject)) {
      return { outcome: "reject", stage: "subject", reason: `subject matches ${pattern}` };
    }
  }

  // 6. Body regex blocks
  for (const pattern of cfg.blockBody) {
    if (tryRegex(pattern).test(msg.bodyText)) {
      return { outcome: "reject", stage: "body", reason: `body matches ${pattern}` };
    }
  }

  // 7. Attachment policy
  if (msg.attachments.length > 0) {
    const maxBytes = cfg.attachment.maxSizeMb * 1024 * 1024;
    for (const att of msg.attachments) {
      if (att.sizeBytes > maxBytes) {
        return {
          outcome: "reject",
          stage: "attachment",
          reason: `attachment ${att.filename} exceeds ${cfg.attachment.maxSizeMb}MB`,
        };
      }
      const ext = extname(att.filename).toLowerCase();
      if (ext && cfg.attachment.blockExt.map((e) => e.toLowerCase()).includes(ext)) {
        return {
          outcome: "reject",
          stage: "attachment",
          reason: `attachment extension ${ext} blocked`,
        };
      }
    }
  }

  // 8. Rate limit — LAST so we don't count rejected-upstream messages
  if (senders.primary) {
    const rate = rateLimiter.check(senders.primary);
    if (!rate.allowed) {
      return { outcome: "reject", stage: "rate", reason: rate.reason ?? "rate limit exceeded" };
    }
  }

  return { outcome: "accept" };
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
