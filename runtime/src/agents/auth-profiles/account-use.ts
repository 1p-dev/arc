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
 * - a router connection (the account a router copy's `via.connectionProfileId` names) has none of those three either:
 *   its copies carry theirs, so the connection's could only say "off" while they kept serving.
 * - every other account carries all three; agent use keeps its own rule (`agent-use.ts` in this folder).
 */

import {
  type AccountUseSwitch,
  type AccountUseSetting,
  type AccountUseState,
  ACCOUNT_USE_STORE_KEYS,
} from "../../canon/account-use.js";
import { accountUseOfSwitch, type AccountUseStore, isRouterConnectionAccount } from "./account-use-refusal.js";
import { accountAgentUse, carriesAgentUseSwitch } from "./agent-use.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import { type TurnOnAsAsked, type TurnOnChange, turnOnChangedSince } from "./turn-on-as-asked.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

// The decider (accountUseRefusal, accountUsableInArc) and what it reads live only in the leaf, account-use-refusal.ts:
// import them from there, never through this module, which loads the plugin runtime through agent-use.ts.
export type { AccountUseStore } from "./account-use-refusal.js";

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
  if (entry.type === "machine") {
    return false;
  }
  // A router connection carries no switch of its own; its copies each carry theirs.
  return !(store && profileId && isRouterConnectionAccount(store, profileId));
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
  if (!store.profiles[profileId]) {
    return undefined;
  }
  if (kind === "agents") {
    return accountAgentUse(store as AuthProfileStore, profileId);
  }
  return accountUseOfSwitch(store, profileId, kind);
}

export type AccountUseWrite =
  | { ok: true; setting: AccountUseSetting }
  | { ok: false; error: "unknown_account" | "no_switch" | "unwritten"; routerConnection?: true };

/** What `writeAccountUse` answers: a write, or why nothing was, a yes the switch moved since included. */
export type AccountUseTurnOnWrite = AccountUseWrite | { ok: false; error: "changed"; what: TurnOnChange };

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
    return {
      ok: false,
      error: "no_switch",
      ...(kind !== "agents" && isRouterConnectionAccount(store, profileId) ? { routerConnection: true as const } : {}),
    };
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
    /** For a yes on the operator's card: written only if the switch is still as the card showed it. */
    asAsked?: TurnOnAsAsked;
  },
  deps: { update: typeof updateAuthProfileStoreWithLock } = { update: updateAuthProfileStoreWithLock },
): Promise<AccountUseTurnOnWrite> {
  const setting: AccountUseSetting = {
    allowed: params.allowed,
    by: params.by,
    at: new Date(params.now ?? Date.now()).toISOString(),
  };
  let refused: "unknown_account" | "no_switch" | undefined;
  let routerConnection = false;
  let changed: TurnOnChange | undefined;
  const store = await deps.update({
    ...(params.agentDir ? { agentDir: params.agentDir } : {}),
    updater: (fresh) => {
      const current = params.asAsked ? accountUse(fresh, params.profileId, params.kind) : undefined;
      if (params.asAsked && current) {
        changed = turnOnChangedSince(current, params.asAsked, { terms: params.kind !== "agents" });
        if (changed) {
          return false;
        }
      }
      const result = setAccountUse(fresh, params.profileId, params.kind, setting);
      if (!result.ok) {
        refused = result.error === "unwritten" ? undefined : result.error;
        routerConnection = result.routerConnection === true;
        return false;
      }
      return true;
    },
  });
  if (refused) {
    return { ok: false, error: refused, ...(routerConnection ? { routerConnection: true as const } : {}) };
  }
  if (changed) {
    return { ok: false, error: "changed", what: changed };
  }
  return store ? { ok: true, setting } : { ok: false, error: "unwritten" };
}
