/**
 * Where a harness's list is kept and what it reads now (`list.ts` says what it is): one routing setting per harness
 * (`readHarnessPoolValue`, `agents/routing/store.ts`), and the family each provider's plugin names (`familyHarnesses`).
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { readHarnessPoolValue, writeHarnessPoolValue } from "../../agents/routing/store.js";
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

export function readHarnessPoolRecord(harness: string): HarnessPoolRecord | undefined {
  return parseHarnessPoolRecord(readHarnessPoolValue(harness));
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
 * The harness's list as it reads now. A routing store that cannot be opened reads as no list stored, so the harness
 * has its defaults (its family's plan accounts, one taken out among them); a read of it that fails throws, and the
 * caller decides what that means.
 */
export function readHarnessPoolList(params: {
  harness: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  familyHarnessesOf?: HarnessFamilyReader;
}): HarnessListedAccount[] {
  return harnessPoolList({
    harness: params.harness,
    record: readHarnessPoolRecord(params.harness),
    store: params.store,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    familyHarnessesOf: params.familyHarnessesOf ?? pluginFamilyReader(params.cfg),
  });
}
