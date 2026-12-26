import {
  type AccountOthersOff,
  type AccountTurnedOff,
  type CleanedRules,
  accountUseUpgradeNotice,
  providersOfRemovedAccounts,
  recordAccountUsesAtUpgrade,
  upgradeAgentStoreOnFirstRead,
} from "../agents/auth-profiles/account-use-upgrade.js";
import { isAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import { ensureAuthProfileStore, setUnmarkedAgentStoreHook } from "../agents/auth-profiles/store.js";
import { cleanAgentChainsOfAccountsNotInStore } from "../agents/routing/removed-account-agent-chains.js";
import {
  chainEntryProvider,
  cleanRoutingOfAccountsNotInStore,
  type RemovedAccountsCleanup,
  routingNamingAccounts,
  setRoutingCleanedListener,
} from "../agents/routing/removed-account-entries.js";
import { cleanHarnessModelsOfAccountsNotInStore } from "../agents/routing/removed-account-harness-models.js";
import type { RemovedProviderRowsSweepOutcome } from "../agents/routing/removed-provider-rows-sweep.js";
import { setRemovedFallbackNoticeListener } from "../agents/routing/router.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { playerOneStatePath } from "../canon/paths.js";
import { providerConsumerLabel } from "../canon/provider-account-subject.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The boot step of the upgrade to the account-use switches (Use in Arc, T-1206; `account-use-upgrade.ts`), and the
 * boot pass that cleans routing of accounts no longer in the store (`removed-account-entries.ts`, and the agents' model
 * settings, `removed-account-agent-chains.ts`). Both run at once, before a turn routes; the one bell notice waits for
 * the bell. What the notice will say is kept in `account-use-upgrade.json` in the state directory until it rings, so a
 * restart between the two still rings it once.
 */

const log = createSubsystemLogger("gateway/account-use");

export type AccountUseNoticeRecord = {
  version: 1;
  pending?: {
    turnedOff: AccountTurnedOff[];
    othersOff?: AccountOthersOff[];
    unattendedBilling?: AccountOthersOff[];
    rulesNamingThem: number;
    defaultNamingThem?: boolean;
    cleaned?: CleanedRules;
  };
};

export type AccountUseNoticeDeps = {
  record: typeof recordAccountUsesAtUpgrade;
  naming: (profileIds: ReadonlySet<string>) => { rules: number; defaultChain: boolean };
  profileIdsInStore: () => ReadonlySet<string>;
  cleanRouting: (profileIdsInStore: ReadonlySet<string>) => Promise<RemovedAccountsCleanup | undefined>;
  cleanAgentChains: (profileIdsInStore: ReadonlySet<string>) => Promise<number>;
  cleanHarnessModels: (profileIdsInStore: ReadonlySet<string>) => Promise<string[]>;
  readRecord: () => Promise<AccountUseNoticeRecord>;
  writeRecord: (record: AccountUseNoticeRecord) => Promise<void>;
  notify: (message: string) => Promise<unknown>;
};

function parseRecord(value: unknown): AccountUseNoticeRecord {
  if (!value || typeof value !== "object") {
    return { version: 1 };
  }
  const pending = (value as AccountUseNoticeRecord).pending;
  if (!pending || !Array.isArray(pending.turnedOff) || typeof pending.rulesNamingThem !== "number") {
    return { version: 1 };
  }
  return { version: 1, pending };
}

function productionDeps(signal?: AbortSignal): AccountUseNoticeDeps {
  const file = playerOneStatePath("account-use-upgrade.json");
  return {
    record: recordAccountUsesAtUpgrade,
    naming: (profileIds) => {
      const found = routingNamingAccounts(readRoutingTable(), profileIds);
      return { rules: found.rules.length, defaultChain: found.defaultChain };
    },
    // Empty (no cleanup) with per-agent credential stores, where an account missing here may live in an agent's own.
    profileIdsInStore: () =>
      isAuthSingleStoreEnabled()
        ? new Set(Object.keys(ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }).profiles ?? {}))
        : new Set<string>(),
    cleanRouting: (ids) => cleanRoutingOfAccountsNotInStore(ids),
    cleanAgentChains: (ids) => cleanAgentChainsOfAccountsNotInStore(ids, signal ? { signal } : {}),
    cleanHarnessModels: (ids) => cleanHarnessModelsOfAccountsNotInStore(ids),
    readRecord: async () => parseRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    notify: (message) => notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" }),
  };
}

/** Adds what a cleanup did to the notice still to ring. */
async function noteCleaned(
  cleaned: { rules: number; lists?: number; defaultChain?: boolean; providers: readonly string[] },
  deps: Pick<AccountUseNoticeDeps, "readRecord" | "writeRecord">,
): Promise<void> {
  const lists = cleaned.lists ?? 0;
  if (cleaned.rules === 0 && lists === 0 && !cleaned.defaultChain) {
    return;
  }
  const record = await deps.readRecord();
  const pending = record.pending ?? { turnedOff: [], rulesNamingThem: 0 };
  const before = pending.cleaned;
  const totalLists = (before?.lists ?? 0) + lists;
  await deps.writeRecord({
    version: 1,
    pending: {
      ...pending,
      cleaned: {
        rules: (before?.rules ?? 0) + cleaned.rules,
        ...(totalLists > 0 ? { lists: totalLists } : {}),
        ...(before?.defaultChain || cleaned.defaultChain ? { defaultChain: true } : {}),
        providers: [...new Set([...(before?.providers ?? []), ...cleaned.providers])],
      },
    },
  });
}

