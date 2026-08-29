// DMARC requirement enforcement based on the account's
// filters.requireDmarc config.
//
// Tiers (increasing strictness; default is "not-fail"):
//
//   off         — never reject on DMARC. Opt-out for triage/migration only.
//   not-fail    — reject only explicit dmarc=fail. Accepts pass, quarantine,
//                 reject-policy, and "none" (no DMARC record published).
//                 Blocks forged mail from domains that DO publish DMARC
//                 without breaking small senders who don't. Good default.
//   quarantine  — require pass or quarantine. Rejects fail, reject-policy,
//                 and "none".
//   strict      — require pass only.
//
// SPF and DKIM are informational in v1; we don't gate on them directly but
// expose them in auth results for downstream audit/telemetry.

import type { NormalisedInboundEmail } from "../types.js";

export type DmarcRequirement = "off" | "not-fail" | "quarantine" | "strict";

export type HeaderAuthOutcome =
  | { outcome: "accept" }
  | { outcome: "reject"; reason: string };

type DmarcStatus = NormalisedInboundEmail["authResults"]["dmarc"];

const ALLOWED: Record<DmarcRequirement, ReadonlyArray<DmarcStatus>> = {
  off: ["pass", "fail", "quarantine", "reject", "none"],
  "not-fail": ["pass", "quarantine", "reject", "none"],
  quarantine: ["pass", "quarantine"],
  strict: ["pass"],
};

export function enforceDmarc(
  auth: NormalisedInboundEmail["authResults"],
  requirement: DmarcRequirement,
): HeaderAuthOutcome {
  if (requirement === "off") return { outcome: "accept" };

  const status = auth.dmarc;
  if (!ALLOWED[requirement].includes(status)) {
    return {
      outcome: "reject",
      reason: `DMARC ${status} does not meet requirement ${requirement}`,
    };
  }
  return { outcome: "accept" };
}
