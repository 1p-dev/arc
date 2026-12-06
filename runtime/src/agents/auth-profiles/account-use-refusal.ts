/**
 * The Use in Arc decider and what it reads (T-1206): one switch of an account other than "Let my agents use it", its
 * provider's catalogue facts, `accountUsableInArc` and `accountUseRefusal`, the one decider the verdict, the account
 * order, the routability readers, provider access, the harness pools and the credential hand-out ask.
 *
 * A leaf: it imports the canon, the catalogue and the store's types, never the plugin runtime, so the routing core that
 * asks it on every turn loads nothing more (`account-use-refusal.guard.test.ts`). The agents switch, whose default may
 * come from a harness extension, is read in `account-use.ts`, which re-exports everything here.
 */

import {
  type AccountUseSwitch,
  type AccountUseProviderFacts,
  type AccountUseState,
  ACCOUNT_USE_STORE_KEYS,
  resolveAccountUse,
} from "../../canon/account-use.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  type AccountUseRefusal,
  type AvailabilityContext,
  formatAvailabilityExplanation,
} from "../../canon/availability-verdict.js";
import { providerAccountSubject } from "../../canon/provider-account-subject.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export type AccountUseStore = Pick<AuthProfileStore, "profiles" | "arcUse" | "agentUse" | "unattendedUse" | "othersUse">;

/**
 * Whether a warning the catalogue scopes to `subscription` reaches this account: a sign-in or plan, by canon
 * `account-kind.ts`, or a router copy, which reads as a subscription. Unknown (no credential): yes.
 */
function warningReachesAccount(provider: string, credential: AuthProfileCredential | undefined): boolean {
  if (!credential) {
    return true;
  }
  if (isVirtualAccountCredential(credential)) {
    return true;
  }
  return accountKindForCredential(provider, credential) === "subscription";
}

/**
 * What `provider`'s catalogue file says of one switch on its accounts, or undefined when it says nothing. With the
 * account's credential, a warning scoped to subscriptions (`arcUseWarningAppliesTo`) leaves out an API key.
 */
export function accountUseProviderFacts(
  provider: string,
  kind: Exclude<AccountUseSwitch, "agents">,
  credential?: AuthProfileCredential,
): AccountUseProviderFacts | undefined {
  const account = curatedProviderAccount(provider);
  if (!account) {
    return undefined;
  }
  const checkedAt = account.termsCheckedAt;
  let facts: AccountUseProviderFacts;
  if (kind === "arc") {
    const links = account.arcUseWarningLinks;
    const warning =
      account.arcUseWarning &&
      (account.arcUseWarningAppliesTo !== "subscription" || warningReachesAccount(provider, credential))
        ? account.arcUseWarning
        : undefined;
    facts = {
      ...(account.arcUseDefault ? { default: account.arcUseDefault } : {}),
      ...(warning ? { warning } : {}),
      ...(warning && links ? { warningLinks: { label: links.label, urls: [...links.urls] } } : {}),
    };
  } else if (kind === "unattended") {
    facts = account.unattended === false ? { default: "off" } : {};
  } else {
    facts = account.othersUseDefault ? { default: account.othersUseDefault } : {};
  }
  if (Object.keys(facts).length === 0) {
    return undefined;
  }
  return { ...facts, ...(checkedAt ? { checkedAt } : {}) };
}

/**
 * One switch other than agent use on one account as the store holds it, or undefined for an account that carries no
 * such switch (or is not there): a sign-in held on a computer has no "Use in Arc".
 */
export function accountUseOfSwitch(
  store: AccountUseStore,
  profileId: string,
  kind: Exclude<AccountUseSwitch, "agents">,
): AccountUseState | undefined {
  const entry = store.profiles[profileId];
  if (!entry || entry.type === "machine") {
    return undefined;
  }
  const setting = store[ACCOUNT_USE_STORE_KEYS[kind]]?.[profileId];
  const facts = accountUseProviderFacts(entry.provider, kind, entry);
  return resolveAccountUse(kind, { ...(setting ? { setting } : {}), ...(facts ? { provider: facts } : {}) });
}

/**
 * Whether a router connection's plain pool (`cliproxy:default`, unprefixed calls) could reach an account that is off in
 * Arc: the router picks among every account behind it, so it would (Use in Arc 03 row 7). False for any other account.
 *
 * Asked only where Arc would send through the pool or list what it serves: the outbound check refuses an unprefixed
 * call, and models.list leaves out the connection's own rows. It is not part of `accountUsableInArc`: the connection's
 * key still reads its router's model list (`/v1/models` is answered from the router's own registry and reaches no
 * account), and the connection keeps its own switch.
 */
export function routerPoolReachesAccountOffInArc(store: AccountUseStore, connectionProfileId: string): boolean {
  for (const [id, entry] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(entry) &&
      entry.via.connectionProfileId === connectionProfileId &&
      accountUseOfSwitch(store, id, "arc")?.allowed === false
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether Arc may use this account at all: what its "Use in Arc" switch says, and yes for an account with no switch (a
 * sign-in held on a computer, which Arc never sends a call with anyway, or one not in the store).
 */
export function accountUsableInArc(store: AccountUseStore | undefined, profileId: string): boolean {
  if (!store) {
    return true;
  }
  return accountUseOfSwitch(store, profileId, "arc")?.allowed ?? true;
}

/**
 * The one decider of what an account's use switches refuse a turn (Use in Arc, T-1206): `not_used_in_arc` when its
 * "Use in Arc" is off, for every caller, kind and pool, a named pin included. The verdict (`availability/evaluate.ts`)
 * and the account order (`order.ts`) both ask it; nothing else decides an account's use.
 *
 * `not_for_unattended` and `not_for_others` are answered from the turn's `context` (step 7 fills them).
 */
export function accountUseRefusal(
  store: AccountUseStore | undefined,
  profileId: string,
  _context?: AvailabilityContext,
): AccountUseRefusal | undefined {
  if (!accountUsableInArc(store, profileId)) {
    return "not_used_in_arc";
  }
  return undefined;
}

/** The account as a refusal names it ("<provider> (<name>) · via <router>"), never its id alone. */
export function accountUseSubject(store: AccountUseStore, profileId: string): string {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const email = (credential as { email?: unknown } | undefined)?.email;
  const name = authProfileDisplayName(credential);
  return providerAccountSubject({
    profileId,
    ...(credential ? { provider: credential.provider } : {}),
    ...(name ? { accountName: name } : {}),
    ...(typeof email === "string" ? { email } : {}),
  });
}

/** The sentence a refusal gives, the verdict's own (`formatAvailabilityExplanation`), naming the account. */
export function accountUseRefusalMessage(store: AccountUseStore, profileId: string, refusal: AccountUseRefusal): string {
  const provider = store.profiles[profileId]?.provider ?? "";
  return formatAvailabilityExplanation({
    reason: refusal,
    kind: "chat",
    provider,
    modelLabel: "",
    poolName: "",
    accountName: accountUseSubject(store, profileId),
  });
}
