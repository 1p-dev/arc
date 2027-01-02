/** The entry's last lines: what the changes left as it was, and which accounts can add to a bill after them. */

import { accountUsableInArc } from "../../agents/auth-profiles/account-use-refusal.js";
import { accountOwnerBillingSetting } from "../../agents/auth-profiles/owner-billing-read.js";
import {
  accountUsedFor,
  perUseProviderOnPlanKey,
  readAccountPlace,
  storedProfileCanBill,
} from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { type AccountPool, DEFAULT_ACCOUNT_POOL_ID } from "../../agents/routing/pools-store.js";
import { accountDisplayName, authProfileDisplayName } from "../../canon/account-name.js";
import { providerConsumerLabel } from "../../canon/provider-account-subject.js";
import { accountConsentedForHarnessPool } from "../harness-pool/effective-pool.js";
import { readHarnessPoolRecordStrict } from "../harness-pool/list-store.js";
import { type EntryText, names, type Payers } from "./wording.js";

/** An account by the name the Accounts & Pools page shows. */
export function accountNameIn(store: AuthProfileStore, id: string): string {
  const credential = store.profiles[id];
  const email = credential && "email" in credential ? credential.email : undefined;
  return accountDisplayName({
    accountName: authProfileDisplayName(credential),
    email,
    providerName: providerConsumerLabel(credential?.provider),
  });
}

/** Whether Arc uses the account by itself for anything that bills: a chat's searches and pictures pay from its pool too. */
function billsByItself(store: AuthProfileStore, id: string, off: AccountPool["disabledKinds"]): boolean {
  const perUseModels = Object.entries(accountOwnerBillingSetting(store, id)?.models ?? {})
    .filter(([, entry]) => entry.mode === "pay_per_use")
    .map(([model]) => model);
  return (accountUsedFor({ store, profileId: id }) ?? []).some(
    ({ kind, routable, canBill }) =>
      routable &&
      off?.[kind] !== true &&
      // A model billed apart from its account can wait for a yes of its own.
      (canBill || perUseModels.some((model) => readAccountPlace(store, id, kind, model) !== "not_routable")),
  );
}

/** Whether a coding harness may use the account where it bills: with the yes given for that harness, or chat's. */
function billsInHarness(store: AuthProfileStore, id: string, harness: string): boolean {
  const read = readHarnessPoolRecordStrict(harness);
  const record = read.status === "present" ? read.record : undefined;
  return [undefined, perUseProviderOnPlanKey(store, id, "chat")].some(
    (provider) =>
      storedProfileCanBill(store, id, undefined, provider) &&
      accountConsentedForHarnessPool({ store, profileId: id, record, provider }),
  );
}

/**
 * The accounts a pool can pay from that can add to a bill. `harnesses`: the coding harnesses whose own yes counts for
 * the chats that pay from it.
 */
export function accountsBillingIn(
  poolId: string,
  harnesses: Iterable<string>,
  pools: readonly AccountPool[],
  store: AuthProfileStore,
): string[] {
  const pool = pools.find((candidate) => candidate.id === poolId);
  const off = pool?.disabledKinds;
  const running = off?.chat === true ? [] : [...harnesses];
  // Until the Default Pool is stored, every account serves in it.
  const ids = pool?.accountOrder ?? (poolId === DEFAULT_ACCOUNT_POOL_ID ? Object.keys(store.profiles) : []);
  return ids.filter((id) => {
    const paused = store.operatorDisabled?.[id];
    // An account paused until a time serves again after it.
    if (!store.profiles[id] || !accountUsableInArc(store, id) || (paused && paused.until === undefined)) {
      return false;
    }
    return billsByItself(store, id, off) || running.some((harness) => billsInHarness(store, id, harness));
  });
}

const PLAN = "if its provider sells extra usage.";

function billText(entries: readonly EntryText[], store: AuthProfileStore): string {
  const payers = entries.flatMap((entry): Payers[] => (entry.payers ? [entry.payers] : []));
  const billing = [...new Set(payers.flatMap((payer) => payer.billing))].map((id) => accountNameIn(store, id));
  const lists = [...new Set(payers.flatMap(({ ownLists }) => ownLists ?? []))];
  const unread = entries.some((entry) => entry.unread);
  const can = [
    ...(billing.length > 0 ? [`${names(billing)}.`] : []),
    ...(lists.length > 0 ? [`Any account in ${names(lists)} that bills per use.`] : []),
  ];
  if (can.length > 0) {
    const more = unread ? " Not everything could be read, so other accounts may too." : "";
    return `**Can add to a bill:** ${can.join(" ")}${more} A plan can also charge past its limits ${PLAN}`;
  }
  if (unread) {
    return "Not everything could be read, so an account that isn't named here may add to a bill.";
  }
  return payers.length > 0
    ? `None of the accounts Arc uses by itself in these pools is billed per use. A plan can still charge past its limits ${PLAN}`
    : "No other account pays because of this.";
}

/** Nothing where the entry only names what couldn't be read. */
export function whatStaysText(entries: readonly EntryText[], store: AuthProfileStore): string | undefined {
  const stays = "**The changes above left your account pools and the order of the accounts in them as they were.**";
  return entries.some((entry) => !entry.onlyUnread) ? `${stays}\n\n${billText(entries, store)}` : undefined;
}
