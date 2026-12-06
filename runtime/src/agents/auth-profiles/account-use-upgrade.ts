/**
 * The upgrade to the account-use switches (Use in Arc, T-1206, plan section 05). Once per store, it records:
 * - "Use in Arc" off (`by: "upgrade"`) for every account whose provider's catalogue default is off and that nobody has
 *   set: from now on Arc never uses it, picked or not;
 * - "Unattended work" on (`by: "upgrade"`) for every other account that carries the switch and nobody has set, so no
 *   job running today stops when a provider's default for it is off.
 * and sets `accountUseSince`. Today's places ("only when you pick it") are kept as they are; routing rules are never
 * rewritten (the operator's settings stay theirs): a rule naming an account now off skips it.
 *
 * Copied from `account-yes-upgrade.ts`: not a migration with a marker in 1p.db, since the records live in the
 * credential store, which an older image keeps as foreign keys and an import can replace; the store's own mark says
 * whether it ran. Run at boot after `recordYesForAutomaticUses`, through the store's locked writer. It swallows its own
 * failures: until it runs, the catalogue defaults answer by themselves, which already reads such an account as off.
 *
 * Then one bell notice, once, naming the accounts it turned off and counting the routing rules that name them. No
 * provider is named here: the names and the reason come from the store and the provider's catalogue.
 */

import { ACCOUNT_USE_BY_UPGRADE, type AccountUseSetting } from "../../canon/account-use.js";
import { authProfileDisplayName } from "../../canon/account-name.js";
import { providerAccountSubject } from "../../canon/provider-account-subject.js";
import type { ModelRoutingConfig, RoutingListRef } from "../../config/types.model-routing.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { accountUse, setAccountUse } from "./account-use.js";
import { updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileStore } from "./types.js";

/** The event the upgrade logs once, for a log sweep and the test that asserts it. */
export const ACCOUNT_USE_RECORDED_EVENT = "account-use-recorded";

/** One account the upgrade turned off in Arc, as the notice names it. */
export type AccountTurnedOff = { profileId: string; name: string; reason?: string };

/** What the upgrade recorded. */
export type AccountUseUpgrade = {
  turnedOff: AccountTurnedOff[];
  /** How many accounts had "Unattended work" recorded on. */
  unattendedRecorded: number;
  since: number;
};

function accountName(store: AuthProfileStore, profileId: string): string {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
  const email = (credential as { email?: unknown } | undefined)?.email;
  return providerAccountSubject({
    profileId,
    ...(credential ? { provider: credential.provider } : {}),
    ...(authProfileDisplayName(credential) ? { accountName: authProfileDisplayName(credential) } : {}),
    ...(typeof email === "string" ? { email } : {}),
  });
}

/**
 * Record, in the store in hand, what the switches start as, and mark the store. Undefined when it ran before. Pure over
 * the store: the boot step below holds the lock.
 */
export function recordAccountUsesInStore(store: AuthProfileStore, now: number): AccountUseUpgrade | undefined {
  if (store.accountUseSince !== undefined) {
    return undefined;
  }
  const at = new Date(now).toISOString();
  const record = (allowed: boolean): AccountUseSetting => ({ allowed, by: ACCOUNT_USE_BY_UPGRADE, at });
  const turnedOff: AccountTurnedOff[] = [];
  let unattendedRecorded = 0;
  for (const profileId of Object.keys(store.profiles ?? {})) {
    const arc = accountUse(store, profileId, "arc");
    if (arc && !arc.setting && arc.default === "off") {
      if (setAccountUse(store, profileId, "arc", record(false)).ok) {
        turnedOff.push({
          profileId,
          name: accountName(store, profileId),
          ...(arc.warning ? { reason: arc.warning } : {}),
        });
      }
      continue;
    }
    const unattended = accountUse(store, profileId, "unattended");
    if (unattended && !unattended.setting && setAccountUse(store, profileId, "unattended", record(true)).ok) {
      unattendedRecorded += 1;
    }
  }
  store.accountUseSince = now;
  return { turnedOff, unattendedRecorded, since: now };
}

