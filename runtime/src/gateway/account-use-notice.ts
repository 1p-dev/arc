import {
  type AccountTurnedOff,
  accountUseUpgradeNotice,
  countRulesNamingAccounts,
  recordAccountUsesAtUpgrade,
} from "../agents/auth-profiles/account-use-upgrade.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { playerOneStatePath } from "../canon/paths.js";
import { notifyOperator } from "../channels/operator/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import { createSubsystemLogger } from "../logging/subsystem.js";

/**
 * The boot step of the upgrade to the account-use switches (Use in Arc, T-1206; `account-use-upgrade.ts`): it records
 * at once, before a turn routes, and its one bell notice waits for the bell (`ACCOUNT_USE_NOTICE_DELAY_MS`). What the
 * notice will say is kept in `account-use-upgrade.json` in the state directory until it rings, so a restart between the
 * two still rings it once.
 */

const log = createSubsystemLogger("gateway/account-use");

export const ACCOUNT_USE_NOTICE_DELAY_MS = 30_000;

export type AccountUseNoticeRecord = {
  version: 1;
  pending?: {
    turnedOff: AccountTurnedOff[];
    rulesNamingThem: number;
    cleaned?: { rules: number; names: string[] };
  };
};

export type AccountUseNoticeDeps = {
  record: typeof recordAccountUsesAtUpgrade;
  countRules: (profileIds: ReadonlySet<string>) => number;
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

function productionDeps(): AccountUseNoticeDeps {
  const file = playerOneStatePath("account-use-upgrade.json");
  return {
    record: recordAccountUsesAtUpgrade,
    countRules: (profileIds) => countRulesNamingAccounts(readRoutingTable(), profileIds),
    readRecord: async () => parseRecord(await readJsonFile<unknown>(file)),
    writeRecord: (record) => writeJsonAtomic(file, record, { trailingNewline: true }),
    notify: (message) => notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" }),
  };
}

/** The upgrade, once, and what its notice will say. It swallows its own failures. */
export async function runAccountUseUpgrade(deps: AccountUseNoticeDeps = productionDeps()): Promise<void> {
  try {
    const recorded = await deps.record({ log: log.child("record") });
    if (!recorded || recorded.turnedOff.length === 0) {
      return;
    }
    let rulesNamingThem = 0;
    try {
      rulesNamingThem = deps.countRules(new Set(recorded.turnedOff.map((account) => account.profileId)));
    } catch (err) {
      log.warn(`evt=account_use_rules_uncounted error=${formatErrorMessage(err)}`);
    }
    await deps.writeRecord({ version: 1, pending: { turnedOff: recorded.turnedOff, rulesNamingThem } });
  } catch (err) {
    log.warn(`evt=account_use_upgrade_failed error=${formatErrorMessage(err)}`);
  }
}

/** Adds the rules the upgrade cleaned of removed accounts to the notice still to ring. */
export async function noteCleanedRules(
  cleaned: { rules: number; names: string[] },
  deps: Pick<AccountUseNoticeDeps, "readRecord" | "writeRecord"> = productionDeps(),
): Promise<void> {
  if (cleaned.rules === 0) {
    return;
  }
  try {
    const record = await deps.readRecord();
    const pending = record.pending ?? { turnedOff: [], rulesNamingThem: 0 };
    await deps.writeRecord({ version: 1, pending: { ...pending, cleaned } });
  } catch (err) {
    log.warn(`evt=account_use_cleaned_unrecorded error=${formatErrorMessage(err)}`);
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
