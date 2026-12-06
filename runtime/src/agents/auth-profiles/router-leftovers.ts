/**
 * Retire what the router accounts' move to virtual accounts left behind (D-1203,
 * Option A: router accounts live in their real service sections, with no
 * `cliproxy` group).
 *
 * The move (`migrate-virtual-accounts.ts`) re-homes each `cliproxy:aN`
 * credential as `<service>:via:cliproxy:aN` and records old -> new in routing.db
 * `migrated_profiles`, but it leaves three things standing that nothing removes:
 *
 * 1. The old ids' registrations in the config (`auth.profiles["cliproxy:aN"]`),
 *    with no credential behind them any more.
 * 2. `cliproxy` in the legacy routing `providerOrder`, which the model pickers
 *    still read for their group order.
 * 3. `plugins.entries.cliproxy.config.baseUrl`/`api` on an install whose
 *    `plugins.allow` leaves `cliproxy` out. The provider loader already drops
 *    those keys there (`providers.runtime.ts`: providers.db owns the address),
 *    so they are dead, and config validation warns about them on every CLI call.
 *
 * What it keeps: `cliproxy:default` and every profile that has a credential or
 * that any virtual account's `via.connectionProfileId` names; a registration only
 * goes when routing.db says it was migrated away. `cliproxy` leaves the order
 * only once the move has finished (its marker stands, no unmigrated router
 * account remains) on an install that had router accounts to move. An install
 * whose order or plugin entry is the operator's own choice for a router that was
 * never migrated is left exactly as it is.
 *
 * Reads only the config, the auth store and routing.db (no session or folder
 * walks). Idempotent and fail-open: zero writes when clean, a failure is logged
 * and boot goes on. One log line names what it removed, ids only.
 */
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import type { PlayerOneConfig } from "../../config/types.player-one.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { readMigratedProfiles, readVirtualAccountMigrationMarker } from "../routing/migration-redirects.js";
import { isRoutingStoreReadable, readRoutingTable, retargetRoutingReferences } from "../routing/store.js";
import { removeProfileReferencesFromConfig } from "./config-profile-references.js";
import { shouldSkipGlobalStoresInVitest } from "./migrate-saved-choices.js";
import { hasLegacyRouterDerivedProfiles } from "./migrate-virtual-accounts.js";
import { getAuthStoreLoadError, loadAuthProfileStore } from "./store.js";
import { isAuthSingleStoreEnabled } from "./paths.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

const ROUTER_PROVIDER = "cliproxy";
const ROUTER_CONNECTION_PROFILE = "cliproxy:default";
/** The plugin config keys the provider loader drops for a plugin outside `plugins.allow` (providers.runtime.ts). */
const DEAD_PLUGIN_ADDRESS_KEYS = ["baseUrl", "api"] as const;

/** The config as a mutator sees it: untrusted shapes, so every level is checked. */
type PlainConfig = PlayerOneConfig;

const defaultLog = createSubsystemLogger("router-leftovers");

export type RouterLeftovers = {
  /** Registrations of migrated-away router accounts (`auth.profiles` ids). */
  stubIds: string[];
  /** Dead `plugins.entries.cliproxy.config` keys. */
  pluginKeys: string[];
};

