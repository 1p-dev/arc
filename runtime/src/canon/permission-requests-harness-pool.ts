/**
 * The `harness-pool` permission request: put an account that can bill into a coding harness's own list of accounts
 * (`gateway/harness-pool/list.ts`), put to the operator on a card in the chat. Raised only by the `harness_pools`
 * tool, whenever the operator asked for it, so it is not behind the switch for models outside routing: the card is the
 * operator's own yes on the terms, the yes billing uses take everywhere else (Frank, 2026-11-17: "anything can be put
 * if the user decides to"). An account that cannot bill needs no card: the tool adds it at once.
 *
 * Approving adds the account where the card says, with the yes recorded beside it (when, the card, how it billed); an
 * account that is gone, or bills another way than the card said, changes nothing. Until the card draws its own terms,
 * the question carries them: the account, how it bills, and that the harness then uses it by itself.
 */

import { HARNESS_NAME_PATTERN } from "../agents/harness-scope.js";
import { BILLING_PHRASE_LABELS, isBillingPhrase, phraseCanBill, type BillingPhrase } from "./billing-phrase.js";

export type HarnessPoolRequestChange = {
  kind: "harness-pool";
  /** The harness by its routing name (`claude`, `codex`), and by the name the pages give it ("Claude Code"). */
  harness: string;
  harnessLabel: string;
  /** The account, its provider and its name as the Accounts page names it. */
  profileId: string;
  provider: string;
  label: string;
  /** How the account bills: a billing phrase that can add to a bill. */
  phrase: BillingPhrase;
  /** Where it goes in the list, from 0; absent: the end. */
  position?: number;
  /** Which credential the account held when the card was raised (a fingerprint, never the key): another one under the same id changes nothing. */
  fingerprint?: string;
  /** Upstream service type behind a router ("claude", "codex", ...), when the account is router-derived. */
  routerType?: string;
  /** Router display name ("CLIProxyAPI"), when the account is router-derived. */
  routerLabel?: string;
};

const FINGERPRINT = /^[a-z]+:[0-9a-f]{16}$/u;
const ID = /^[^\s]{1,200}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

/** A `harness-pool` change as the tool raises it, or the reason it is refused. */
export function normalizeHarnessPoolRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessPoolRequestChange } | { ok: false; reason: string } {
  const harness = typeof raw.harness === "string" ? raw.harness.trim() : "";
  const profileId = typeof raw.profileId === "string" ? raw.profileId.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  if (!HARNESS_NAME_PATTERN.test(harness) || !ID.test(profileId) || !ID.test(provider)) {
    return {
      ok: false,
      reason: "harness is a harness's routing name, profileId an account id and provider its provider",
    };
  }
  const harnessLabel = line(raw.harnessLabel, 80);
  const label = line(raw.label, 120);
  if (!harnessLabel || !label) {
    return { ok: false, reason: "harnessLabel and label are names, one short line each" };
  }
  if (!isBillingPhrase(raw.phrase) || !phraseCanBill(raw.phrase)) {
    return {
      ok: false,
      reason: "phrase is how the account bills, one that can add to a bill: an account that cannot needs no card",
    };
  }
  const position = raw.position;
  if (
    position !== undefined &&
    !(typeof position === "number" && Number.isInteger(position) && position >= 0 && position < 1000)
  ) {
    return { ok: false, reason: "position is a place in the list, from 0" };
  }
  const fingerprint = raw.fingerprint;
  if (fingerprint !== undefined && !(typeof fingerprint === "string" && FINGERPRINT.test(fingerprint))) {
    return { ok: false, reason: "fingerprint is the fingerprint harnesses.pool.get gives" };
  }
  const routerType = raw.routerType !== undefined ? line(raw.routerType, 64) : undefined;
  if (raw.routerType !== undefined && !routerType) {
    return { ok: false, reason: "routerType is a short service name, one line" };
  }
  const routerLabel = raw.routerLabel !== undefined ? line(raw.routerLabel, 80) : undefined;
  if (raw.routerLabel !== undefined && !routerLabel) {
    return { ok: false, reason: "routerLabel is a short router name, one line" };
  }
  return {
    ok: true,
    change: {
      kind: "harness-pool",
      harness,
      harnessLabel,
      profileId,
      provider,
      label,
      phrase: raw.phrase,
      ...(position !== undefined ? { position } : {}),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      ...(routerType ? { routerType } : {}),
      ...(routerLabel ? { routerLabel } : {}),
    },
  };
}

/** How the account bills, as the end of "..., which <this>". */
function billingWords(phrase: BillingPhrase): string {
  return phrase === "pay_per_use" ? "bills per use" : `is ${BILLING_PHRASE_LABELS[phrase].toLowerCase()}`;
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeHarnessPoolChangeAsked(change: HarnessPoolRequestChange): string {
  return `add the account ${change.label}, which ${billingWords(change.phrase)}, to ${change.harnessLabel}'s accounts, so that ${change.harnessLabel} uses it by itself in the list's order`;
}

/** What the asking agent is told once the card is settled. */
export function describeHarnessPoolRequestOutcome(
  change: HarnessPoolRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  switch (status) {
    case "approved":
      return `The operator approved your request: ${change.label} is in ${change.harnessLabel}'s accounts, and ${change.harnessLabel} uses it in the list's order; it ${billingWords(change.phrase)}. Continue the task.`;
    case "denied":
      return `The operator said no to adding ${change.label} to ${change.harnessLabel}'s accounts. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to add ${change.label} to ${change.harnessLabel}'s accounts in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}
