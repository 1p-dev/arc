/**
 * The upgrade to the account-use switches (Use in Arc, T-1206, plan section 05). Once per store, it records:
 * - "Use in Arc" off (`by: "upgrade"`) for every account whose provider's catalogue default is off and that nobody has
 *   set: from now on Arc never uses it, picked or not;
 * - "Unattended work" and "Other people's use" on (`by: "upgrade"`) only where the provider's default for that switch is
 *   off and nobody has set it, so nothing running today stops; where the default is on, nothing is written and the
 *   unset switch reads as today;
 * and sets `accountUseSince`. Today's places ("only when you pick it") are kept as they are; routing rules naming an
 * account now off are never rewritten (the operator's settings stay theirs): compile skips the entry as
 * `not_used_in_arc`, and turning the account back on restores it.
 *
 * Copied from `account-yes-upgrade.ts`: not a migration with a marker in 1p.db, since the records live in the
 * credential store, which an older image keeps as foreign keys and an import can replace; the store's own mark says
 * whether it ran. Run at boot after `recordYesForAutomaticUses`, through the store's locked writer. It swallows its own
 * failures: until it runs, the catalogue defaults answer by themselves, which already reads such an account as off.
 *
 * Then one bell notice, once (`gateway/account-use-notice.ts`), naming the accounts it turned off and counting the
 * routing rules that name them, and the rules cleaned of removed accounts. No provider is named here: names and the
 * reason come from the store and the provider's catalogue.
 */

import { authProfileDisplayName } from "../../canon/account-name.js";
import { ACCOUNT_USE_BY_UPGRADE, type AccountUseSetting } from "../../canon/account-use.js";
import { isMachineSignInProvider } from "../../canon/machine-sign-in.js";
import {
  parseVirtualAccountProfileId,
  providerConsumerLabel,
  providerFromProfileId,
} from "../../canon/provider-account-subject.js";
import { outsideLossWords } from "../../canon/routing-kinds.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { accountUse, setAccountUse } from "./account-use.js";
import { resolveAuthStorePath } from "./paths.js";
import { servedKindsOfStoredProfile, storedProfileCanBill } from "./routability.js";
import {
  hasAccountPlacesMigrationMarker,
  hasAuthStoreSidecar,
  isStoreStripped,
  type StrippedStoreGuardContext,
} from "./store-sidecar.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** The event the upgrade logs once, for a log sweep and the test that asserts it. */
export const ACCOUNT_USE_RECORDED_EVENT = "account-use-recorded";

/** One account the upgrade turned off in Arc, as the notice names it. */
export type AccountTurnedOff = {
  profileId: string;
  /** "<account> (<provider>)", or the provider alone when the account has no name of its own. */
  name: string;
  /** The provider's consumer label. */
  provider: string;
  /** The provider catalogue's warning, when it carries one. */
  reason?: string;
  /**
   * True when the provider can sign in on a computer through its own app (`isMachineSignInProvider`), which this never
   * touches, whether or not this install holds such a sign-in: the notice says using that app is not affected. Asked of
   * the provider, never of a stored sign-in: only its harness's start reads one (`machine-sign-in.guard.test.ts`).
   */
  machineSignIns?: true;
};

/** One pay-per-use account whose "Other people's use" the upgrade recorded off, as the notice names it. */
export type AccountOthersOff = {
  profileId: string;
  name: string;
  provider: string;
  /**
   * The kinds it serves when recorded (`servedKindsOfStoredProfile`), which the notice names as what outsiders lose.
   * Absent in a record written before the notice named them: the notice then gives no list.
   */
  kinds?: string[];
};

/** What the upgrade recorded. */
export type AccountUseUpgrade = {
  turnedOff: AccountTurnedOff[];
  /** Pay-per-use accounts whose "Other people's use" it recorded off (Frank, 7 Dec 2026, 00:14). */
  othersOff: AccountOthersOff[];
  /**
   * Accounts that can add to a bill whose "Unattended work" it recorded on, of a provider whose default is off:
   * they could already do that work, so running jobs don't stop. The notice names them.
   */
  unattendedBilling: AccountOthersOff[];
  /** How many accounts had "Unattended work" recorded on. */
  unattendedRecorded: number;
  /** How many accounts had "Other people's use" recorded on. */
  othersRecorded: number;
  since: number;
};

/**
 * How the notice names an account: its own name with its provider ("G1 (OpenAI)"), else the provider alone ("Brave
 * Search"), with its kind only when another account of the same provider would read the same ("xAI (API key)" beside
 * an xAI sign-in). Never a bare profile id ("default", "api-key"): Mai, 7 Dec 2026, from the first notice on mai.
 */