export type RouterLeftoversFacts = {
  store: AuthProfileStore;
  /** routing.db `migrated_profiles`: old id -> new id. */
  migratedProfiles: ReadonlyMap<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Profile ids a virtual account names as its connection. */
function viaConnectionIds(store: AuthProfileStore): Set<string> {
  const ids = new Set<string>();
  for (const credential of Object.values(store.profiles ?? {})) {
    if (isVirtualAccountCredential(credential)) {
      ids.add(credential.via.connectionProfileId);
    }
  }
  return ids;
}

/** What in this config is a router leftover, given the auth store and routing.db's migration record. */
export function findConfigRouterLeftovers(config: PlainConfig, facts: RouterLeftoversFacts): RouterLeftovers {
  const stubIds: string[] = [];
  const registrations: Record<string, unknown> = isRecord(config.auth?.profiles) ? config.auth.profiles : {};
  const viaIds = viaConnectionIds(facts.store);
  for (const [id, registration] of Object.entries(registrations)) {
    const provider = isRecord(registration) && typeof registration.provider === "string" ? registration.provider : "";
    if (
      normalizeProviderIdForAuth(provider) === ROUTER_PROVIDER &&
      id !== ROUTER_CONNECTION_PROFILE &&
      facts.migratedProfiles.has(id) &&
      !Object.hasOwn(facts.store.profiles ?? {}, id) &&
      !viaIds.has(id)
    ) {
      stubIds.push(id);
    }
  }

  const pluginKeys: string[] = [];
  const allow: unknown = config.plugins?.allow;
  const pluginConfig: unknown = config.plugins?.entries?.[ROUTER_PROVIDER]?.config;
  const outsideAllow =
    Array.isArray(allow) &&
    allow.some((id: unknown) => typeof id === "string" && id.trim()) &&
    !allow.some((id: unknown) => typeof id === "string" && id.trim() === ROUTER_PROVIDER);
  if (outsideAllow && isRecord(pluginConfig)) {
    for (const key of DEAD_PLUGIN_ADDRESS_KEYS) {
      if (Object.hasOwn(pluginConfig, key)) {
        pluginKeys.push(key);
      }
    }
  }
  return { stubIds: stubIds.toSorted(), pluginKeys };
}

/** Remove the leftovers from `config` in place; true when anything changed. */
export function removeConfigRouterLeftovers(config: PlainConfig, leftovers: RouterLeftovers): boolean {
  let changed = false;
  for (const id of leftovers.stubIds) {
    changed = removeProfileReferencesFromConfig(config, id) || changed;
  }
  const entries = config.plugins?.entries;
  const entry = entries?.[ROUTER_PROVIDER];
  const pluginConfig: unknown = entry?.config;
  if (leftovers.pluginKeys.length > 0 && entries && isRecord(entry) && isRecord(pluginConfig)) {
    for (const key of leftovers.pluginKeys) {
      if (Object.hasOwn(pluginConfig, key)) {
        delete pluginConfig[key];
        changed = true;
      }
    }
    if (Object.keys(pluginConfig).length === 0) {
      delete entry.config;
    }
    if (Object.keys(entry).length === 0) {
      delete entries[ROUTER_PROVIDER];
    }
  }
  return changed;
}

/**
 * Whether `cliproxy` should leave the legacy provider order: the move has
 * finished (marker, no unmigrated router account) on an install that had router
 * accounts to move (at least one `cliproxy:*` id in `migrated_profiles`).
 */
export function routerGroupRetired(params: {
  store: AuthProfileStore;
  migratedProfiles: ReadonlyMap<string, string>;
  migrationDone: boolean;
}): boolean {
  if (!params.migrationDone || hasLegacyRouterDerivedProfiles(params.store)) {
    return false;
  }
  for (const oldId of params.migratedProfiles.keys()) {
    if (oldId.startsWith(`${ROUTER_PROVIDER}:`)) {
      return true;
    }
  }
  return false;
}

export type RetireRouterLeftoversDeps = {
  /** Whether the canonical store is the only one (default). With per-agent stores, stubs are kept. */
  singleStore?: () => boolean;
  log?: { info: (message: string) => void; warn: (message: string) => void };
  loadStore?: () => AuthProfileStore;
  storeLoadError?: () => unknown;
  routingReadable?: () => boolean;
  readMigratedProfiles?: () => ReadonlyMap<string, string>;
  migrationDone?: () => boolean;
  readProviderOrder?: () => readonly string[];
  retargetRouting?: typeof retargetRoutingReferences;
  mutateConfig?: typeof mutateConfigFile;
  /** Called after a change, to drop what the router compiled from the old state. */
  onChanged?: () => void;
};

export type RetiredRouterLeftovers = RouterLeftovers & { providerOrder: boolean };

const NOTHING: RetiredRouterLeftovers = { stubIds: [], pluginKeys: [], providerOrder: false };

/** Retire the router leftovers on this install. Never throws. */
export async function retireRouterLeftovers(deps: RetireRouterLeftoversDeps = {}): Promise<RetiredRouterLeftovers> {
  const log = deps.log ?? defaultLog;
  if (!deps.mutateConfig && shouldSkipGlobalStoresInVitest()) {
    return NOTHING;
  }
  try {
    const routingReadable = (deps.routingReadable ?? isRoutingStoreReadable)();
    // Fail closed: an unreadable auth store looks empty, which would make every credential look gone.
    if ((deps.storeLoadError ?? (() => getAuthStoreLoadError()))()) {
      return NOTHING;
    }
    const store = (deps.loadStore ?? (() => loadAuthProfileStore({ mode: "canonical-no-external-sync" })))();
    const migratedProfiles = routingReadable
      ? (deps.readMigratedProfiles ?? readMigratedProfiles)()
      : new Map<string, string>();
    const facts: RouterLeftoversFacts = { store, migratedProfiles };
    // With per-agent stores (PLAYER_ONE_AUTH_SINGLE_STORE opted out) another agent's store could still hold a
    // credential for a stub this read cannot see: keep every registration then (no walk of agent folders at boot).
    const keepStubs = !(deps.singleStore ?? isAuthSingleStoreEnabled)();

    let removed: RouterLeftovers = { stubIds: [], pluginKeys: [] };
    const nothingToWrite = (config: PlainConfig) => {
      const found = findConfigRouterLeftovers(config, facts);
      return (keepStubs || found.stubIds.length === 0) && found.pluginKeys.length === 0;
    };
    // The config and the routing order are separate stores: a refused config write leaves the order step to run.
    try {
      await (deps.mutateConfig ?? mutateConfigFile)(
        (config) => {
          const found = findConfigRouterLeftovers(config, facts);
          removed = keepStubs ? { ...found, stubIds: [] } : found;
          return removeConfigRouterLeftovers(config, removed) ? true : SKIP_WRITE;
        },
        { label: "router-leftovers-retire", nothingToWrite },
      );
    } catch (err) {
      removed = { stubIds: [], pluginKeys: [] };
      log.warn(`evt=router_leftovers_retire_failed step=config err=${textFromUnknown(err)}`);
    }

    let providerOrder = false;
    const migrationDone =
      routingReadable && (deps.migrationDone ?? (() => Boolean(readVirtualAccountMigrationMarker())))();
    if (
      routingReadable &&
      (deps.readProviderOrder ?? (() => readRoutingTable().providerOrder ?? []))().includes(ROUTER_PROVIDER) &&
      routerGroupRetired({ store, migratedProfiles, migrationDone })
    ) {
      const scan = await (deps.retargetRouting ?? retargetRoutingReferences)(
        {
          chain: () => undefined,
          providerOrder: (order) =>
            order.includes(ROUTER_PROVIDER) ? order.filter((id) => id !== ROUTER_PROVIDER) : undefined,
          harnessPool: () => undefined,
          rowKey: () => undefined,
          kindSeed: () => undefined,
        },
        // Only the provider order may change in this pass.
        { apply: true, expect: (changes) => changes.every((change) => change.kind === "provider-order") },
      );
      providerOrder = Boolean(scan && !scan.rolledBack && scan.changes.length > 0);
    }

    const result: RetiredRouterLeftovers = { ...removed, providerOrder };
    if (result.stubIds.length > 0 || result.pluginKeys.length > 0 || result.providerOrder) {
      deps.onChanged?.();
      log.info(
        `evt=router_leftovers_retired profiles=${result.stubIds.join(",") || "-"} ` +
          `providerOrder=${result.providerOrder ? `-${ROUTER_PROVIDER}` : "-"} ` +
          `pluginConfig=${result.pluginKeys.map((key) => `${ROUTER_PROVIDER}.${key}`).join(",") || "-"} ` +
          `(left behind by the move to virtual accounts)`,
      );
    }
    return result;
  } catch (err) {
    log.warn(`evt=router_leftovers_retire_failed err=${textFromUnknown(err)}`);
    return NOTHING;
  }
}
