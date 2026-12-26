/**
 * The `model-default` card's harness order (setting `harness-order`): a coding harness's own list of accounts, written so
 * that an account that can bill comes ahead of one of its provider that cannot. The same kind of card as a chat route's
 * and the provider order's: approving writes the order it carries. Raised only by the `harness_pools` tool
 * (`gateway/harness-pool/edits.ts` decides when); one that puts no such account ahead is written at once.
 *
 * The card carries the list it was raised on. At Allow the gateway reads it again (`gateway/harness-pool/request.ts`):
 * when an account came, went or bills another way, nothing is written and the card says to ask again.
 */

import { HARNESS_NAME_PATTERN } from "../agents/harness-scope.js";
import { type BillingPhrase, isBillingPhrase } from "./billing-phrase.js";

export const HARNESS_ORDER_SETTING = "harness-order";

/** One account of the list: its id, its name as the Accounts page gives it, and how it bills. */
export type HarnessAccountsOrderEntry = { profileId: string; label: string; phrase: BillingPhrase };

export type HarnessOrderRequestChange = {
  kind: "model-default";
  setting: typeof HARNESS_ORDER_SETTING;
  /** The provider of the first account put ahead, again as `model`, and the names of the accounts put ahead. */
  provider: string;
  model: string;
  label: string;
  /** The harness by its routing name, and by the name the pages give it. */
  harness: string;
  harnessLabel: string;
  /** The whole list as approving writes it. */
  accounts: HarnessAccountsOrderEntry[];
  /** The ids of the list as it read when the card was raised, in order. */
  before: string[];
};

const MAX_ACCOUNTS = 200;
const ID = /^[^\s]{1,200}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

function entriesOf(raw: unknown): HarnessAccountsOrderEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_ACCOUNTS) {
    return undefined;
  }
  const entries = raw.flatMap((item): HarnessAccountsOrderEntry[] => {
    const { profileId, label, phrase } = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const name = line(label, 120);
    return typeof profileId === "string" && ID.test(profileId) && name && isBillingPhrase(phrase)
      ? [{ profileId, label: name, phrase }]
      : [];
  });
  return entries.length === raw.length && new Set(entries.map((entry) => entry.profileId)).size === raw.length
    ? entries
    : undefined;
}

/** A harness order's card as the tool raises it, or the reason it is refused. */
export function normalizeHarnessOrderChange(
  raw: Record<string, unknown>,
): { ok: true; change: HarnessOrderRequestChange } | { ok: false; reason: string } {
  const harness = typeof raw.harness === "string" ? raw.harness.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const label = line(raw.label, 120);
  const harnessLabel = line(raw.harnessLabel, 80);
  if (!HARNESS_NAME_PATTERN.test(harness) || !ID.test(provider) || raw.model !== raw.provider) {
    return {
      ok: false,
      reason: "harness is a harness's routing name, provider a provider id, and model names it again",
    };
  }
  if (!label || !harnessLabel) {
    return { ok: false, reason: "label and harnessLabel are names, one short line each" };
  }
  const accounts = entriesOf(raw.accounts);
  const before = Array.isArray(raw.before) ? raw.before : [];
  if (
    !accounts ||
    before.length !== accounts.length ||
    !accounts.every((account) => before.includes(account.profileId))
  ) {
    return {
      ok: false,
      reason: "accounts is the whole list in its new order, and before the same ids as they read now",
    };
  }
  return {
    ok: true,
    change: {
      kind: "model-default",
      setting: HARNESS_ORDER_SETTING,
      provider,
      model: provider,
      label,
      harness,
      harnessLabel,
      accounts,
      before: before as string[],
    },
  };
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeHarnessOrderChangeAsked(change: HarnessOrderRequestChange): string {
  return `change the order of ${change.harnessLabel}'s own account list to ${change.accounts.map((account) => account.label).join(", ")}. This puts ${change.label}, which can add to your bill, ahead of accounts that can't. Chats that use an account pool aren't affected`;
}

/** What the asking agent is told once the card is settled. */
export function describeHarnessOrderOutcome(
  change: HarnessOrderRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const what = `putting ${change.label} ahead in ${change.harnessLabel}'s accounts`;
  switch (status) {
    case "approved":
      return `The operator approved your request: ${change.harnessLabel}'s own account list is now in the order you asked for. Continue the task.`;
    case "denied":
      return `The operator said no to ${what}. Nothing changed. Continue the task without it.`;
    case "expired":
      return `Nobody answered the request about ${what} in time, so nothing changed. Continue the task without it, and ask again only if you still need it.`;
  }
}
