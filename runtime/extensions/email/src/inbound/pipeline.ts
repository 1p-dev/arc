// Inbound pipeline orchestrator.
//
// Drives raw bytes through the full inbound sequence:
//   normalise → bounce classifier (early-exits to operator inbox for bounces)
//     → dedupe → security → filter → sender-peer derivation → accepted envelope.
//
// Contract:
// - Bounces NEVER reach the agent. They're emitted as OperatorAlert and the
//   pipeline returns a BounceOutcome so the caller (channel.ts in step 5)
//   can mark any linked task as failed.
// - Filter and security rejects ALSO emit operator alerts for visibility
//   but never silently drop (SPEC decision 5: no silent drops).
// - Accepted messages return a ready-to-dispatch envelope with a sender peer
//   so the channel layer can hand them into Player One's existing
//   debounce + route-resolution + queue pipeline.

import { logDomain } from "../log-address.js";
import type { OperatorAlertEmitter } from "../operator-alerts.js";
import { derivePeer, type SessionPeer } from "../route/session-key.js";
import { canonicaliseSenders } from "../security/sender-canonical.js";
import { assessSenderTrust, type SenderTrust } from "../security/sender-trust.js";
import type { NormalisedInboundEmail, ResolvedEmailAccount } from "../types.js";
import { classifyBounce } from "./bounce-classifier.js";
import { DedupeCache, hashBody } from "./dedupe.js";
import { runFilters, type RateLimiter } from "./filtering.js";
import { normaliseInbound, type RawInboundSource } from "./normalise.js";

export type AcceptedInbound = {
  outcome: "accept";
  message: NormalisedInboundEmail;
  peer: SessionPeer;
  /** Whether the From can be believed (`security/sender-trust.ts`). Absent means not assessed. */
  senderTrust?: SenderTrust;
};

export type RejectedInbound = {
  outcome: "reject";
  message: NormalisedInboundEmail;
  stage: "dedupe" | "filter" | "security" | "self-loop";
  reason: string;
};

export type BounceOutcome = {
  outcome: "bounce";
  message: NormalisedInboundEmail;
  originalOutboundMessageId: string | null;
  diagnosticCode: string | null;
};

export type AutoReplyOutcome = {
  outcome: "autoreply";
  message: NormalisedInboundEmail;
  peer: SessionPeer;
  senderTrust?: SenderTrust;
};

export type InboundOutcome = AcceptedInbound | RejectedInbound | BounceOutcome | AutoReplyOutcome;

export type PipelineContext = {
  account: ResolvedEmailAccount;
  dedupe: DedupeCache;
  rateLimiter: RateLimiter;
  alerts: OperatorAlertEmitter;
};

export async function runInboundPipeline(ctx: PipelineContext, input: RawInboundSource): Promise<InboundOutcome> {
  const message = await normaliseInbound(input);
  return processMessage(ctx, message);
}

/** Version that takes an already-normalised message, for tests. */
export async function processMessage(ctx: PipelineContext, message: NormalisedInboundEmail): Promise<InboundOutcome> {
  const senders = canonicaliseSenders({
    from: message.from.address ? { address: message.from.address, name: message.from.name } : null,
    headers: message.headers,
  });

  // 1. Bounce classification — EARLY EXIT.
  const bounce = classifyBounce(message);
  if (bounce.kind === "bounce") {
    await ctx.alerts.emit({
      kind: "bounce",
      accountId: ctx.account.accountId,
      inboundMessageId: message.messageId,
      subject: message.subject,
      sender: senders.primary || "unknown",
      originalOutboundMessageId: bounce.originalMessageId,
      reason: bounce.diagnosticCode ?? "delivery failed (no diagnostic code)",
      details: bounce.diagnosticCode ? { diagnosticCode: bounce.diagnosticCode } : undefined,
      markTaskFailed: ctx.account.bounce.markTaskFailed,
      occurredAt: new Date(),
    });
    return {
      outcome: "bounce",
      message,
      originalOutboundMessageId: bounce.originalMessageId,
      diagnosticCode: bounce.diagnosticCode,
    };
  }

  // 1b. Self-loop drop. If the canonicalised From matches the account's own
  // address, we're seeing our own outbound (Gmail "All Mail" leak, mail-loop
  // forwarder, alias bounce-back, etc.) being re-ingested. Drop here BEFORE
  // dedupe so the dedupe cache doesn't get poisoned with our own messageIds.
  // Bounces are already handled above; legitimate self-mail (operator emailing
  // themselves to test) is unusual enough that we choose silent loop-prevention
  // over the rare case.
  const accountAddress = ctx.account.address?.toLowerCase() ?? "";
  if (accountAddress && senders.primary && senders.primary === accountAddress) {
    console.log(
      `[email-channel] pipeline outcome=reject stage=self-loop reason=from matches account address account=${ctx.account.accountId} fromDomain=${logDomain(senders.primary)}`,
    );
    return {
      outcome: "reject",
      message,
      stage: "self-loop",
      reason: `inbound From (${senders.primary}) equals account address (${accountAddress})`,
    };
  }

  // 2. Dedupe (after bounce so duplicated NDRs still surface once).
  const bodyHash = hashBody(message.bodyText);
  if (!ctx.dedupe.record(message.messageId, bodyHash)) {
    return {
      outcome: "reject",
      message,
      stage: "dedupe",
      reason: "duplicate message (already seen)",
    };
  }

  // 3. Filter pipeline (includes security checks).
  const filterResult = runFilters(message, ctx.account.filters, ctx.rateLimiter);
  if (filterResult.outcome === "reject") {
    await ctx.alerts.emit({
      kind: filterResult.stage === "sender" || filterResult.stage === "dmarc" ? "security-reject" : "filter-reject",
      accountId: ctx.account.accountId,
      inboundMessageId: message.messageId,
      subject: message.subject,
      sender: senders.primary || "unknown",
      reason: filterResult.reason,
      details: { stage: filterResult.stage },
      occurredAt: new Date(),
    });
    return {
      outcome: "reject",
      message,
      stage: filterResult.stage === "sender" || filterResult.stage === "dmarc" ? "security" : "filter",
      reason: filterResult.reason,
    };
  }

  // 4. Project sender authority. The gateway route owns the session key.
  const peer = derivePeer(message, ctx.account);

  // Surface auth-result outcomes so listeners (operator log, dashboards,
  // flows) can see DMARC/SPF/DKIM without re-parsing headers. We log
  // regardless of acceptance so a downgrade from "strict" to "off" still
  // leaves an audit trail.
  console.log(
    `[email-channel] auth account=${ctx.account.accountId} dmarc=${message.authResults.dmarc} spf=${message.authResults.spf} dkim=${message.authResults.dkim} fromDomain=${logDomain(senders.primary)}`,
  );

  // Sender trust decides nothing about delivery: it travels with the message
  // so the dispatch can withhold owner authority from a From it cannot believe.
  const senderTrust = assessSenderTrust(message, ctx.account.filters);

  // 5. Auto-reply classification is informational — still routed, callers
  // may choose to elide agent run for autoreplies.
  if (bounce.kind === "autoreply") {
    return { outcome: "autoreply", message, peer, senderTrust };
  }

  return { outcome: "accept", message, peer, senderTrust };
}
