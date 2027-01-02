/**
 * Mode 1 (`endpoint-routed`) harness pool binding & automatic legacy migration,
 * plus Mode 2 (`machine-signed-in`) default machine binding (D-1203; plan
 * 03-pools-and-harnesses.md §3).
 *
 * Upgrade migration (idempotent, on first read/upgrade):
 * - An endpoint-routed harness whose legacy `harnessPool:<name>` record was NOT
 *   customized by the operator binds directly to `"default"` (`Default Pool`).
 * - An endpoint-routed harness whose legacy `harnessPool:<name>` record WAS
 *   customized (explicit `out` exclusions, explicitly added billing/non-family
 *   accounts, or customized account order) gets an auto-created named pool
 *   (e.g. `"Claude Code Pool"`, slug `"claude-code-pool"`) containing its exact
 *   legacy account list, and binds `poolId` to that pool.
 */

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { emptyDefaultFailClosedPool } from "../../agents/routing/active-pool.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  isRoutingStorePoolsLost,
  warnRoutingDbDegraded,
} from "../../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  buildDefaultPoolAccountOrder,
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  listAccountPools,
  normalizeAccountPoolId,
  readAccountPool,
  seedDefaultAccountPoolFromLegacy,
  writeAccountPool,
} from "../../agents/routing/pools-store.js";
import { removedAccountRecordIfSingleStore } from "../../agents/routing/removed-account-refusal.js";
import { wasRemovedInArc } from "../../agents/routing/removed-accounts.js";
import { readRoutingTable } from "../../agents/routing/store.js";
import { harnessDisplayName, isEndpointRoutedHarness } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { generateUniquePoolId } from "../server-methods/pools.js";
import {
  pluginFamilyReader,
  readHarnessPoolRecord,
  readHarnessPoolRecordStrict,
  writeHarnessPoolRecord,
  type HarnessPoolRecordReadResult,
} from "./list-store.js";
import { harnessPoolList, type HarnessFamilyReader, type HarnessPoolRecord, isKeyAccount } from "./list.js";
import { normalizeQuotaHoldPercent } from "./machine-quota-store.js";
import { type BelongsElsewhere, readAccountsOfOtherPools } from "./other-pools.js";
import { harnessSettingsFaultOf, harnessSettingsFaultWords } from "./settings-fault.js";

const log = createSubsystemLogger("gateway/harness-pool-binding");
const UNREADABLE_HARNESS_POOL_ID = "__unreadable__";
export const REMOVED_ACCOUNT_HARNESS_POOL_ID = "__removed_account__";

export type HarnessBoundPoolResult = {
  poolId: string;
  poolName: string;
  pool: AccountPool;
  /** The bound pool has no row; `pool` is an empty stand-in. */
  poolMissing?: true;
  migrated: boolean;
  routingProfile?: string;
};

export type HarnessBoundPoolDeps = {
  readRecord?: typeof readHarnessPoolRecord;
  readRecordStrict?: typeof readHarnessPoolRecordStrict;
  writeRecord?: typeof writeHarnessPoolRecord;
  readPool?: typeof readAccountPool;
  listPools?: typeof listAccountPools;
  writePool?: typeof writeAccountPool;
  seedDefaultPool?: typeof seedDefaultAccountPoolFromLegacy;
  familyHarnessesOf?: HarnessFamilyReader;
  /** Accounts of another pool than Default (`other-pools.ts`); read from the pools when absent. */
  belongsElsewhere?: BelongsElsewhere;
  now?: () => number;
};

function nonMachineProfileIds(store: AuthProfileStore | undefined): string[] {
  if (!store?.profiles) {
    return [];
  }
  return Object.entries(store.profiles)
    .filter(([, cred]) => cred.type !== "machine")
    .map(([id]) => id);
}

function fallbackDefaultPool(store: AuthProfileStore | undefined): AccountPool {
  if (!isRoutingStoreAvailable()) {
    if (isPoolFenceSeen()) {
      return emptyDefaultFailClosedPool();
    }
    warnRoutingDbDegraded();
  }
  let providerOrder: string[] = [];
  try {
    providerOrder = readRoutingTable().providerOrder ?? [];
  } catch {
    providerOrder = [];
  }
  return {
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: buildDefaultPoolAccountOrder({
      providerOrder,
      accountOrderByProvider: store?.order,
      allProfileIds: nonMachineProfileIds(store),
      resolveProvider: (id) => store?.profiles?.[id]?.provider,
    }),
    strategy: { kind: "inherit" },
  };
}

/**
 * True when an unbound `harnessPool:<name>` record's `accounts` or `out` names an account recorded
 * in `removed_accounts` (still missing from `store.profiles`, in single-store mode).
 * Keyed strictly on the removal record: ids merely missing from `store` without a record behave as before.
 */