function cleanedFromAccounts(cleaned: RemovedAccountsCleanup) {
  return {
    rules: cleaned.rules.length,
    defaultChain: cleaned.defaultChain,
    providers: providersOfRemovedAccounts(cleaned.accounts),
  };
}

/** Adds what the one-time removed-provider routing sweep cleaned into the same bell notice (no-op when empty). */
export async function noteRemovedProviderRowsSweep(
  outcome: RemovedProviderRowsSweepOutcome,
  deps: Pick<AccountUseNoticeDeps, "readRecord" | "writeRecord"> = productionDeps(),
): Promise<void> {
  if (outcome.status !== "done" || outcome.removals.length === 0) {
    return;
  }
  const rules = new Set<string>();
  const lists = new Set<string>();
  const providers = new Set<string>();
  let defaultChain = false;
  for (const { where, entry } of outcome.removals) {
    if (where === "default") {
      defaultChain = true;
    } else if (where.startsWith("rule:")) {
      rules.add(where.slice(5));
    } else if (where.startsWith("list:")) {
      lists.add(where.slice(5));
    }
    const provider = chainEntryProvider(entry);
    if (provider) {
      providers.add(providerConsumerLabel(provider));
    }
  }
  try {
    await noteCleaned({ rules: rules.size, lists: lists.size, defaultChain, providers: [...providers] }, deps);
  } catch (err) {
    log.warn(`evt=account_use_sweep_notice_failed error=${formatErrorMessage(err)}`);
  }
}

/**
 * The upgrade, once, then the boot pass over routing, and what the notice will say. It swallows its own failures: each
 * part that fails leaves the others to run.
 */
export async function runAccountUseUpgrade(
  deps?: AccountUseNoticeDeps,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const d = deps ?? productionDeps(opts.signal);
  try {
    const recorded = await d.record({ log: log.child("record") });
    if (
      recorded &&
      (recorded.turnedOff.length > 0 || recorded.othersOff.length > 0 || recorded.unattendedBilling.length > 0)
    ) {
      let naming = { rules: 0, defaultChain: false };
      try {
        naming = d.naming(new Set(recorded.turnedOff.map((account) => account.profileId)));
      } catch (err) {
        log.warn(`evt=account_use_rules_uncounted error=${formatErrorMessage(err)}`);
      }
      const record = await d.readRecord();
      await d.writeRecord({
        version: 1,
        pending: {
          ...record.pending,
          turnedOff: recorded.turnedOff,
          ...(recorded.othersOff.length > 0 ? { othersOff: recorded.othersOff } : {}),
          ...(recorded.unattendedBilling.length > 0 ? { unattendedBilling: recorded.unattendedBilling } : {}),
          rulesNamingThem: naming.rules,
          ...(naming.defaultChain ? { defaultNamingThem: true } : {}),
        },
      });
    }
  } catch (err) {
    log.warn(`evt=account_use_upgrade_failed error=${formatErrorMessage(err)}`);
  }
  // Every boot, cheap: routing entries naming accounts the store no longer holds (a removal that happened while the
  // cleanup could not run, or before it existed: mai's 11 rules and its default chain).
  try {
    const ids = d.profileIdsInStore();
    const cleaned = await d.cleanRouting(ids);
    if (cleaned) {
      await noteCleaned(cleanedFromAccounts(cleaned), d);
    }
    await d.cleanAgentChains(ids);
    await d.cleanHarnessModels(ids);
  } catch (err) {
    log.warn(`evt=account_use_routing_cleanup_failed error=${formatErrorMessage(err)}`);
  }
}

/** The one bell notice, then the record without it, so it rings once. */
export async function announceAccountUse(
  deps: Pick<AccountUseNoticeDeps, "readRecord" | "writeRecord" | "notify"> = productionDeps(),
): Promise<void> {
  try {
    const record = await deps.readRecord();
    const message = record.pending ? accountUseUpgradeNotice(record.pending) : undefined;
    if (!message) {
      if (record.pending) {
        await deps.writeRecord({ version: 1 });
      }
      return;
    }
    await deps.notify(message);
    await deps.writeRecord({ version: 1 });
    log.info(
      `evt=account_use_announced turnedOff=${record.pending?.turnedOff.length ?? 0} rules=${record.pending?.rulesNamingThem ?? 0} cleaned=${record.pending?.cleaned?.rules ?? 0}`,
    );
  } catch (err) {
    log.warn(`evt=account_use_announce_failed error=${formatErrorMessage(err)}`);
  }
}

/**
 * From boot on, a cleanup after an account removal is added to the notice and rings at once, so
 * the operator hears which rules changed when they change, not at the next boot (plan 05: "the one notice lists the
 * rules changed").
 */
export function announceRoutingCleanups(
  deps: Pick<AccountUseNoticeDeps, "readRecord" | "writeRecord" | "notify"> = productionDeps(),
): void {
  setRoutingCleanedListener(async (cleaned) => {
    await noteCleaned(cleanedFromAccounts(cleaned), deps);
    await announceAccountUse(deps);
  });
  setRemovedFallbackNoticeListener(async (notice) => {
    await deps.notify(notice.message);
  });
}

/** From boot on, an agent's own credential store is upgraded when a read first finds it unmarked (per-agent stores). */
export function upgradeAgentStoresOnRead(): void {
  setUnmarkedAgentStoreHook((params) => upgradeAgentStoreOnFirstRead(params));
}
