/**
 * A coding harness's own list of accounts: its pool (Frank, 2026-11-17: "they have to be put there by users - we
 * should put subs there automatically, for the same family (claude in claude etc), but anything can be put if the user
 * decides to"). What the list holds and in what order; where each account stands now (resting, parked) is
 * `standing.ts`.
 *
 * - THE FAMILY'S PLAN ACCOUNTS JOIN BY THEMSELVES: an account that cannot bill, of a provider whose plugin names the
 *   harness as its own family's (`familyHarnesses`: Claude sign-ins in Claude Code's, ChatGPT sign-ins in Codex's), a
 *   later sign-in too, until someone takes it out (`out`). Never one that belongs to another Account Pool, and through
 *   it to another project (`other-pools.ts`, D-1214).
 * - SO DOES A KEY OF THE FAMILY'S, OR A PLAN THAT CAN BILL, WHILE IT IS ON FOR CHAT.
 * - NOTHING ELSE IS IN IT UNTIL SOMEONE ADDS IT. A listed account that can bill is used while it is on for chat, or with
 *   the operator's yes kept beside it (`yes`: when, from where, how it billed then); with neither it is listed as
 *   needing their OK, and never used.
 * - AN ACCOUNT USED "ONLY WHEN PICKED" stays listed and serves nothing by itself, by the ordinary chat's rule
 *   (`only-when-picked.ts`): it serves where it is named (`usableListedAccounts`, `named`).
 * - THE ORDER IS THE TRY ORDER. A plan account that joins by itself comes in ahead of the first one that can bill; a
 *   cooling account is tried last until it is back (the walk's own sorting, `agents/auth-profiles/order.ts`).
 *
 * Kept as one routing setting per harness (`list-store.ts`). A harness with no list stored has its defaults; an edit
 * stores the list's own entries as they then read (`edits.ts`), so the order the operator set is the order kept, and
 * an account that joined by itself is never stored by an edit that did not add it.
 */

