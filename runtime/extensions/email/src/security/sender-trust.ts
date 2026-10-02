// Sender trust: may this message's From be believed?
//
// The allowlist (`filters.allowFrom`) decides who gets in. Its exact addresses
// also decide who the owner is (the gateway reads them as the owner list), and
// a From line is only text the sender typed. So a message whose From is on the
// list still has to show that the sending domain vouched for it: the receiving
// server's DMARC verdict must be `pass`, or under `filters.trustRequiresDmarc`
// "not-fail" (the default) `none`. A forwarded message whose DMARC broke on the
// way still counts when the server sealed it itself, its ARC check passed,
// the sealer just below its own is one the account trusts
// (`filters.trustedArcSealers`, default Google and Microsoft) AND that sealer
// recorded DMARC pass at its own hop. `arc=pass` alone proves nothing: anyone
// can build a valid chain, and a mail relayed through Gmail by its own sender
// carries a genuine google.com seal over a DMARC fail. Microsoft 365 writes
// no authserv-id and no `arc=` result, so its mailboxes never take this path.
//
// A From naming more than one address, or a block of Authentication-Results
// that cannot be read with confidence, is never verified.
//
// This is a trust decision, not a filter. A message that fails is delivered
// exactly as before, to the agent and to flows; the dispatch marks it as from
// an unverified sender, so the gateway gives its From no owner authority.
//
// Only the receiving server's own Authentication-Results are read, the
// topmost block (inbound/auth-results.ts). On an IMAP account that is the
// mailbox provider's own. On a webhook account a
// relay may add none, and then the topmost header is whatever the sender
// wrote, so trust applies there only when the account names the authserv-id
// to expect; without one it is `unavailable` and nothing changes.

import { normaliseAddress } from "../accounts.js";
import type { EmailFilterConfig, NormalisedInboundEmail } from "../types.js";
import type { DmarcRequirement } from "./header-auth.js";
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

/** ARC sealers trusted to vouch for forwarded mail when none are configured: the `d=` of Google's and Microsoft 365's ARC-Seal. */
export const DEFAULT_TRUSTED_ARC_SEALERS = ["google.com", "microsoft.com"] as const;

/** `domain` is `parent` or a subdomain of it. */
function withinDomain(domain: string, parent: string): boolean {
  const want = parent.trim().toLowerCase().replace(/^\.+/, "");
  return Boolean(want) && (domain === want || domain.endsWith(`.${want}`));
}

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
  msg: Pick<NormalisedInboundEmail, "authResults" | "authHeader" | "from" | "raw" | "fromAddressCount">,
  filters: Pick<EmailFilterConfig, "trustRequiresDmarc" | "authServId" | "allowFrom" | "trustedArcSealers">,
): SenderTrust {
  const requirement = resolveSenderTrustRequirement(filters);
  if (requirement === "off") {
    return { kind: "verified", via: "off" };
  }
  const expectedAuthServId = filters.authServId?.trim().toLowerCase() || null;
  if (msg.raw.source === "webhook" && !expectedAuthServId) {
    return { kind: "unavailable" };
  }
  // Without a `+tag` too, as routing keys a correspondent: a forged
  // `owner+x@` claims to be `owner@` and must be kept apart as `owner@` would.
  const allowFrom = filters.allowFrom ?? [];
  const allowlisted =
    Boolean(msg.from.address) &&
    (matchesSenderPattern(msg.from.address, allowFrom) ||
      matchesSenderPattern(
        normaliseAddress(msg.from.address),
        allowFrom.map((entry) =>
          entry.includes("*") || entry.trim().startsWith("@") ? entry : normaliseAddress(entry),
        ),
      ));
  const unverified = (reason: string): SenderTrust => ({ kind: "unverified", reason, requirement, allowlisted });

  if ((msg.fromAddressCount ?? 1) > 1) {
    return unverified("the From names more than one address");
  }
  if (expectedAuthServId) {
    if (!msg.authHeader?.present) {
      return unverified(`no Authentication-Results from ${expectedAuthServId}`);
    }
    if (!msg.authHeader.authServId || !withinDomain(msg.authHeader.authServId, expectedAuthServId)) {
      return unverified(`topmost Authentication-Results is not from ${expectedAuthServId}`);
    }
  }
  if (msg.authHeader?.malformed) {
    return unverified("the Authentication-Results could not be read");
  }
  // Only `pass`, and under "not-fail" also `none` (no DMARC record), count.
  // Anything else the server recorded (fail, quarantine, reject, permerror,
  // temperror, a result it invented) leaves the From unconfirmed. The drop
  // filter's tiers (`requireDmarc`) are separate and unchanged.
  const dmarc = msg.authHeader?.dmarcResult ?? msg.authResults.dmarc;
  if (dmarc === "pass" || (dmarc === "none" && requirement === "not-fail")) {
    return { kind: "verified", via: "dmarc" };
  }
  const vouch = msg.authHeader?.arcVouch;
  const sealers = filters.trustedArcSealers ?? DEFAULT_TRUSTED_ARC_SEALERS;
  if (
    msg.authHeader?.arc === "pass" &&
    vouch?.dmarc === "pass" &&
    sealers.some((sealer) => withinDomain(vouch.sealer, sealer))
  ) {
    return { kind: "verified", via: "arc" };
  }
  return unverified(`DMARC ${dmarc} does not meet ${requirement}`);
}
