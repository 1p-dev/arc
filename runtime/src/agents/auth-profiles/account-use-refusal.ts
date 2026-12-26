/**
 * The Use in Arc decider and what it reads (T-1206): one switch of an account other than "Let my agents use it", its
 * provider's catalogue facts, `accountUsableInArc` and `accountUseRefusal`, the one decider the verdict, the account
 * order, the routability readers, provider access, the harness pools and the credential hand-out ask.
 *
 * A leaf: it imports the canon, the catalogue and the store's types, never the plugin runtime, so the routing core that
 * asks it on every turn loads nothing more (`account-use-refusal.guard.test.ts`). The agents switch, whose default may
 * come from a harness extension, is read in `account-use.ts`, which re-exports everything here.
 */

import { authProfileDisplayName } from "../../canon/account-name.js";
import {
  type AccountUseSwitch,
  type AccountUseProviderFacts,
  type AccountUseState,
  ACCOUNT_USE_STORE_KEYS,
  accountUseRefusalSentence,
  resolveAccountUse,
} from "../../canon/account-use.js";
import type { AccountUseRefusal, AvailabilityContext } from "../../canon/availability-verdict.js";
import { accountNamingKind, providerAccountSubject } from "../../canon/provider-account-subject.js";
import { curatedProviderAccount } from "../../catalog/curated-models.js";
import { accountKindForCredential } from "../account-plan-predicate.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { type TurnContextInput, refusalMayNameAccounts } from "../turn-use-scope.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

export type AccountUseStore = Pick<
  AuthProfileStore,
  "profiles" | "arcUse" | "agentUse" | "unattendedUse" | "othersUse"
>;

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
/**
 * Whether this account is a router connection: the account a router copy's `via.connectionProfileId` names. It carries
 * no use switch (T-1206, the lead's call): Arc's calls go out on its copies, each with its own switch, so a switch on the
 * connection would say "off" while its copies kept serving. Switch its accounts instead.
 */
export function isRouterConnectionAccount(store: AccountUseStore, profileId: string): boolean {
  return Object.values(store.profiles).some(
    (credential) => isVirtualAccountCredential(credential) && credential.via.connectionProfileId === profileId,
  );
}

/** Whether `provider` is a router connection's own provider (`cliproxy`), whose plain connection has copies behind it. */
export function providerIsRouterConnection(store: AccountUseStore, provider: string): boolean {
  const key = normalizeProviderIdForAuth(provider);
  return Object.entries(store.profiles).some(
    ([id, credential]) =>
      normalizeProviderIdForAuth(credential.provider) === key && isRouterConnectionAccount(store, id),
  );
}

/**
 * The `use` a stored pin's "is it in the pool" check asks with. The operator's own pick is on purpose, so its
 * `<router>/<model>` finds the router (`order.ts`). Auto's or an agent's pin on a router model asks the same, so the
 * pin is kept and the walk refuses it plainly (`routerPinNeedsOperatorRefusal`) rather than the turn moving to the
 * route's model unseen. Any other pin asks as before.
 */
export function storedPinOrderUse(
  store: AccountUseStore,
  provider: string,
  operatorPick: boolean,
): "on-purpose" | undefined {
  return operatorPick || providerIsRouterConnection(store, provider) ? "on-purpose" : undefined;
}

/** The plain reason a router connection gives when asked to set a switch. */
export const ROUTER_CONNECTION_NO_SWITCH = "a router connection has no Use in Arc switch; switch its accounts";

