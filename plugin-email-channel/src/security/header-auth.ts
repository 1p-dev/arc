// DMARC requirement enforcement based on the account's
// filters.requireDmarc config:
//   "none"       — never reject on DMARC
//   "pass"       — require Authentication-Results DMARC=pass
//   "quarantine" — allow "pass" and "quarantine"
//   "reject"     — allow "pass", "quarantine", "reject" (i.e. only "fail" is rejected)
//
// SPF and DKIM are informational in v1; we don't gate on them directly but
// expose them in auth results for downstream audit/telemetry.

import type { NormalisedInboundEmail } from "../types.js";

export type DmarcRequirement = "none" | "pass" | "quarantine" | "reject";

export type HeaderAuthOutcome =
  | { outcome: "accept" }
  | { outcome: "reject"; reason: string };

export function enforceDmarc(
  auth: NormalisedInboundEmail["authResults"],
  requirement: DmarcRequirement,
): HeaderAuthOutcome {
  if (requirement === "none") return { outcome: "accept" };

  const status = auth.dmarc;
  const allowed: Record<DmarcRequirement, ReadonlyArray<typeof status>> = {
    none: ["pass", "fail", "quarantine", "reject", "none"],
    pass: ["pass"],
    quarantine: ["pass", "quarantine"],
    reject: ["pass", "quarantine", "reject"],
  };

  const permitted = allowed[requirement];
  if (!permitted.includes(status)) {
    return {
      outcome: "reject",
      reason: `DMARC ${status} does not meet requirement ${requirement}`,
    };
  }
  return { outcome: "accept" };
}