export function accountNoticeName(store: AuthProfileStore, profileId: string): { name: string; provider: string } {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const email = (credential as { email?: unknown } | undefined)?.email;
  const own = authProfileDisplayName(credential) ?? (typeof email === "string" ? email.trim() || undefined : undefined);
  const providerId = credential?.provider ?? providerFromProfileId(profileId);
  const provider = providerConsumerLabel(providerId);
  if (own && own.toLowerCase() !== provider.toLowerCase()) {
    return { name: `${own} (${provider})`, provider };
  }
  const via = parseVirtualAccountProfileId(profileId);
  if (via) {
    return { name: `${provider} via ${providerConsumerLabel(via.adapter)}`, provider };
  }
  const kindOf = (type: string | undefined) => (type === "api_key" ? "API key" : "sign-in");
  const kind = kindOf(credential?.type);
  const sameProvider = Object.entries(store.profiles).filter(
    ([id, other]) =>
      id !== profileId && providerConsumerLabel(other.provider ?? providerFromProfileId(id)) === provider,
  );
  return { name: sameProvider.length > 0 ? `${provider} (${kind})` : provider, provider };
}

/**
 * The kinds an account serves, for the notice's words only. The upgrade runs on the boot path and must never fail for
 * its wording: a router copy stored without its `servedKinds` makes the reader throw, and the notice then gives no list.
 */
function noticeKinds(store: AuthProfileStore, profileId: string): string[] | undefined {
  try {
    return servedKindsOfStoredProfile(store, profileId);
  } catch {
    return undefined;
  }
}

/**
 * Record, in the store in hand, what the switches start as, and mark the store. Undefined when it ran before. Pure over
 * the store: the boot step below holds the lock.
 */
