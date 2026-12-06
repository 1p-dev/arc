/**
 * The one reader and writer of each account's use switches (canon `account-use.ts`, Use in Arc, T-1206): "Use in Arc",
 * "Let my agents use it", "Unattended work" and "Other people's use".
 *
 * The settings live in the store's `arcUse`, `agentUse`, `unattendedUse` and `othersUse`, beside the operator's other
 * intent per account (types.ts says why not on the credential). An account with no setting takes its provider's
 * default as its catalogue file gives it, else on. A router copy is stored under its upstream provider's id, so it reads
 * that provider's facts, as the direct account does. No provider is named here: a provider is an extension, and what it
 * says of its accounts is its own (`canon/account-use.provider-free.test.ts`).
 *
 * Which accounts carry which switch:
 * - an account held on a computer (`type: "machine"`) has no "Use in Arc", unattended or others switch: Arc never sends
 *   a call with it, only the harness on that computer does (canon `machine-sign-in.ts`). It keeps its agent-use switch.
 * - every other account carries all three; agent use keeps its own rule (`agent-use.ts` in this folder).
 */

import {
  type AccountUseSwitch,
  type AccountUseProviderFacts,
  type AccountUseSetting,
  type AccountUseState,
  ACCOUNT_USE_STORE_KEYS,
  resolveAccountUse,
} from "../../canon/account-use.js";
import type { AccountUseRefusal, AvailabilityContext } from "../../canon/availability-verdict.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { accountAgentUse, carriesAgentUseSwitch } from "./agent-use.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

type AccountUseStore = Pick<AuthProfileStore, "profiles" | "arcUse" | "agentUse" | "unattendedUse" | "othersUse">;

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

/** Whether this account carries the switch of this kind. */
export function carriesAccountUseSwitch(
  entry: AuthProfileCredential | undefined,
  kind: AccountUseSwitch,
  store?: AccountUseStore,
  profileId?: string,
): boolean {
  if (!entry) {
    return false;
  }
  if (kind === "agents") {
    return carriesAgentUseSwitch(entry, store, profileId);
  }
  return entry.type !== "machine";
}

/**
 * One switch on one account as the store holds it, or undefined for an account that carries no such switch (or is not
 * there): a sign-in held on a computer has no "Use in Arc".
 */
export function accountUse(
  store: AccountUseStore,
  profileId: string,
  kind: AccountUseSwitch,
): AccountUseState | undefined {
  const entry = store.profiles[profileId];
  if (!entry) {
    return undefined;
  }
  if (kind === "agents") {
    return accountAgentUse(store as AuthProfileStore, profileId);
  }
  if (!carriesAccountUseSwitch(entry, kind)) {
    return undefined;
  }
  const setting = store[ACCOUNT_USE_STORE_KEYS[kind]]?.[profileId];
  const facts = accountUseProviderFacts(entry.provider, kind, entry);
  return resolveAccountUse(kind, { ...(setting ? { setting } : {}), ...(facts ? { provider: facts } : {}) });
}

/**
 * Whether a router connection's plain pool (`cliproxy:default`, unprefixed calls) could reach an account that is off in
 * Arc: the router picks among every account behind it, so it would (Use in Arc 03 row 7). False for any other account.
 */
export function routerPoolReachesAccountOffInArc(store: AccountUseStore, connectionProfileId: string): boolean {
  for (const [id, entry] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(entry) &&
      entry.via.connectionProfileId === connectionProfileId &&
      accountUse(store, id, "arc")?.allowed === false
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether Arc may use this account at all: what its "Use in Arc" switch says, and yes for an account with no switch (a
 * sign-in held on a computer, which Arc never sends a call with anyway, or one not in the store). A router connection's
 * own plain pool is off in Arc while any account behind it is, whatever its own switch says.
 */
export function accountUsableInArc(store: AccountUseStore | undefined, profileId: string): boolean {
  if (!store) {
    return true;
  }
  if (accountUse(store, profileId, "arc")?.allowed === false) {
    return false;
  }
  return !routerPoolReachesAccountOffInArc(store, profileId);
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

export type AccountUseWrite =
  | { ok: true; setting: AccountUseSetting }
  | { ok: false; error: "unknown_account" | "no_switch" | "unwritten" };

/**
 * Sets one switch on one account in the store given (the caller holds the store's lock and saves it). Refused for an
 * account that is not there or carries no such switch.
 */
export function setAccountUse(
  store: AuthProfileStore,
  profileId: string,
  kind: AccountUseSwitch,
  setting: AccountUseSetting,
): AccountUseWrite {
  const entry = store.profiles[profileId];
  if (!entry) {
    return { ok: false, error: "unknown_account" };
  }
  if (!carriesAccountUseSwitch(entry, kind, store, profileId)) {
    return { ok: false, error: "no_switch" };
  }
  const key = ACCOUNT_USE_STORE_KEYS[kind];
  store[key] = { ...store[key], [profileId]: setting };
  return { ok: true, setting };
}

/**
 * Sets one switch on one account, recording who and when, through the store's locked update. `by` is `operator` from
 * Accounts, the confirming session with its why for an agent, or `upgrade`.
 */
export async function writeAccountUse(
  params: {
    profileId: string;
    kind: AccountUseSwitch;
    allowed: boolean;
    by: string;
    now?: number;
    agentDir?: string;
  },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<AccountUseWrite> {
  const setting: AccountUseSetting = {
    allowed: params.allowed,
    by: params.by,
    at: new Date(params.now ?? Date.now()).toISOString(),
  };
  let refused: "unknown_account" | "no_switch" | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const result = setAccountUse(fresh, params.profileId, params.kind, setting);
      if (!result.ok) {
        refused = result.error === "unwritten" ? undefined : result.error;
        return false;
      }
      return true;
    },
  });
  if (refused) {
    return { ok: false, error: refused };
  }
  return store ? { ok: true, setting } : { ok: false, error: "unwritten" };
}