import { accountKindForCredential } from "../../agents/account-plan-predicate.js";
import { listProfilesForProvider } from "../../agents/auth-profiles/profiles.js";
import {
  accountIsOnFor,
  billingPhraseOfStoredProfile,
  everyUseWaits,
  storedProfileCanBill,
} from "../../agents/auth-profiles/routability.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
  normalizeProviderIdForAuth,
} from "../../agents/provider-id.js";
import { type BillingPhrase, isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { ownSignInProviderOf } from "../../canon/harnesses/index.js";
import { isMachineSignInCredentialType, machineSignInProviderOfHarness } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { waitsSincePlanCorrection } from "./corrected-plan.js";
import { credentialIdentity } from "./credential-identity.js";
import { normalizeQuotaHoldPercent } from "./machine-quota-store.js";
import { keptForPick } from "./only-when-picked.js";

/**
 * The operator's yes to an account that bills or belongs to another project being in a harness's pool: when, from
 * where, how it billed then, the credential it was given for (`credential-identity.ts`), and the other project
 * confirmed when cross-project.
 */
export type HarnessPoolYes = {
  at: number;
  via: "page" | "card";
  phrase: BillingPhrase;
  fingerprint?: string;
  otherProject?: string;
};

export type HarnessPoolEntry = { profileId: string; yes?: HarnessPoolYes };

/**
 * An operator's choice that overrides a harness setting's default (`reporting.ts`): stored only once chosen, so a
 * harness nobody set keeps following its default.
 */
export type HarnessSettingChoice = "on" | "off";

/**
 * A harness's list as stored: the accounts in try order, the family's plan accounts someone took out, and the
 * operator's choices for its reporting to its maker and its maker's connectors (A-1125-41), kept with the list as the
 * harness's own settings.
 */
export type HarnessPoolRecord = {
  accounts: HarnessPoolEntry[];
  out?: string[];
  reporting?: HarnessSettingChoice;
  connectors?: HarnessSettingChoice;
  /** Mode 1 (`endpoint-routed`): bound Account Pool ID (`"default"` or named pool). */
  poolId?: string;
  /** Mode 1 (`endpoint-routed`): optional routing profile ID bound to this harness. */
  routingProfile?: string;
  /** Mode 2 (`machine-signed-in`): explicit default Sidekick machine `nodeId` for new sessions. */
  defaultMachineId?: string;
  /** Mode 2 (`machine-signed-in`): hold new starts when remaining quota is at or below this % (0 = off, absent = default `DEFAULT_MACHINE_QUOTA_HOLD_PERCENT`, 3). */
  quotaHoldPercent?: number;
};

function readChoice(raw: unknown): HarnessSettingChoice | undefined {
  return raw === "on" || raw === "off" ? raw : undefined;
}

export type HarnessListedAccount = {
  profileId: string;
  /** The account's provider, as its credential names it. */
  provider: string;
  /** How it bills now (canon billing phrase), and whether that can add to a bill. */
  phrase: BillingPhrase;
  canBill: boolean;
  /** A plan account of the harness's own family. */
  family: boolean;
  /** In the list by itself now and not stored in it: an edit keeps it out of what it stores. */
  joined?: true;
  /** The operator's yes, kept with an account that can bill. */
  yes?: HarnessPoolYes;
  /** It can bill, isn't on for chat, and no yes holds for how it bills or the credential it holds now: listed, and never used until the operator says yes. */
  needsOk?: true;
  /** With `needsOk`: a yes holds for it, given for another harness than the one the chat runs on. */
  yesElsewhere?: true;
  /** Used only when picked: listed, and never used by itself (`only-when-picked.ts`). */
  onlyWhenPicked?: true;
  /** What tells its credential from another under the same id, for an account that can bill. */
  fingerprint?: string;
};

/** The harnesses whose pools a provider's plan accounts join by themselves (its plugin's `familyHarnesses`). */
export type HarnessFamilyReader = (provider: string) => readonly string[];

function readYes(raw: unknown): HarnessPoolYes | undefined {
  const yes = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  if (!yes || typeof yes.at !== "number" || !Number.isFinite(yes.at) || !isBillingPhrase(yes.phrase)) {
    return undefined;
  }
  if (yes.via !== "page" && yes.via !== "card") {
    return undefined;
  }
  const fingerprint = typeof yes.fingerprint === "string" && yes.fingerprint ? yes.fingerprint : undefined;
  const otherProject =
    typeof yes.otherProject === "string" && yes.otherProject.trim() ? yes.otherProject.trim() : undefined;
  return {
    at: yes.at,
    via: yes.via,
    phrase: yes.phrase,
    ...(fingerprint ? { fingerprint } : {}),
    ...(otherProject ? { otherProject } : {}),
  };
}

/** A stored list, read leniently: an entry that is not one is left out, never the whole list. */
export function parseHarnessPoolRecord(raw: unknown): HarnessPoolRecord | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const accounts: HarnessPoolEntry[] = [];
  const seen = new Set<string>();
  for (const item of Array.isArray(value.accounts) ? value.accounts : []) {
    const entry = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const profileId = typeof entry.profileId === "string" ? entry.profileId : "";
    if (!profileId || seen.has(profileId)) {
      continue;
    }
    seen.add(profileId);
    const yes = readYes(entry.yes);
    accounts.push(yes ? { profileId, yes } : { profileId });
  }
  const out = Array.isArray(value.out)
    ? [...new Set(value.out.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
  const reporting = readChoice(value.reporting);
  const connectors = readChoice(value.connectors);
  const poolId =
    typeof value.poolId === "string" && value.poolId.trim() ? value.poolId.trim().toLowerCase() : undefined;
  const routingProfile =
    typeof value.routingProfile === "string" && value.routingProfile.trim() ? value.routingProfile.trim() : undefined;
  const defaultMachineId =
    typeof value.defaultMachineId === "string" && value.defaultMachineId.trim()
      ? value.defaultMachineId.trim()
      : undefined;
  const quotaHoldPercent = normalizeQuotaHoldPercent(value.quotaHoldPercent);
  return {
    accounts,
    ...(out.length > 0 ? { out } : {}),
    ...(reporting ? { reporting } : {}),
    ...(connectors ? { connectors } : {}),
    ...(poolId ? { poolId } : {}),
    ...(routingProfile ? { routingProfile } : {}),
    ...(defaultMachineId ? { defaultMachineId } : {}),
    ...(quotaHoldPercent !== undefined ? { quotaHoldPercent } : {}),
  };
}

/** A provider's accounts in the operator's order for it (stored, else configured), then the rest, plans first. */
function accountOrder(store: AuthProfileStore, cfg: PlayerOneConfig | undefined, provider: string): string[] {
  const all = listProfilesForProvider(store, provider);
  const explicit =
    findNormalizedProviderValue(store.order, normalizeProviderId(provider)) ??
    findNormalizedProviderValue(cfg?.auth?.order, normalizeProviderId(provider)) ??
    [];
  const plansFirst = all.toSorted(
    (a, b) => Number(storedProfileCanBill(store, a)) - Number(storedProfileCanBill(store, b)),
  );
  return [...new Set([...explicit.filter((id) => all.includes(id)), ...plansFirst])];
}

/** Whether the account is a key and no plan, whatever its owner set for how it bills: it joins a list only while it is on. */
export function isKeyAccount(store: AuthProfileStore, profileId: string): boolean {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  return accountKindForCredential(credential?.provider ?? "", credential) === "api";
}

/**
 * Whether `harness` runs on a sign-in held on a computer (Antigravity CLI): its CLI uses that computer's own sign-in and
 * Arc never sends its calls, so only those sign-ins (`type: "machine"`) can serve it (canon `machine-sign-in.ts`).
 */
export function harnessOnMachineSignIn(harness: string): boolean {
  return Boolean(ownSignInProviderOf(harness) ?? machineSignInProviderOfHarness(harness));
}

/**
 * The harness's list as it reads now: the stored entries whose accounts still exist, in their order, with the accounts
 * of its own family that join by themselves and that no one took out, ahead of the first entry that can bill. A
 * harness on a computer's own sign-in lists only those sign-ins: a router copy of the same provider shares its provider
 * id but is never one its CLI can use (Use in Arc, 03 row 12).
 */
export function harnessPoolList(params: {
  harness: string;
  record: HarnessPoolRecord | undefined;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  familyHarnessesOf: HarnessFamilyReader;
  /** An account that belongs to another pool (`other-pools.ts`) never joins by itself; absent, any may. */
  belongsElsewhere?: (profileId: string) => boolean;
}): HarnessListedAccount[] {
  const { harness, record, store, cfg, belongsElsewhere } = params;
  const machineOnly = harnessOnMachineSignIn(harness);
  const exists = (profileId: string): boolean =>
    Object.hasOwn(store.profiles, profileId) &&
    (!machineOnly || isMachineSignInCredentialType(store.profiles[profileId]));
  const families = new Map<string, boolean>();
  const providerInFamily = (provider: string): boolean => {
    const key = normalizeProviderIdForAuth(provider);
    let known = families.get(key);
    if (known === undefined) {
      known = params.familyHarnessesOf(key).includes(harness);
      families.set(key, known);
    }
    return known;
  };
  const describe = (profileId: string, yes?: HarnessPoolYes): HarnessListedAccount => {
    const provider = normalizeProviderId(store.profiles[profileId]?.provider ?? "");
    const phrase = billingPhraseOfStoredProfile(store, profileId);
    const canBill = phraseCanBill(phrase);
    const fingerprint = canBill ? credentialIdentity(store, profileId) : undefined;
    return {
      profileId,
      provider,
      phrase,
      canBill,
      family: !canBill && providerInFamily(provider),
      ...(yes ? { yes } : {}),
      // One that is on for chat needs no yes here. Else a yes is for how the account billed when it was given, and for
      // the credential it held. One that cannot bill is asked only while every use of it waits for the operator, or since
      // they corrected it to be on a plan with Chat off.
      ...((
        canBill
          ? !accountIsOnFor(store, profileId, "chat") && (yes?.phrase !== phrase || yes.fingerprint !== fingerprint)
          : everyUseWaits(store, profileId) || waitsSincePlanCorrection(store, profileId, yes)
      )
        ? { needsOk: true as const }
        : {}),
      ...(keptForPick(store, profileId) ? { onlyWhenPicked: true as const } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  };
  const stored = (record?.accounts ?? [])
    .filter((entry) => exists(entry.profileId))
    .map((entry) => describe(entry.profileId, entry.yes));
  const listed = new Set(stored.map((account) => account.profileId));
  const out = new Set(record?.out ?? []);
  const providers = [
    ...new Set(Object.values(store.profiles).map((cred) => normalizeProviderIdForAuth(cred.provider))),
  ];
  const joining = providers
    .filter((provider) => providerInFamily(provider))
    .flatMap((provider) => accountOrder(store, cfg, provider))
    .filter((id) => !listed.has(id) && !out.has(id) && exists(id) && !belongsElsewhere?.(id))
    .map((id) => describe(id))
    .filter(
      ({ profileId, canBill }) =>
        !(canBill || isKeyAccount(store, profileId)) || accountIsOnFor(store, profileId, "chat"),
    )
    .map((account) => ({ ...account, joined: true as const }));
  const firstBilling = stored.findIndex((account) => account.canBill);
  const at = firstBilling < 0 ? stored.length : firstBilling;
  // Beside accounts someone put in order, one that can bill joins last, so it never comes ahead of a plan among them.
  const last = stored.length === 0 ? [] : joining.filter((account) => account.canBill);
  const plans = joining.filter((account) => !last.includes(account));
  return [...stored.slice(0, at), ...plans, ...stored.slice(at), ...last];
}

/**
 * The accounts of one provider the pool may use, in the list's order: listed, not waiting for the operator's OK, and
 * not used only when picked, unless it is one of `named`.
 * Synced virtual accounts already carry their real upstream provider, so one uniform check handles direct and routed accounts.
 * A listed plan's key that bills for this provider's models (they share the key) needs the operator's yes to that, which
 * is its place for chat.
 */
export function usableListedAccounts(
  list: readonly HarnessListedAccount[],
  provider: string,
  store?: AuthProfileStore,
  named: readonly string[] = [],
): string[] {
  const key = normalizeProviderIdForAuth(provider);
  const waitsForYes = (account: HarnessListedAccount): boolean => {
    // Only a key a plan shares with the vendor's per-use models can bill another way for this provider than as listed.
    if (!store || normalizeProviderId(account.provider) === normalizeProviderId(provider)) {
      return account.needsOk === true;
    }
    const bills = storedProfileCanBill(store, account.profileId, undefined, provider);
    const onForChat = accountIsOnFor(store, account.profileId, "chat", provider);
    // On for its plan's models only: it serves those, and nothing that bills.
    return account.needsOk ? bills || !onForChat : bills && !account.canBill && !onForChat;
  };
  return list
    .filter(
      (account) =>
        (!account.onlyWhenPicked || named.includes(account.profileId)) &&
        normalizeProviderIdForAuth(account.provider) === key &&
        !waitsForYes(account),
    )
    .map((account) => account.profileId);
}

/**
 * The list as an edit stores it: every account stored in it now, in order, each with its yes. One that joined by itself
 * stays out, so it is never fixed in the list: it leaves again by itself when it no longer may join (another pool's).
 */
export function storedEntries(list: readonly HarnessListedAccount[]): HarnessPoolEntry[] {
  return list
    .filter((account) => !account.joined)
    .map((account) =>
      account.yes ? { profileId: account.profileId, yes: account.yes } : { profileId: account.profileId },
    );
}