export function accountUseOfSwitch(
  store: AccountUseStore,
  profileId: string,
  kind: Exclude<AccountUseSwitch, "agents">,
): AccountUseState | undefined {
  const entry = store.profiles[profileId];
  // A sign-in held on a computer, and a router connection, carry no such switch: a stored setting on one is ignored.
  if (!entry || entry.type === "machine" || isRouterConnectionAccount(store, profileId)) {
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
 * Whether a router connection's plain pool (`cliproxy:default`, unprefixed calls) could reach any virtual account
 * behind it that is not in `poolMemberIds` (another pool or an unplaced copy). False when every virtual account
 * referencing `connectionProfileId` is a member of `poolMemberIds`, or when no virtual account references it.
 */
export function routerPoolReachesAccountOutsideMembers(
  store: AccountUseStore,
  connectionProfileId: string,
  poolMemberIds: ReadonlySet<string>,
): boolean {
  for (const [id, entry] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(entry) &&
      entry.via.connectionProfileId === connectionProfileId &&
      !poolMemberIds.has(id)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a router connection's plain pool (`cliproxy:default`, unprefixed calls) could reach an account refused for
 * this turn by any of its use switches ("Use in Arc", "Unattended work", "Other people's use").
 */
export function routerPoolReachesRefusedAccount(
  store: AccountUseStore,
  connectionProfileId: string,
  context?: AvailabilityContext,
): boolean {
  for (const [id, entry] of Object.entries(store.profiles)) {
    if (
      isVirtualAccountCredential(entry) &&
      entry.via.connectionProfileId === connectionProfileId &&
      accountUseRefusal(store, id, context) !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Synced virtual accounts behind `connectionProfileId` that belong to `poolAccountOrder`
 * (returned in pool order) and serve `modelId` (matching `servedModels`, `wireModelIds`
 * keys, or `wireModelIds` values, excluding `display.status === "not_serving"`).
 * Returns `[]` when `modelId` is absent or empty.
 */
export function routerConnectionCopiesServingModelInPool(
  store: AccountUseStore,
  connectionProfileId: string,
  poolAccountOrder: readonly string[],
  modelId: string | undefined,
): string[] {
  const target = modelId?.trim().toLowerCase();
  if (!target) {
    return [];
  }
  const out: string[] = [];
  for (const id of poolAccountOrder) {
    const entry = store.profiles[id];
    if (!entry || !isVirtualAccountCredential(entry) || entry.via.connectionProfileId !== connectionProfileId) {
      continue;
    }
    if (entry.display?.status === "not_serving") {
      continue;
    }
    const matchesServed = entry.servedModels.some((model) => model.trim().toLowerCase() === target);
    const matchesWire =
      !matchesServed &&
      entry.wireModelIds !== undefined &&
      Object.entries(entry.wireModelIds).some(
        ([k, v]) => k.trim().toLowerCase() === target || (typeof v === "string" && v.trim().toLowerCase() === target),
      );
    if (matchesServed || matchesWire) {
      out.push(id);
    }
  }
  return out;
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
 * `not_for_unattended` when the turn is unattended and its "Unattended work" is off, and `not_for_others` when the turn
 * came from outside and its "Other people's use" is off, read from the turn's `context` (`sessions/turn-use-context.ts`,
 * the one turn-context reader). An account with no such switch (a sign-in held on a computer) refuses no turn.
 */
export function accountUseRefusal(
  store: AccountUseStore | undefined,
  profileId: string,
  context?: AvailabilityContext,
): AccountUseRefusal | undefined {
  if (!accountUsableInArc(store, profileId)) {
    return "not_used_in_arc";
  }
  if (!store) {
    return undefined;
  }
  if (context?.unattended === true && accountUseOfSwitch(store, profileId, "unattended")?.allowed === false) {
    return "not_for_unattended";
  }
  if (context?.outside === true && accountUseOfSwitch(store, profileId, "others")?.allowed === false) {
    return "not_for_others";
  }
  return undefined;
}

/**
 * Whether these accounts (a provider's, say) are there and every one of them is off in Arc: then nothing may be tried
 * and no key resolved for them, and the refusal is `not_used_in_arc` (T-1206, Roll 84 review gap 2).
 */
export function everyAccountOffInArc(store: AccountUseStore | undefined, profileIds: readonly string[]): boolean {
  return profileIds.length > 0 && profileIds.every((id) => accountUseRefusal(store, id) === "not_used_in_arc");
}

/**
 * The first of these accounts (a provider's, in its stored order) that the turn's own switches refuse, and which:
 * `not_for_others` or `not_for_unattended`, never the two joined (T-1207). Undefined when none is refused for the turn
 * (Use in Arc off is not a turn's refusal: `everyAccountOffInArc` answers it).
 */
export function firstTurnRefusalOf(
  store: AccountUseStore,
  profileIds: readonly string[],
  context: AvailabilityContext | undefined,
): { profileId: string; refusal: Exclude<AccountUseRefusal, "not_used_in_arc"> } | undefined {
  for (const profileId of profileIds) {
    const refusal = accountUseRefusal(store, profileId, context);
    if (refusal === "not_for_others" || refusal === "not_for_unattended") {
      return { profileId, refusal };
    }
  }
  return undefined;
}

/** The account as a refusal names it ("<provider> (<name>)" or plain kind, never a raw id or email). */
export function accountUseSubject(store: AccountUseStore, profileId: string): string {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const name = authProfileDisplayName(credential);
  const viaLabel = isVirtualAccountCredential(credential) ? credential.via.label : undefined;
  const accountKind = credential
    ? accountNamingKind(accountKindForCredential(credential.provider, credential), credential)
    : undefined;
  return providerAccountSubject({
    profileId,
    ...(credential ? { provider: credential.provider } : {}),
    ...(name ? { accountName: name } : {}),
    ...(accountKind ? { accountKind } : {}),
    ...(viaLabel ? { viaLabel } : {}),
  });
}

/**
 * The sentence a refusal gives, the verdict's own (canon `accountUseRefusalSentence`), for whoever reads it: the turn
 * it answers is `turn` joined with the run's scope (`effectiveTurnUseContext`, as the doors judge it). An outsider's
 * turn, an unknown one, or a sandboxed session (`refusalMayNameAccounts`) is told the reason only; the operator's own
 * turn, and a call for no turn (`OUTSIDE_ANY_TURN`: a screen, a probe), names the account and its switch.
 */
export function accountUseRefusalMessage(
  store: AccountUseStore,
  profileId: string,
  refusal: AccountUseRefusal,
  turn?: TurnContextInput,
): string {
  return accountUseRefusalSentence(refusal, accountUseSubject(store, profileId), {
    outside: !refusalMayNameAccounts(turn),
  });
}
