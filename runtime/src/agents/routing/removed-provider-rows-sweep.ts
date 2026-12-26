/**
 * The one-time clean-up, at start, of routing entries whose provider the operator removed. Compile skips such an entry
 * ("Skipped until X is connected"); this deletes the ones that no longer have any effect, once.
 *
 * A provider counts as removed only when every one of these holds, read fresh at start (anything uncertain keeps its
 * entries):
 * - the store heal found every credential store clean, and the canonical store carries `arcFormat`, so no account is
 *   missing because another program rewrote the file;
 * - single-store mode, and the canonical credential store loads with no load error;
 * - no router is connected or stored: a router can list accounts of any provider again;
 * - neither that store nor the store as compile sees it (with the external CLI sync's in-memory accounts) holds an
 *   account of the provider, direct or `:via:`;
 * - the store holds an operator-removal tombstone (`externalCliRemoved`) for an account of the provider. A tombstone
 *   can outlive an account that was added again, so it never counts alone;
 * - providers.db, read successfully, has no row for it, enabled or switched off;
 * - `1p.json`, read and valid (or absent), has no `models.providers` entry for it;
 * - it is not a fixture provider (the dev fake, the test harness) and not a Player One plan provider.
 *
 * Which entries of such a provider go is decided per chain (removed-provider-stale-entries.ts). Only `default`, `rules`
 * and `lists` are touched, and the "not in the catalogue" flags only those entries caused; model switches, kind order,
 * redirects, pools, chats' own picks and agent model settings are not. The plan is logged before any write, then one
 * line per removed entry. The removals and the `routing_settings` marker are one commit, so a later start never runs it
 * again; a start where a check on the stores fails writes no marker, and the next start tries again. Never throws.
 */

import { isFixtureProvider } from "../../canon/fixture-providers.js";
import { isPlayerOnePlanProvider } from "../../canon/player-one-plans.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAuthSingleStoreEnabled, resolveCanonicalAuthStorePath } from "../auth-profiles/paths.js";
import type { StoreHealPathOutcome } from "../auth-profiles/store-heal.js";
import { coerceArcFormat } from "../auth-profiles/store-sidecar.js";
import { getAuthStoreLoadError, loadAuthProfileStore, readAuthStoreFileStrict } from "../auth-profiles/store.js";
import { providersWithStoredAccounts } from "../auth-profiles/stored-providers.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { isRouterParentProvider } from "../providers/router-parent.js";
import { providersStoreAvailable, readProviders } from "../providers/store.js";
import { chainEntryModelKey } from "./removed-account-entries.js";
import { profileProvider, staleEntryPositions } from "./removed-provider-stale-entries.js";
import {
  clearCatalogueMissFlags,
  readRoutingTable,
  sweepStoredChainEntriesOnce,
  type StoredChainEntryRemoval,
} from "./store.js";

const log = createSubsystemLogger("model-router");

/** The `routing_settings` key that marks the sweep done. */
export const REMOVED_PROVIDER_ROWS_SWEEP_MARKER = "removedProviderRowsSweepV1";
/** Log events: the plan (before any write), each removed entry, the outcome, and a skipped or failed boot. */
export const REMOVED_PROVIDER_ROWS_SWEEP_EVENT = "routing-stale-provider-rows";

export type RemovedProviderRowsSweepOutcome =
  | { status: "skipped"; reason: string }
  | { status: "already_done" }
  | { status: "done"; providers: string[]; removals: StoredChainEntryRemoval[]; flagsCleared: string[] };

export type ProviderFacts = {
  /** Providers with an operator-removal tombstone. */
  tombstoned: ReadonlySet<string>;
  /** Providers with any account in the store. */
  live: ReadonlySet<string>;
  /** Providers with a providers.db row, enabled or not. */
  storeRows: ReadonlySet<string>;
  /** Providers with a `1p.json` `models.providers` entry. */
  configured: ReadonlySet<string>;
};