/** The models of one chain reference, when it names them itself. */
function modelsOf(ref: RoutingListRef | undefined, lists: ModelRoutingConfig["lists"]): readonly string[] {
  if (!ref) {
    return [];
  }
  if ("list" in ref) {
    return lists?.[ref.list]?.models ?? [];
  }
  if ("models" in ref && Array.isArray(ref.models)) {
    return ref.models;
  }
  return [];
}

/** The account a chain entry names by `@profile`, if any. */
export function chainEntryProfile(entry: string): string | undefined {
  const { ref } = splitTrailingThinkingLevel(entry);
  return splitTrailingAuthProfile(ref).profile?.trim() || undefined;
}

/**
 * How many routing rules (and the default chain, counted as one) name any of these accounts by `@profile`. A rule that
 * uses a list counts once, by the list's models.
 */
export function countRulesNamingAccounts(table: ModelRoutingConfig, profileIds: ReadonlySet<string>): number {
  if (profileIds.size === 0) {
    return 0;
  }
  const names = (models: readonly string[]) =>
    models.some((entry) => {
      const profile = chainEntryProfile(entry);
      return profile !== undefined && profileIds.has(profile);
    });
  let count = 0;
  for (const rule of table.rules ?? []) {
    if (names(modelsOf(rule.use, table.lists))) {
      count += 1;
    }
  }
  if (names(modelsOf(table.default, table.lists))) {
    count += 1;
  }
  return count;
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) {
    return names[0] ?? "";
  }
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * The one bell notice: which accounts are now off in Arc and why, and how many rules that name them skip them; and, when
 * the upgrade cleaned rules of removed accounts, how many. Undefined when there is nothing to say.
 */
export function accountUseUpgradeNotice(params: {
  turnedOff: readonly AccountTurnedOff[];
  rulesNamingThem: number;
  cleaned?: { rules: number; names: readonly string[] };
}): string | undefined {
  const parts: string[] = [];
  if (params.turnedOff.length > 0) {
    const names = joinNames(params.turnedOff.map((account) => account.name));
    const reason = params.turnedOff.find((account) => account.reason)?.reason;
    const one = params.turnedOff.length === 1;
    const rules =
      params.rulesNamingThem > 0
        ? `, and ${params.rulesNamingThem} routing ${params.rulesNamingThem === 1 ? "rule" : "rules"} that named ${one ? "it skip it" : "them skip them"}`
        : "";
    parts.push(
      `${names} ${one ? "is" : "are"} now off in Arc: Arc no longer uses ${one ? "it" : "them"}, even when picked${rules}.${reason ? ` ${reason}` : ""} Accounts used only by a harness on your computers aren't affected. Turn one back on in Admin → Accounts, in its account window.`,
    );
  }
  if (params.cleaned && params.cleaned.rules > 0) {
    const n = params.cleaned.rules;
    parts.push(
      `${n} routing ${n === 1 ? "rule no longer names" : "rules no longer name"} ${joinNames(params.cleaned.names) || "accounts"}, which ${params.cleaned.names.length === 1 ? "was" : "were"} removed.`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

/**
 * The boot step: record once, through the locked writer. Returns what it recorded, or undefined when done before or
 * when it could not run (said once, at warn).
 */
export async function recordAccountUsesAtUpgrade(
  params: {
    agentDir?: string;
    now?: number;
    log?: { info: (message: string) => void; warn: (message: string) => void };
  } = {},
): Promise<AccountUseUpgrade | undefined> {
  let recorded: AccountUseUpgrade | undefined;
  let read = false;
  try {
    await updateAuthProfileStoreWithLock({
      agentDir: params.agentDir ?? resolvePlayerOneCodingAgentDir(),
      updater: (store) => {
        read = true;
        recorded = recordAccountUsesInStore(store, params.now ?? Date.now());
        return recorded !== undefined;
      },
    });
    if (!read) {
      params.log?.warn(`evt=${ACCOUNT_USE_RECORDED_EVENT}-skipped reason=store_unreadable`);
      return undefined;
    }
    if (recorded) {
      params.log?.info(
        `evt=${ACCOUNT_USE_RECORDED_EVENT} turnedOff=${recorded.turnedOff.length} unattendedRecorded=${recorded.unattendedRecorded}`,
      );
    }
    return recorded;
  } catch (err) {
    params.log?.warn(`evt=${ACCOUNT_USE_RECORDED_EVENT}-skipped reason=${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
