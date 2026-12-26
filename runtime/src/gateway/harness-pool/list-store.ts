/**
 * Where a harness's list is kept and what it reads now (`list.ts` says what it is): one routing setting per harness
 * (`readHarnessPoolValue`, `agents/routing/store.ts`), and the family each provider's plugin names (`familyHarnesses`).
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  addHarnessPoolValue,
  readHarnessPoolValue,
  readHarnessPoolValueStrict,
  writeHarnessPoolValue,
  type HarnessPoolValueReadResult,
} from "../../agents/routing/store.js";
import { ownSignInHarnessOfProvider } from "../../canon/harnesses/index.js";
import { machineSignInHarnessOfProvider } from "../../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { readProviderFamilyHarnessesWithPlugin } from "../../plugins/provider-runtime.js";
import {
  harnessPoolList,
  parseHarnessPoolRecord,
  type HarnessFamilyReader,
  type HarnessListedAccount,
  type HarnessPoolRecord,
} from "./list.js";
import { DEFAULT_MACHINE_QUOTA_HOLD_PERCENT } from "./machine-quota-store.js";
import { readAccountsOfOtherPools } from "./other-pools.js";
import { type HarnessSettingsFault, harnessSettingsFaultOf, HarnessSettingsUnreadableError } from "./settings-fault.js";

export type HarnessPoolRecordReadResult =
  | { status: "present"; record: HarnessPoolRecord }
  | { status: "absent" }
  | { status: "unavailable"; error?: string }
  | {
      status: "malformed";
      error?: string;
      /** What else in the record can be read, when its pool is damaged; absent when nothing stored in it can be. */
      rest?: HarnessPoolRecord;
    };

/**
 * Strict read of a harness's stored pool/binding record: distinguishes an absent row
 * (`"absent"`) from a routing store open/read failure (`"unavailable"`) or corrupt/non-object
 * stored value (`"malformed"`).
 */
export function readHarnessPoolRecordStrict(harness: string): HarnessPoolRecordReadResult {
  let raw: HarnessPoolValueReadResult;
  try {
    raw = readHarnessPoolValueStrict(harness);
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error.message : String(error) };
  }
  return harnessPoolRecordOfValue(raw);
}

function isEntryList(value: unknown): boolean {
  return Array.isArray(value) && isIdList(value.map((entry) => (entry as { profileId?: unknown } | null)?.profileId));
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0);
}

/** What a stored value reads as: the one rule for whether a harness's record is damaged. */
export function harnessPoolRecordOfValue(raw: HarnessPoolValueReadResult): HarnessPoolRecordReadResult {
  if (raw.status === "absent" || raw.status === "unavailable" || raw.status === "malformed") {
    return raw;
  }
  if (!raw.value || typeof raw.value !== "object" || Array.isArray(raw.value)) {
    return { status: "malformed", error: "stored harness pool record is not an object" };
  }
  const rawObj = raw.value as Record<string, unknown>;
  // A list that is none is never an empty one, and an entry that names no account may be one someone added or took out.
  if (rawObj.accounts !== undefined && !isEntryList(rawObj.accounts)) {
    return { status: "malformed", error: "stored harness accounts are not a list of accounts" };
  }
  if (rawObj.out !== undefined && !isIdList(rawObj.out)) {
    return { status: "malformed", error: "stored harness out is not a list of account ids" };
  }
  if (
    Object.hasOwn(rawObj, "poolId") &&
    rawObj.poolId !== undefined &&
    (typeof rawObj.poolId !== "string" || rawObj.poolId.trim().length === 0)
  ) {
    const { poolId: _damaged, ...others } = rawObj;
    const rest = parseHarnessPoolRecord(others);
    return {
      status: "malformed",
      error: "stored harness poolId must be a non-empty string",
      ...(rest ? { rest } : {}),
    };
  }
  const parsed = parseHarnessPoolRecord(raw.value);
  if (!parsed) {
    return { status: "malformed", error: "stored harness pool record could not be parsed" };
  }
  return { status: "present", record: parsed };
}

export function readHarnessPoolRecord(harness: string): HarnessPoolRecord | undefined {
  return parseHarnessPoolRecord(readHarnessPoolValue(harness));
}

/**
 * The harness's record as far as its lists can be relied on (undefined: it has none), or why they can't be. Damage to
 * its pool alone leaves the lists readable.
 */
function readHarnessLists(
  harness: string,
  readStrict: typeof readHarnessPoolRecordStrict = readHarnessPoolRecordStrict,
): { fault?: undefined; record: HarnessPoolRecord | undefined } | { fault: HarnessSettingsFault } {
  const read = readStrict(harness);
  if (read.status === "present") {
    return { record: read.record };
  }
  if (read.status === "absent") {
    return { record: undefined };
  }
  if (read.status === "malformed" && read.rest) {
    return { record: read.rest };
  }
  return { fault: harnessSettingsFaultOf(read.status) };
}

