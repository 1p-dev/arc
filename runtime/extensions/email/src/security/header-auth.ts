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
// SPF and DKIM have their own gate, `enforceSpf` / `enforceDkim`, with a
// shorter tier list because neither carries a quarantine verdict:
//
//   off       — never reject. Default: the result is still parsed, logged and
//               carried on the envelope, so a flow can decide for itself.
//   not-fail  — reject an explicit failure (spf: fail or softfail, dkim: fail).
//               A domain publishing no record yields "none", which passes.
//   strict    — require pass, so a missing record is a rejection too.

import type { NormalisedInboundEmail } from "../types.js";

export type DmarcRequirement = "off" | "not-fail" | "quarantine" | "strict";

export type HeaderAuthOutcome = { outcome: "accept" } | { outcome: "reject"; reason: string };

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

export type AuthRequirement = "off" | "not-fail" | "strict";

type SpfStatus = NormalisedInboundEmail["authResults"]["spf"];
type DkimStatus = NormalisedInboundEmail["authResults"]["dkim"];

const SPF_ALLOWED: Record<AuthRequirement, ReadonlyArray<SpfStatus>> = {
  off: ["pass", "fail", "softfail", "neutral", "none"],
  // softfail is a failure the sending domain asked us to treat softly. An
  // account that turned SPF on asked for the opposite, so it is rejected
  // here; "off" remains the way to let it through.
  "not-fail": ["pass", "neutral", "none"],
  strict: ["pass"],
};

const DKIM_ALLOWED: Record<AuthRequirement, ReadonlyArray<DkimStatus>> = {
  off: ["pass", "fail", "none"],
  "not-fail": ["pass", "none"],
  strict: ["pass"],
};

export function enforceSpf(
  auth: NormalisedInboundEmail["authResults"],
  requirement: AuthRequirement,
): HeaderAuthOutcome {
  if (requirement === "off") return { outcome: "accept" };
  const status = auth.spf;
  if (!SPF_ALLOWED[requirement].includes(status)) {
    return { outcome: "reject", reason: `SPF ${status} does not meet requirement ${requirement}` };
  }
  return { outcome: "accept" };
}

export function enforceDkim(
  auth: NormalisedInboundEmail["authResults"],
  requirement: AuthRequirement,
): HeaderAuthOutcome {
  if (requirement === "off") return { outcome: "accept" };
  const status = auth.dkim;
  if (!DKIM_ALLOWED[requirement].includes(status)) {
    return { outcome: "reject", reason: `DKIM ${status} does not meet requirement ${requirement}` };
  }
  return { outcome: "accept" };
}