export type RemovedProviderRowsSweepDeps = {
  /** The facts, or a reason to skip this boot. */
  readFacts: () => Promise<ProviderFacts | { skip: string }>;
  sweep: typeof sweepStoredChainEntriesOnce;
  readTable: () => ModelRoutingConfig;
  clearFlags: typeof clearCatalogueMissFlags;
};

function providerKey(id: string): string {
  return normalizeProviderIdForAuth(id);
}

function keysOf(ids: Iterable<string>): Set<string> {
  const keys = new Set<string>();
  for (const id of ids) {
    const key = typeof id === "string" ? providerKey(id) : "";
    if (key) {
      keys.add(key);
    }
  }
  return keys;
}

function recordKeys(value: unknown): string[] {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

/** The providers of every credential, of any kind: by its stored provider and by its id's provider both. */
function providersOfAccounts(store: AuthProfileStore): Set<string> {
  return keysOf(
    Object.entries(store.profiles ?? {}).flatMap(([profileId, credential]) => [
      typeof credential?.provider === "string" ? credential.provider : "",
      profileProvider(profileId),
    ]),
  );
}

async function readProductionFacts(): Promise<ProviderFacts | { skip: string }> {
  if (!isAuthSingleStoreEnabled()) {
    return { skip: "per_agent_stores" };
  }
  const raw = readAuthStoreFileStrict(resolveCanonicalAuthStorePath());
  if (raw.kind !== "ok") {
    return { skip: `auth_store_${raw.kind}` };
  }
  const rawRecord = raw.raw && typeof raw.raw === "object" ? (raw.raw as Record<string, unknown>) : undefined;
  if (coerceArcFormat(rawRecord?.arcFormat) === undefined) {
    return { skip: "auth_store_without_arc_format" };
  }
  if (getAuthStoreLoadError()) {
    return { skip: "auth_store_load_error" };
  }
  const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  if (getAuthStoreLoadError()) {
    return { skip: "auth_store_load_error" };
  }
  // The store as compile sees it: a default-mode load runs the external CLI sync in memory, which can bring an account
  // back (a different login in the host's Codex CLI), and compile's own connectivity read counts it. Neither writes.
  const synced = loadAuthProfileStore();
  if (getAuthStoreLoadError()) {
    return { skip: "auth_store_load_error" };
  }
  const live = new Set([
    ...providersOfAccounts(store),
    ...providersOfAccounts(synced),
    ...keysOf(providersWithStoredAccounts()),
  ]);
  // A tombstone in either the canonical store or the file itself (the sync may have lifted it in memory only).
  const tombstoned = keysOf(
    [...recordKeys(store.externalCliRemoved), ...recordKeys(rawRecord?.externalCliRemoved)].map(profileProvider),
  );
  if (!providersStoreAvailable()) {
    return { skip: "providers_store_unavailable" };
  }
  const rows = readProviders();
  const storeRows = keysOf(rows.map((row) => row.id));
  const snapshot = await readConfigFileSnapshot();
  if (snapshot.exists && !snapshot.valid) {
    return { skip: "config_invalid" };
  }
  const parsed = snapshot.parsed as { models?: { providers?: unknown } } | undefined;
  const configured = keysOf([
    ...recordKeys(parsed?.models?.providers),
    ...recordKeys(snapshot.resolved?.models?.providers),
  ]);
  // A row's own type and panel too: the check looks a row up by its exact id, and these ids are in lower case.
  const isRouterRow = (row: (typeof rows)[number]) =>
    isRouterParentProvider(row.type) || Boolean(row.meta?.routerPanel);
  if (rows.some(isRouterRow) || [...live, ...storeRows, ...configured].some(isRouterParentProvider)) {
    return { skip: "router_connected" };
  }
  return { tombstoned, live, storeRows, configured };
}

const PRODUCTION_DEPS: RemovedProviderRowsSweepDeps = {
  readFacts: readProductionFacts,
  sweep: sweepStoredChainEntriesOnce,
  readTable: readRoutingTable,
  clearFlags: clearCatalogueMissFlags,
};

/** The providers the operator removed and nothing can reach now (rules in the header). */
export function staleProviders(facts: ProviderFacts): Set<string> {
  const stale = new Set<string>();
  for (const provider of facts.tombstoned) {
    if (
      facts.live.has(provider) ||
      facts.storeRows.has(provider) ||
      facts.configured.has(provider) ||
      isFixtureProvider(provider) ||
      isPlayerOnePlanProvider(provider)
    ) {
      continue;
    }
    stale.add(provider);
  }
  return stale;
}

/**
 * Run the sweep once. `storeHeal` is what the boot store heal returned this boot (undefined when it did not run):
 * anything but clean or absent skips the sweep, with no marker. Never throws.
 */
export async function sweepRemovedProviderRowsAtBoot(params: {
  storeHeal: readonly StoreHealPathOutcome[] | undefined;
  deps?: RemovedProviderRowsSweepDeps;
}): Promise<RemovedProviderRowsSweepOutcome> {
  const deps = params.deps ?? PRODUCTION_DEPS;
  const skip = (reason: string): RemovedProviderRowsSweepOutcome => {
    log.info(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-skipped reason=${reason}`);
    return { status: "skipped", reason };
  };
  try {
    // No outcome at all means the heal saw no store, or threw on each one it tried: nothing says the store is clean.
    if (!params.storeHeal || params.storeHeal.length === 0) {
      return skip("store_heal_not_run");
    }
    const unclean = params.storeHeal.find((outcome) => outcome.status !== "clean" && outcome.status !== "absent");
    if (unclean) {
      return skip(`store_heal_${unclean.status}`);
    }
    const facts = await deps.readFacts();
    if ("skip" in facts) {
      return skip(facts.skip);
    }
    const stale = staleProviders(facts);
    const providers = [...stale].toSorted();
    const result = await deps.sweep({
      markerKey: REMOVED_PROVIDER_ROWS_SWEEP_MARKER,
      positions: (chain, chainFacts) => staleEntryPositions(chain, stale, chainFacts),
      onPlan: (removals) => {
        log.info(
          `evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-plan providers=${providers.join(",") || "none"} rows=${removals.length}`,
        );
      },
      marker: (removals) => ({ at: Date.now(), rowsRemoved: removals.length, providers }),
    });
    if (!result) {
      return skip("routing_store_unavailable");
    }
    if (result.status === "already_done") {
      return { status: "already_done" };
    }
    for (const removal of result.removals) {
      log.info(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-removed where=${removal.where} entry=${removal.entry}`);
    }
    let flagsCleared: string[] = [];
    if (result.removals.length > 0) {
      try {
        const stillNamed = new Set<string>();
        const table = deps.readTable();
        for (const models of [
          ...Object.values(table.lists ?? {}).map((list) => list.models ?? []),
          ...(table.rules ?? []).map((rule) => (rule.use && "models" in rule.use ? rule.use.models : [])),
          table.default && "models" in table.default ? table.default.models : [],
        ]) {
          for (const entry of models ?? []) {
            const key = typeof entry === "string" ? chainEntryModelKey(entry) : undefined;
            if (key) {
              stillNamed.add(key);
            }
          }
        }
        const dead = new Set<string>();
        for (const removal of result.removals) {
          const key = chainEntryModelKey(removal.entry);
          if (key && !stillNamed.has(key)) {
            dead.add(key);
          }
        }
        flagsCleared = deps.clearFlags([...dead]);
      } catch (err) {
        log.warn(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-flags-failed error=${formatErrorMessage(err)}`);
      }
    }
    log.info(
      `evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-done providers=${providers.join(",") || "none"} rows=${result.removals.length} flagsCleared=${flagsCleared.length}`,
    );
    return { status: "done", providers, removals: result.removals, flagsCleared };
  } catch (err) {
    log.warn(`evt=${REMOVED_PROVIDER_ROWS_SWEEP_EVENT}-failed error=${formatErrorMessage(err)}`);
    return { status: "skipped", reason: "failed" };
  }
}