export function recordAccountUsesInStore(
  store: AuthProfileStore,
  now: number,
  guard?: StrippedStoreGuardContext,
): AccountUseUpgrade | undefined {
  if (store.accountUseSince !== undefined) {
    return undefined;
  }
  if (guard && isStoreStripped(store, guard)) {
    return undefined;
  }
  const at = new Date(now).toISOString();
  const record = (allowed: boolean): AccountUseSetting => ({ allowed, by: ACCOUNT_USE_BY_UPGRADE, at });
  const turnedOff: AccountTurnedOff[] = [];
  const othersOff: AccountOthersOff[] = [];
  const unattendedBilling: AccountOthersOff[] = [];
  let unattendedRecorded = 0;
  let othersRecorded = 0;
  for (const profileId of Object.keys(store.profiles ?? {})) {
    const arc = accountUse(store, profileId, "arc");
    if (arc && !arc.setting && arc.default === "off" && setAccountUse(store, profileId, "arc", record(false)).ok) {
      const credentialProvider = store.profiles[profileId]?.provider ?? providerFromProfileId(profileId) ?? "";
      turnedOff.push({
        profileId,
        ...accountNoticeName(store, profileId),
        ...(arc.warning ? { reason: arc.warning } : {}),
        ...(isMachineSignInProvider(credentialProvider) ? { machineSignIns: true as const } : {}),
      });
    }
    // Only where the provider's default is off: left unset, work running today would stop. An upgrade-written yes is
    // never stored where the default is on (an audit would read it as the operator's consent); unset reads as today.
    // Accounts that could already do unattended work keep it, billing ones included, so running
    // jobs don't stop; the notice names the billing ones. Recorded for an account
    // now off too: should it be turned back on, the work it did before still runs.
    const unattended = accountUse(store, profileId, "unattended");
    if (
      unattended &&
      !unattended.setting &&
      unattended.default === "off" &&
      setAccountUse(store, profileId, "unattended", record(true)).ok
    ) {
      unattendedRecorded += 1;
      if (storedProfileCanBill(store, profileId)) {
        const { name, provider } = accountNoticeName(store, profileId);
        unattendedBilling.push({ profileId, name, provider });
      }
    }
    const others = accountUse(store, profileId, "others");
    if (others && !others.setting) {
      // An account that can add to a bill: contacts, callers and public agents no longer use it until the operator
      // says so (Frank, 7 Dec 2026, 00:14). A restriction, never a consent; the same billing facts that hold a new
      // account's billing uses (`storedProfileCanBill`), so subscriptions and included accounts are left alone.
      if (storedProfileCanBill(store, profileId)) {
        if (setAccountUse(store, profileId, "others", record(false)).ok) {
          const { name, provider } = accountNoticeName(store, profileId);
          const kinds = noticeKinds(store, profileId);
          othersOff.push({ profileId, name, provider, ...(kinds ? { kinds } : {}) });
        }
      } else if (others.default === "off" && setAccountUse(store, profileId, "others", record(true)).ok) {
        othersRecorded += 1;
      }
    }
  }
  store.accountUseSince = now;
  return { turnedOff, othersOff, unattendedBilling, unattendedRecorded, othersRecorded, since: now };
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What the boot pass cleaned of removed accounts, as the notice counts it. */
export type CleanedRules = {
  /** Routing rules that lost an entry. */
  rules: number;
  /** Named routing lists that lost an entry. */
  lists?: number;
  /** Whether the default chain lost one. */
  defaultChain?: boolean;
  /** The providers' consumer labels of the removed accounts (their own names went with them). */
  providers: string[];
};

/** The routing that named someone: "11 routing rules", "11 routing rules and the default order", "the default order". */
function routingWords(rules: number, defaultChain: boolean, lists = 0): string | undefined {
  const items: string[] = [];
  if (rules > 0) {
    items.push(plural(rules, "routing rule", "routing rules"));
  }
  if (lists > 0) {
    items.push(plural(lists, "routing list", "routing lists"));
  }
  if (defaultChain) {
    items.push("the default order");
  }
  return items.length > 0 ? joinNames(items) : undefined;
}

/**
 * The one bell notice: which accounts are now off in Arc and why, and how many rules that name them skip them; and,
 * when the boot pass cleaned rules of removed accounts, how many. Undefined when there is nothing to say. No ids.
 */
export function accountUseUpgradeNotice(params: {
  turnedOff: readonly AccountTurnedOff[];
  othersOff?: readonly AccountOthersOff[];
  unattendedBilling?: readonly AccountOthersOff[];
  rulesNamingThem: number;
  defaultNamingThem?: boolean;
  cleaned?: CleanedRules;
}): string | undefined {
  const parts: string[] = [];
  if (params.turnedOff.length > 0) {
    const providers = [...new Set(params.turnedOff.map((account) => account.provider))];
    for (const provider of providers) {
      const reason = params.turnedOff.find((account) => account.provider === provider && account.reason)?.reason;
      parts.push(`${provider} accounts are now off in Arc by default${reason ? `: ${reason}` : "."}`);
    }
    const one = params.turnedOff.length === 1;
    const naming = routingWords(params.rulesNamingThem, params.defaultNamingThem === true);
    const skip = naming
      ? `, and ${naming} that named ${one ? "it" : "them"} ${params.rulesNamingThem + (params.defaultNamingThem ? 1 : 0) === 1 ? "skips" : "skip"} ${one ? "it" : "them"}`
      : "";
    parts.push(`Arc no longer uses ${joinNames(params.turnedOff.map((account) => account.name))}${skip}.`);
    const onComputers = providers.filter((provider) =>
      params.turnedOff.some((account) => account.provider === provider && account.machineSignIns),
    );
    if (onComputers.length > 0) {
      parts.push(
        onComputers.length === 1
          ? `Using ${onComputers[0]}'s own app on your computers isn't affected.`
          : "Using their own apps on your computers isn't affected.",
      );
    }
    parts.push("Turn an account back on in Admin → Accounts & Pools, in its account window.");
  }
  const othersOff = params.othersOff ?? [];
  if (othersOff.length > 0) {
    // Off for others means nothing at all in an outsider's turn, side calls included (Frank, 7 Dec 2026 08:43): the
    // notice names what they lose, from the kinds those accounts serve (the lead, 11:51), never a fixed list.
    const lost = outsideLossWords(othersOff.flatMap((account) => (Array.isArray(account.kinds) ? account.kinds : [])));
    parts.push(
      `Contacts, callers and public agents can no longer use ${joinNames(othersOff.map((account) => account.name))}, which can add to your bill${lost ? `: no ${lost} in their chats` : ""}. Turn it back on in each account's window.`,
    );
  }
  const unattendedBilling = params.unattendedBilling ?? [];
  if (unattendedBilling.length > 0) {
    parts.push(
      `Scheduled and overnight work still runs on ${joinNames(unattendedBilling.map((account) => account.name))}, which can add to your bill. Turn it off in each account's window if you don't want that.`,
    );
  }
  const cleaned = params.cleaned;
  const cleanedWords = cleaned
    ? routingWords(cleaned.rules, cleaned.defaultChain === true, cleaned.lists ?? 0)
    : undefined;
  if (cleaned && cleanedWords) {
    const many = cleaned.rules + (cleaned.lists ?? 0) + (cleaned.defaultChain ? 1 : 0) > 1;
    const named =
      cleaned.providers.length === 1
        ? `a ${cleaned.providers[0]} account`
        : `accounts of ${joinNames(cleaned.providers)}`;
    const was = cleaned.providers.length === 1 ? "which was removed" : "which were removed";
    const first = cleanedWords.charAt(0).toUpperCase() + cleanedWords.slice(1);
    parts.push(`${first} no longer ${many ? "name" : "names"} ${named}, ${was}.`);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** The consumer labels of the providers of these (removed) accounts, from their ids, in order, once each. */
export function providersOfRemovedAccounts(profileIds: readonly string[]): string[] {
  return [...new Set(profileIds.map((profileId) => providerConsumerLabel(providerFromProfileId(profileId))))];
}

/**
 * The boot step: record once, through the locked writer. Returns what it recorded, or undefined when done before or
 * when it could not run (said once, at warn).
 */
export async function recordAccountUsesAtUpgrade(
  params: {
    agentDir?: string;
    now?: number;
    hasPlacesMigrationMarker?: () => boolean;
    log?: { info: (message: string) => void; warn: (message: string) => void };
  } = {},
): Promise<AccountUseUpgrade | undefined> {
  let recorded: AccountUseUpgrade | undefined;
  let read = false;
  let skippedStripped = false;
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
  const authPath = resolveAuthStorePath(agentDir);
  const checkPlacesMarker = params.hasPlacesMigrationMarker ?? hasAccountPlacesMigrationMarker;
  try {
    await updateAuthProfileStoreWithLock({
      agentDir,
      updater: (store) => {
        read = true;
        const guard: StrippedStoreGuardContext = {
          hasSidecar: hasAuthStoreSidecar(authPath),
          hasPlacesMigrationMarker: checkPlacesMarker(),
        };
        if (store.accountUseSince === undefined && isStoreStripped(store, guard)) {
          skippedStripped = true;
          return false;
        }
        recorded = recordAccountUsesInStore(store, params.now ?? Date.now(), guard);
        return recorded !== undefined;
      },
    });
    if (!read) {
      params.log?.warn(`evt=${ACCOUNT_USE_RECORDED_EVENT}-skipped reason=store_unreadable`);
      return undefined;
    }
    if (skippedStripped) {
      params.log?.warn(`evt=${ACCOUNT_USE_RECORDED_EVENT}-skipped reason=store_stripped`);
      return undefined;
    }
    if (recorded) {
      params.log?.info(
        `evt=${ACCOUNT_USE_RECORDED_EVENT} turnedOff=${recorded.turnedOff.length} othersOff=${recorded.othersOff.length} unattendedBilling=${recorded.unattendedBilling.length} unattendedRecorded=${recorded.unattendedRecorded} othersRecorded=${recorded.othersRecorded}`,
      );
    }
    return recorded;
  } catch (err) {
    params.log?.warn(
      `evt=${ACCOUNT_USE_RECORDED_EVENT}-skipped reason=${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

const agentStoresPersisting = new Set<string>();

/**
 * The upgrade for an agent's own credential store (per-agent stores only, `PLAYER_ONE_AUTH_SINGLE_STORE` off), run
 * lazily when a read first finds it unmarked: never a walk over agents (no full scans, Frank 1 Dec). The read's copy is
 * recorded at once, so the turn that read it already sees an existing Kimi account keep unattended work, and the store
 * itself is recorded once through the locked writer. Its results are not in the notice, which speaks for the main store:
 * an agent store's changed accounts (others' use off, billing accounts kept on for unattended work) are not named there (plan 05: agent stores
 * upgrade quietly; follow-up on T-1207).
 */
export function upgradeAgentStoreOnFirstRead(
  params: { agentDir: string; store: AuthProfileStore },
  deps: {
    persist?: (agentDir: string) => Promise<unknown>;
    now?: () => number;
    hasPlacesMigrationMarker?: () => boolean;
  } = {},
): void {
  if (params.store.accountUseSince !== undefined || Object.keys(params.store.profiles ?? {}).length === 0) {
    return;
  }
  const guard: StrippedStoreGuardContext = {
    hasSidecar: hasAuthStoreSidecar(resolveAuthStorePath(params.agentDir)),
    hasPlacesMigrationMarker: (deps.hasPlacesMigrationMarker ?? hasAccountPlacesMigrationMarker)(),
  };
  if (isStoreStripped(params.store, guard)) {
    return;
  }
  recordAccountUsesInStore(params.store, (deps.now ?? Date.now)(), guard);
  if (agentStoresPersisting.has(params.agentDir)) {
    return;
  }
  agentStoresPersisting.add(params.agentDir);
  const persist = deps.persist ?? ((agentDir: string) => recordAccountUsesAtUpgrade({ agentDir }));
  void persist(params.agentDir).catch(() => {
    // Not recorded: the next read records its copy again and retries.
    agentStoresPersisting.delete(params.agentDir);
  });
}

/** Forget which agent stores are being recorded (tests). */
export function resetAgentStoreUpgradesForTests(): void {
  agentStoresPersisting.clear();
}
