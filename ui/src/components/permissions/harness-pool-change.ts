import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";

/**
 * A `harness-pool` permission request's change, as the card reads it off the wire: the `harness_pools` tool's add of an
 * account that bills, put to the operator (`runtime/src/canon/permission-requests-harness-pool.ts`). The card draws it
 * in `HarnessPoolTerms`.
 */

export interface HarnessPoolChange {
  kind: "harness-pool";
  /** The harness by its routing name, and by the name the pages give it ("Claude Code"). */
  harness: string;
  harnessLabel: string;
  profileId: string;
  provider: string;
  /** The account's name as Accounts shows it. */
  label: string;
  phrase: BillingPhrase;
  /** Where it goes in the list, from 0; absent: the end. */
  position?: number;
}

const line = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A `harness-pool` change off the wire, or undefined when it is not one this build can draw. */
export function readHarnessPoolChange(raw: Record<string, unknown>): HarnessPoolChange | undefined {
  const harness = line(raw.harness);
  const harnessLabel = line(raw.harnessLabel);
  const profileId = line(raw.profileId);
  const provider = line(raw.provider);
  const label = line(raw.label);
  const phrase = billingPhraseFromWire(raw.phrase);
  if (!harness || !harnessLabel || !profileId || !provider || !label || !phrase) return undefined;
  const position = typeof raw.position === "number" && Number.isInteger(raw.position) && raw.position >= 0 ? raw.position : undefined;
  return { kind: "harness-pool", harness, harnessLabel, profileId, provider, label, phrase, ...(position !== undefined ? { position } : {}) };
}

/** Where the account goes, as the card says it: the end of the list, or a place in it (from 1, as a person counts). */
export function harnessPoolPlace(change: Pick<HarnessPoolChange, "harnessLabel" | "position">): string {
  return change.position === undefined
    ? `It goes at the end of ${change.harnessLabel}'s accounts.`
    : `It goes in at place ${change.position + 1} of ${change.harnessLabel}'s accounts.`;
}
