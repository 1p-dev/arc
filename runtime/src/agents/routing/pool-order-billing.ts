/**
 * What a change of an account pool's list means for the bill: said on the card an agent's change raises
 * (canon/permission-requests-pool-assign.ts), and judged again when the operator allows it.
 */
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { accountsPutAhead, describeHarnessPoolAccount } from "../../gateway/harness-pool/edits.js";
import { accountUseSubject } from "../auth-profiles/account-use-refusal.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { filterOutMachineProfiles } from "./pool-operator-write.js";

export type PoolBillFacts = Pick<PoolAssignRequestChange, "billsFirst" | "billsAdded" | "billsStay">;

/** The accounts that can bill which the change moves ahead of ones that cannot, adds, or leaves when one is taken out. */
export function poolBillFacts(
  store: AuthProfileStore,
  before: readonly string[],
  after: readonly string[],
): Required<PoolBillFacts> {
  const listed = (ids: readonly string[]) =>
    filterOutMachineProfiles(ids, store)
      .filter((id) => Object.hasOwn(store.profiles, id))
      .map((profileId) => ({ profileId, ...describeHarnessPoolAccount(store, profileId) }));
  const [was, now] = [listed(before), listed(after)];
  const bills = now.filter((account) => account.canBill);
  const taken = was.filter((account) => !account.canBill && !after.includes(account.profileId));
  const providersTaken = new Set(taken.map((account) => normalizeProviderIdForAuth(account.provider)));
  return {
    billsFirst: accountsPutAhead(was, now),
    billsAdded: bills.filter(({ profileId }) => !before.includes(profileId)).map(({ profileId }) => profileId),
    billsStay: bills
      .filter(
        ({ profileId, provider }) =>
          before.includes(profileId) && providersTaken.has(normalizeProviderIdForAuth(provider)),
      )
      .map(({ profileId }) => profileId),
  };
}

/** Whether the change means more for the bill now than its card said. */
export function poolBillsMoreThanAsked(now: Required<PoolBillFacts>, asked: PoolBillFacts): boolean {
  return (["billsFirst", "billsAdded", "billsStay"] as const).some((fact) =>
    now[fact].some((id) => !asked[fact]?.includes(id)),
  );
}

/** What the card needs besides the ids: every account's name, unless left out, and what the change means for the bill. */
export function poolListCardFacts(
  store: AuthProfileStore | null,
  before: readonly string[],
  after: readonly string[],
  opts: { withNames: boolean },
): PoolBillFacts & Pick<PoolAssignRequestChange, "accountNames"> {
  if (!store) {
    return {};
  }
  const facts = Object.entries(poolBillFacts(store, before, after)).filter(([, ids]) => ids.length > 0);
  const known = [...new Set([...after, ...before])].filter((id) => Object.hasOwn(store.profiles, id));
  return {
    ...(opts.withNames
      ? { accountNames: Object.fromEntries(known.map((id) => [id, accountUseSubject(store, id).slice(0, 120)])) }
      : {}),
    ...(Object.fromEntries(facts) as PoolBillFacts),
  };
}
