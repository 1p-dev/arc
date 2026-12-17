/**
 * Where a harness's list is kept and what it reads now (`list.ts` says what it is): one routing setting per harness
 * (`readHarnessPoolValue`, `agents/routing/store.ts`), and the family each provider's plugin names (`familyHarnesses`).
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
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

export type HarnessPoolRecordReadResult =
  | { status: "present"; record: HarnessPoolRecord }
  | { status: "absent" }
  | { status: "unavailable"; error?: string }
  | { status: "malformed"; error?: string };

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
  if (raw.status === "absent" || raw.status === "unavailable" || raw.status === "malformed") {
    return raw;
  }
  if (!raw.value || typeof raw.value !== "object" || Array.isArray(raw.value)) {
    return { status: "malformed", error: "stored harness pool record is not an object" };
  }
  const rawObj = raw.value as Record<string, unknown>;
  if (
    Object.hasOwn(rawObj, "poolId") &&
    rawObj.poolId !== undefined &&
    (typeof rawObj.poolId !== "string" || rawObj.poolId.trim().length === 0)
  ) {
    return { status: "malformed", error: "stored harness poolId must be a non-empty string" };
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

/** Active low-quota start-hold threshold (%) for a Mode 2 harness (0 = disabled, default `DEFAULT_MACHINE_QUOTA_HOLD_PERCENT`, 3). */
export function readHarnessQuotaHoldPercent(harness: string): number {
  const stored = readHarnessPoolRecord(harness)?.quotaHoldPercent;
  return stored !== undefined ? stored : DEFAULT_MACHINE_QUOTA_HOLD_PERCENT;
}

export function writeHarnessPoolRecord(harness: string, record: HarnessPoolRecord): void {
  writeHarnessPoolValue(harness, {
    accounts: record.accounts,
    ...(record.out && record.out.length > 0 ? { out: record.out } : {}),
    ...(record.reporting ? { reporting: record.reporting } : {}),
    ...(record.connectors ? { connectors: record.connectors } : {}),
    ...(record.poolId ? { poolId: record.poolId } : {}),
    ...(record.routingProfile ? { routingProfile: record.routingProfile } : {}),
    ...(record.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
    ...(record.quotaHoldPercent !== undefined ? { quotaHoldPercent: record.quotaHoldPercent } : {}),
  });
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
 * Default and the harness's bound one never joins it by itself (`other-pools.ts`).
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
   * never for what the harness's own list serves.
   */
  anyPool?: true;
}): HarnessListedAccount[] {
  const record = params.record === undefined ? readHarnessPoolRecord(params.harness) : (params.record ?? undefined);
  return harnessPoolList({
    harness: params.harness,
    record,
    store: params.store,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    familyHarnessesOf: params.familyHarnessesOf ?? pluginFamilyReader(params.cfg),
    ...(params.anyPool ? {} : { belongsElsewhere: readAccountsOfOtherPools(record?.poolId) }),
  });
}
