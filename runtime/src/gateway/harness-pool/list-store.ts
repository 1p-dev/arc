/**
 * Where a harness's list is kept and what it reads now (`list.ts` says what it is): one routing setting per harness
 * (`readHarnessPoolValue`, `agents/routing/store.ts`), and the family each provider's plugin names (`familyHarnesses`).
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { readHarnessPoolValue, writeHarnessPoolValue } from "../../agents/routing/store.js";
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
  });
}

/** The family each provider's own plugin names; a plugin that cannot be read names none. */
export function pluginFamilyReader(cfg: PlayerOneConfig | undefined): HarnessFamilyReader {
  return (provider) => {
    try {
      return readProviderFamilyHarnessesWithPlugin({ provider, ...(cfg ? { config: cfg } : {}) });
    } catch {
      return [];
    }
  };
}

/** The harness's list as it reads now. Throws when the routing store cannot be read; the caller decides what that means. */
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