export type HarnessTakenOutRead = { fault?: undefined; ids: ReadonlySet<string> } | { fault: HarnessSettingsFault };

/**
 * The accounts someone took out of the harness's list. A `fault` says that can't be told now: any of its accounts may
 * have been taken out, so the caller uses none of them.
 */
export function readHarnessTakenOut(
  harness: string,
  readStrict?: typeof readHarnessPoolRecordStrict,
): HarnessTakenOutRead {
  const lists = readHarnessLists(harness, readStrict);
  return lists.fault ? { fault: lists.fault } : { ids: new Set(lists.record?.out ?? []) };
}

/** Active low-quota start-hold threshold (%) for a Mode 2 harness (0 = disabled, default `DEFAULT_MACHINE_QUOTA_HOLD_PERCENT`, 3). */
export function readHarnessQuotaHoldPercent(harness: string): number {
  const stored = readHarnessPoolRecord(harness)?.quotaHoldPercent;
  return stored !== undefined ? stored : DEFAULT_MACHINE_QUOTA_HOLD_PERCENT;
}

export function writeHarnessPoolRecord(harness: string, record: HarnessPoolRecord): void {
  writeHarnessPoolValue(harness, harnessPoolRecordToStore(record));
}

/** Store a record for a harness that has none, and say whether it was stored: a row already there is never replaced. */
export function addHarnessPoolRecord(harness: string, record: HarnessPoolRecord): boolean {
  return addHarnessPoolValue(harness, harnessPoolRecordToStore(record));
}

/** A record as it is stored: a setting with no value of its own is left out. */
export function harnessPoolRecordToStore(record: HarnessPoolRecord): HarnessPoolRecord {
  return {
    accounts: record.accounts,
    ...(record.out && record.out.length > 0 ? { out: record.out } : {}),
    ...(record.reporting ? { reporting: record.reporting } : {}),
    ...(record.connectors ? { connectors: record.connectors } : {}),
    ...(record.poolId ? { poolId: record.poolId } : {}),
    ...(record.routingProfile ? { routingProfile: record.routingProfile } : {}),
    ...(record.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
    ...(record.quotaHoldPercent !== undefined ? { quotaHoldPercent: record.quotaHoldPercent } : {}),
  };
}

/**
 * The family each provider's own plugin names, and the harness whose own sign-in on a computer the provider's accounts
 * are (canon `login.provider`: Google Antigravity's in Antigravity CLI's list); a plugin that cannot be read names none.
 */
export function pluginFamilyReader(cfg: PlayerOneConfig | undefined): HarnessFamilyReader {
  return (provider) => {
    const ownSignIn = ownSignInHarnessOfProvider(provider) ?? machineSignInHarnessOfProvider(provider);
    let named: readonly string[] = [];
    try {
      named = readProviderFamilyHarnessesWithPlugin({ provider, ...(cfg ? { config: cfg } : {}) });
    } catch {
      named = [];
    }
    return ownSignIn && !named.includes(ownSignIn) ? [...named, ownSignIn] : named;
  };
}

/**
 * The harness's list as it reads now. Callers that already performed a strict read pass `record`
 * (`null` when confirmed absent) so the routing store is not read a second time. An account of another pool than
 * Default and the harness's bound one never joins it by itself (`other-pools.ts`). Throws when the stored lists can't be
 * read and no `record` was passed: without them, an account someone took out would be listed.
 */
export function readHarnessPoolList(params: {
  harness: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  familyHarnessesOf?: HarnessFamilyReader;
  record?: HarnessPoolRecord | null;
  /**
   * Every family sign-in of the harness, whatever pool holds it: for the readers that ask which accounts any of the
   * harness's sessions could reach through some pool (a project's included), such as the "Let my agents use it" rows,
   * never for what the harness's own list serves. With stored lists that can't be read it is every family sign-in.
   */
  anyPool?: true;
}): HarnessListedAccount[] {
  let record = params.record ?? undefined;
  if (params.record === undefined) {
    const lists = readHarnessLists(params.harness);
    if (lists.fault && !params.anyPool) {
      throw new HarnessSettingsUnreadableError(params.harness, lists.fault);
    }
    record = lists.fault ? undefined : lists.record;
  }
  return harnessPoolList({
    harness: params.harness,
    record,
    store: params.store,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    familyHarnessesOf: params.familyHarnessesOf ?? pluginFamilyReader(params.cfg),
    ...(params.anyPool ? {} : { belongsElsewhere: readAccountsOfOtherPools(record?.poolId) }),
  });
}
