// Sender trust: may this message's From be believed?
//
// The allowlist (`filters.allowFrom`) decides who gets in. Its exact addresses
// also decide who the owner is (the gateway reads them as the owner list), and
// a From line is only text the sender typed. So a message whose From is on the
// list still has to show that the sending domain vouched for it: the receiving
// server's DMARC verdict must meet `filters.trustRequiresDmarc` (default
// "not-fail"), or the server must have accepted the message on ARC
// (`arc=pass`), which is how a forwarded message that broke DMARC on the way
// still counts.
//
// This is a trust decision, not a filter. A message that fails is delivered
// exactly as before, to the agent and to flows; the dispatch marks it as from
// an unverified sender, so the gateway gives its From no owner authority.
//
// Only the topmost Authentication-Results is read (see normalise.ts). On an
// IMAP account that is the mailbox provider's own. On a webhook account a
// relay may add none, and then the topmost header is whatever the sender
// wrote, so trust applies there only when the account names the authserv-id
// to expect; without one it is `unavailable` and nothing changes.

import type { EmailFilterConfig, NormalisedInboundEmail } from "../types.js";
import { enforceDmarc, type DmarcRequirement } from "./header-auth.js";
import { matchesSenderPattern } from "./sender-canonical.js";

export type SenderTrust =
  | { kind: "verified"; via: "dmarc" | "arc" | "off" }
  | {
      kind: "unverified";
      reason: string;
      requirement: DmarcRequirement;
      /** The From is on the account's allowlist, so this withholds trust it would have had. */
      allowlisted: boolean;
    }
  /** A webhook account with no authserv-id: verification cannot work there, so nothing changes. */
  | { kind: "unavailable" };

/** `filters.trustRequiresDmarc`, whose absence means "not-fail". */
export function resolveSenderTrustRequirement(
  filters: Pick<EmailFilterConfig, "trustRequiresDmarc">,
): DmarcRequirement {
  return filters.trustRequiresDmarc ?? "not-fail";
}

/** Sender verification cannot work on this account: webhook ingress with no authserv-id to expect. */
export function senderVerificationUnavailable(account: {
  inbound?: { mode: string } | undefined;
  filters: Pick<EmailFilterConfig, "trustRequiresDmarc" | "authServId">;
}): boolean {
  return (
    account.inbound?.mode === "webhook" &&
    !account.filters.authServId?.trim() &&
    resolveSenderTrustRequirement(account.filters) !== "off"
  );
}

export function assessSenderTrust(
  msg: Pick<NormalisedInboundEmail, "authResults" | "authHeader" | "from" | "raw">,
  filters: Pick<EmailFilterConfig, "trustRequiresDmarc" | "authServId" | "allowFrom">,
): SenderTrust {
  const requirement = resolveSenderTrustRequirement(filters);
  if (requirement === "off") {
    return { kind: "verified", via: "off" };
  }
  const expectedAuthServId = filters.authServId?.trim().toLowerCase() || null;
  if (msg.raw.source === "webhook" && !expectedAuthServId) {
    return { kind: "unavailable" };
  }
  const allowlisted = Boolean(msg.from.address) && matchesSenderPattern(msg.from.address, filters.allowFrom ?? []);
  const unverified = (reason: string): SenderTrust => ({ kind: "unverified", reason, requirement, allowlisted });

  if (expectedAuthServId) {
    if (!msg.authHeader?.present) {
      return unverified(`no Authentication-Results from ${expectedAuthServId}`);
    }
    if (msg.authHeader.authServId !== expectedAuthServId) {
      return unverified(`topmost Authentication-Results is not from ${expectedAuthServId}`);
    }
  }
  if (enforceDmarc(msg.authResults, requirement).outcome === "accept") {
    return { kind: "verified", via: "dmarc" };
  }
  if (msg.authHeader?.arc === "pass") {
    return { kind: "verified", via: "arc" };
  }
  return unverified(`DMARC ${msg.authResults.dmarc} does not meet ${requirement}`);
}