export function harnessRecordNamesRemovedAccount(
  record: HarnessPoolRecord | undefined,
  store: AuthProfileStore | undefined,
): boolean {
  if (!record || !store) {
    return false;
  }
  const hasProfile = (id: string) => Object.hasOwn(store.profiles, id);
  for (const entry of record.accounts) {
    if (wasRemovedInArc(removedAccountRecordIfSingleStore(entry.profileId, hasProfile))) {
      return true;
    }
  }
  if (record.out) {
    for (const id of record.out) {
      if (wasRemovedInArc(removedAccountRecordIfSingleStore(id, hasProfile))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether a legacy `harnessPool:<name>` record reflects operator
 * customization rather than an untouched default family list. Both sides leave
 * out accounts of another pool (`other-pools.ts`, D-1214): a clean list is not
 * "customized" just because another pool's sign-in would have joined it, and
 * another pool's sign-in stored in it makes it no more so.
 */
export function isLegacyHarnessListCustomized(params: {
  harness: string;
  record: HarnessPoolRecord | undefined;
  store?: AuthProfileStore;
  cfg?: PlayerOneConfig;
  familyHarnessesOf?: HarnessFamilyReader;
  /** Read from the pools when absent. */
  belongsElsewhere?: BelongsElsewhere;
}): boolean {
  const { record } = params;
  if (!record) {
    return false;
  }
  if (harnessRecordNamesRemovedAccount(record, params.store)) {
    return true;
  }
  if (record.out && record.out.length > 0) {
    return true;
  }
  if (record.accounts.length === 0) {
    return false;
  }
  if (record.accounts.some((entry) => entry.yes !== undefined)) {
    return true;
  }
  if (!params.store) {
    return record.accounts.length > 0;
  }
  const belongsElsewhere = params.belongsElsewhere ?? readAccountsOfOtherPools(undefined);
  const defaultFamilyIds = harnessPoolList({
    harness: params.harness,
    record: undefined,
    store: params.store,
    ...(params.cfg ? { cfg: params.cfg } : {}),
    familyHarnessesOf: params.familyHarnessesOf ?? pluginFamilyReader(params.cfg),
    belongsElsewhere,
  })
    // A key that joined because it is on for chat is no change someone made to the list.
    .filter(
      ({ profileId, canBill }) =>
        !canBill &&
        (!isKeyAccount(params.store!, profileId) || record.accounts.some((entry) => entry.profileId === profileId)),
    )
    .map((account) => account.profileId);
  const storedIds = record.accounts
    .map((entry) => entry.profileId)
    .filter((id) => Object.hasOwn(params.store!.profiles, id) && !belongsElsewhere(id));
  if (storedIds.length !== defaultFamilyIds.length) {
    return true;
  }
  return storedIds.some((id, index) => id !== defaultFamilyIds[index]);
}

/**
 * Resolve the Account Pool bound to an endpoint-routed harness, performing
 * one-time idempotent migration from legacy `harnessPool:<name>` when `poolId`
 * is not yet stored.
 */
export function resolveHarnessBoundPool(
  params: {
    harness: string;
    store?: AuthProfileStore;
    cfg?: PlayerOneConfig;
    /** When false, compute the migrated pool without writing to SQLite (e.g. dry reads when store unavailable). */
    migrate?: boolean;
  },
  deps: HarnessBoundPoolDeps = {},
): HarnessBoundPoolResult {
  const writeRecord = deps.writeRecord ?? writeHarnessPoolRecord;
  const readPool = deps.readPool ?? readAccountPool;
  const listPools = deps.listPools ?? listAccountPools;
  const writePool = deps.writePool ?? writeAccountPool;
  const seedDefault = deps.seedDefaultPool ?? seedDefaultAccountPoolFromLegacy;

  let record: HarnessPoolRecord | undefined;
  if (deps.readRecordStrict || !deps.readRecord) {
    const strict: HarnessPoolRecordReadResult = (deps.readRecordStrict ?? readHarnessPoolRecordStrict)(params.harness);
    if (strict.status === "unavailable" || strict.status === "malformed") {
      log.warn(
        `evt=harness-pool-binding-unread harness=${params.harness} status=${strict.status}${strict.error ? ` error=${strict.error}` : ""}`,
      );
      const unreadablePool: AccountPool = {
        id: UNREADABLE_HARNESS_POOL_ID,
        name: "Unavailable",
        isDefault: false,
        accountOrder: [],
        strategy: { kind: "inherit" },
      };
      return {
        poolId: unreadablePool.id,
        poolName: unreadablePool.name,
        pool: unreadablePool,
        migrated: false,
      };
    }
    record = strict.status === "present" ? strict.record : undefined;
  } else {
    record = deps.readRecord(params.harness);
  }
  const routingProfile = record?.routingProfile;

  // Already bound to a pool: return it directly (default fallback only when bound to "default").
  if (record?.poolId) {
    const boundId = record.poolId.trim().toLowerCase();
    const existing = readPool(boundId);
    if (existing) {
      return {
        poolId: existing.id,
        poolName: existing.name,
        pool: existing,
        migrated: false,
        ...(routingProfile ? { routingProfile } : {}),
      };
    }
    if (boundId === DEFAULT_ACCOUNT_POOL_ID) {
      const def = fallbackDefaultPool(params.store);
      return {
        poolId: def.id,
        poolName: def.name,
        pool: def,
        migrated: false,
        ...(routingProfile ? { routingProfile } : {}),
      };
    }
    // Bound non-default pool was deleted or is missing: fail closed with an empty
    // non-default pool rather than silently falling open to Default Pool (cross-payer invariant).
    const emptyMissingPool: AccountPool = {
      id: boundId,
      name: boundId,
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    };
    return {
      poolId: boundId,
      poolName: boundId,
      pool: emptyMissingPool,
      poolMissing: true,
      migrated: false,
      ...(routingProfile ? { routingProfile } : {}),
    };
  }

  // First read / upgrade for an endpoint-routed harness without `poolId`. Another pool's accounts never count, and are
  // never carried into the pool a migration makes (D-1214).
  const belongsElsewhere = deps.belongsElsewhere ?? readAccountsOfOtherPools(undefined);
  const namesRemovedAccount =
    isEndpointRoutedHarness(params.harness) && harnessRecordNamesRemovedAccount(record, params.store);
  const customized =
    isEndpointRoutedHarness(params.harness) &&
    (namesRemovedAccount ||
      isLegacyHarnessListCustomized({
        harness: params.harness,
        record,
        store: params.store,
        cfg: params.cfg,
        familyHarnessesOf: deps.familyHarnessesOf,
        belongsElsewhere,
      }));

  if (!customized) {
    const def = readPool(DEFAULT_ACCOUNT_POOL_ID) ?? fallbackDefaultPool(params.store);
    const shouldMigrate =
      params.migrate !== false && isEndpointRoutedHarness(params.harness) && !isRoutingStorePoolsLost();
    if (shouldMigrate) {
      try {
        writeRecord(params.harness, {
          accounts: record?.accounts ?? [],
          ...(record?.out ? { out: record.out } : {}),
          ...(record?.reporting ? { reporting: record.reporting } : {}),
          ...(record?.connectors ? { connectors: record.connectors } : {}),
          ...(record?.routingProfile ? { routingProfile: record.routingProfile } : {}),
          ...(record?.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
          ...(record?.quotaHoldPercent !== undefined ? { quotaHoldPercent: record.quotaHoldPercent } : {}),
          poolId: DEFAULT_ACCOUNT_POOL_ID,
        });
      } catch (err) {
        log.warn(`evt=harness-pool-migrate-default-failed harness=${params.harness} error=${String(err)}`);
      }
    }
    return {
      poolId: def.id,
      poolName: def.name,
      pool: def,
      migrated: shouldMigrate,
      ...(routingProfile ? { routingProfile } : {}),
    };
  }

  // Customized legacy list -> evaluate surviving listed accounts normally (missing ids drop out, empty fails closed).
  // When the unbound record names an account recorded as removed, never migrate it to Default or a new named pool.
  const poolName = `${harnessDisplayName(params.harness)} Pool`;
  const accountOrder = params.store
    ? harnessPoolList({
        harness: params.harness,
        record,
        store: params.store,
        ...(params.cfg ? { cfg: params.cfg } : {}),
        familyHarnessesOf: deps.familyHarnessesOf ?? pluginFamilyReader(params.cfg),
        belongsElsewhere,
      })
        .filter((account) => !account.needsOk && !belongsElsewhere(account.profileId))
        .map((account) => account.profileId)
    : (record?.accounts ?? []).map((entry) => entry.profileId).filter((id) => !belongsElsewhere(id));

  if (namesRemovedAccount) {
    const unmigratedPool: AccountPool = {
      id: REMOVED_ACCOUNT_HARNESS_POOL_ID,
      name: poolName,
      isDefault: false,
      accountOrder,
      strategy: { kind: "inherit" },
    };
    return {
      poolId: unmigratedPool.id,
      poolName: unmigratedPool.name,
      pool: unmigratedPool,
      migrated: false,
      ...(routingProfile ? { routingProfile } : {}),
    };
  }

  const existingPools = listPools();
  const existingIds = new Set(existingPools.map((pool) => pool.id));
  const poolId = generateUniquePoolId(poolName, existingIds);
  const migratedPool: AccountPool = {
    id: poolId,
    name: poolName,
    isDefault: false,
    accountOrder,
    strategy: { kind: "inherit" },
  };

  if (params.migrate !== false) {
    try {
      if (!readPool(DEFAULT_ACCOUNT_POOL_ID)) {
        seedDefault({
          accountOrderByProvider: params.store?.order,
          allProfileIds: nonMachineProfileIds(params.store),
          resolveProvider: (id) => params.store?.profiles?.[id]?.provider,
          ...(deps.now ? { now: deps.now() } : {}),
        });
      }
      const persisted = writePool(migratedPool, deps.now ? { now: deps.now() } : undefined);
      writeRecord(params.harness, {
        accounts: record?.accounts ?? [],
        ...(record?.out ? { out: record.out } : {}),
        ...(record?.reporting ? { reporting: record.reporting } : {}),
        ...(record?.connectors ? { connectors: record.connectors } : {}),
        ...(record?.routingProfile ? { routingProfile: record.routingProfile } : {}),
        ...(record?.defaultMachineId ? { defaultMachineId: record.defaultMachineId } : {}),
        ...(record?.quotaHoldPercent !== undefined ? { quotaHoldPercent: record.quotaHoldPercent } : {}),
        poolId: persisted.id,
      });
      log.info(
        `evt=harness-pool-migrated-custom harness=${params.harness} poolId=${persisted.id} accounts=${persisted.accountOrder.length}`,
      );
      return {
        poolId: persisted.id,
        poolName: persisted.name,
        pool: persisted,
        migrated: true,
        ...(routingProfile ? { routingProfile } : {}),
      };
    } catch (err) {
      log.warn(`evt=harness-pool-migrate-custom-failed harness=${params.harness} error=${String(err)}`);
    }
  }

  return {
    poolId: migratedPool.id,
    poolName: migratedPool.name,
    pool: migratedPool,
    migrated: false,
    ...(routingProfile ? { routingProfile } : {}),
  };
}

/** Update a harness's Mode 1 (`poolId`, `routingProfile`) or Mode 2 (`quotaHoldPercent`) binding. */
export function writeHarnessBinding(
  harness: string,
  patch: {
    poolId?: string | null;
    routingProfile?: string | null;
    quotaHoldPercent?: number | null;
  },
  deps: Pick<HarnessBoundPoolDeps, "readRecord" | "readRecordStrict" | "writeRecord"> = {},
): HarnessPoolRecord {
  const writeRecord = deps.writeRecord ?? writeHarnessPoolRecord;
  let current: HarnessPoolRecord | undefined;
  if (deps.readRecordStrict || !deps.readRecord) {
    const strict = (deps.readRecordStrict ?? readHarnessPoolRecordStrict)(harness);
    if (strict.status === "unavailable" || strict.status === "malformed") {
      throw new Error(
        `Cannot update ${harness}'s binding: stored record is ${strict.status}${strict.error ? ` (${strict.error})` : ""}. ${harnessSettingsFaultWords(harness, harnessSettingsFaultOf(strict.status)).fix}`,
      );
    }
    current = strict.status === "present" ? strict.record : undefined;
  } else {
    current = deps.readRecord(harness);
  }
  const next: HarnessPoolRecord = {
    accounts: current?.accounts ?? [],
    ...(current?.out ? { out: current.out } : {}),
    ...(current?.reporting ? { reporting: current.reporting } : {}),
    ...(current?.connectors ? { connectors: current.connectors } : {}),
    ...(current?.poolId ? { poolId: current.poolId } : {}),
    ...(current?.routingProfile ? { routingProfile: current.routingProfile } : {}),
    // Preserve any legacy stored defaultMachineId untouched and unread; do not mutate or delete it.
    ...(current?.defaultMachineId ? { defaultMachineId: current.defaultMachineId } : {}),
    ...(current?.quotaHoldPercent !== undefined ? { quotaHoldPercent: current.quotaHoldPercent } : {}),
  };

  if ("poolId" in patch) {
    if (patch.poolId === null || patch.poolId === "") {
      next.poolId = DEFAULT_ACCOUNT_POOL_ID;
    } else if (patch.poolId !== undefined) {
      next.poolId = normalizeAccountPoolId(patch.poolId);
    }
  }
  if ("routingProfile" in patch) {
    if (patch.routingProfile === null || patch.routingProfile === "") {
      delete next.routingProfile;
    } else if (patch.routingProfile !== undefined) {
      next.routingProfile = patch.routingProfile.trim();
    }
  }
  if ("quotaHoldPercent" in patch) {
    if (patch.quotaHoldPercent === null) {
      delete next.quotaHoldPercent;
    } else if (patch.quotaHoldPercent !== undefined) {
      const normalized = normalizeQuotaHoldPercent(patch.quotaHoldPercent);
      if (normalized === undefined) {
        throw new Error(`Invalid quotaHoldPercent for ${harness}: expected integer 0..50 or null.`);
      }
      next.quotaHoldPercent = normalized;
    }
  }

  writeRecord(harness, next);
  return next;
}
