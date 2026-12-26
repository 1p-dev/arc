/**
 * A router connection moved to another address asks the operator again: their yes was for the router at the address it
 * had. The connection and every account synced from it wait (`holdAccountsForOperator`) until the last step is answered
 * for each. The same address in another spelling is no move (`isSameCliProxyRouterAddress`), nor is a new key.
 *
 * The address lives on the provider row, which `providers.connect` and `providers.set` write: both ask here before
 * they write it, and refuse the change from anyone but the operator (router-address-guard.ts). A connection whose row holds no address takes it from the config, so that one is compared with the
 * address it had last: before the config RPCs write it, at start, and when the file changes.
 */

import { createHash } from "node:crypto";
import { ROUTER_CONFIG_ADDRESS_PRINT_KEY } from "../../canon/account-name.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  isCliProxyProviderRecord,
  isSameCliProxyRouterAddress,
  normalizeRouterUpstreamRootUrl,
} from "../../gateway/router-panel/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { resolveConnectionBaseUrl } from "../providers/router-credential-binding.js";
import { isRouterParentProvider } from "../providers/router-parent.js";
import { getProvider, type ProviderRecord } from "../providers/store.js";
import { resetKeptOutProviderCache } from "../routing/kept-out-providers.js";
import { retargetRoutingReferences } from "../routing/store.js";
import { holdAccountsForOperator } from "./account-place.js";
import { isVirtualOrRouterDerivedProfile, virtualAccountProfilesOf } from "./adapter-sync.js";
import { profileIdsOfProvider } from "./routability.js";
import { pluginRouterAddress } from "./router-address-guard.js";
import { getAuthStoreLoadError, loadAuthProfileStoreForAgent, updateAuthProfileStoreWithLock } from "./store.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

const log = createSubsystemLogger("auth-profiles/router-moved");

type ConnectionWrite = { id: string; type: string; baseUrl?: string };

const isRouter = (row: ConnectionWrite): boolean => isCliProxyProviderRecord(row as ProviderRecord);

/** Whether writing `next` over `existing` sends a router connection's calls to another address, or makes it no router. */
export function routerConnectionMoves(params: {
  existing: ProviderRecord | undefined;
  next: ConnectionWrite;
  cfg?: PlayerOneConfig;
}): boolean {
  const { existing, next } = params;
  const wasRouter = existing !== undefined && isRouter(existing);
  if (!isRouter(next)) {
    return wasRouter;
  }
  const after = next.baseUrl?.trim();
  if (!after) {
    // Without an address of its own the row takes the config's: a change only when it had one.
    return Boolean(existing?.baseUrl?.trim());
  }
  const before = existing?.baseUrl?.trim() || resolveConnectionBaseUrl(next.id, params.cfg);
  return before !== after && !isSameCliProxyRouterAddress(before, after);
}

/** The provider's own connections and every account synced from them. */
function accountsOfRouter(store: AuthProfileStore, provider: string): string[] {
  return profileIdsOfProvider(store, provider)
    .filter((profileId) => !isVirtualOrRouterDerivedProfile(store.profiles, profileId))
    .flatMap((profileId) => [profileId, ...virtualAccountProfilesOf(store, profileId)]);
}

/** A harness list's own yes was for the router at its old address too: the account stays listed, without it. */
function harnessPoolWithoutYes(value: unknown, profileIds: ReadonlySet<string>): unknown {
  const accounts = (value as { accounts?: unknown } | null)?.accounts;
  if (!Array.isArray(accounts)) {
    return undefined;
  }
  let changed = false;
  const next = accounts.map((entry: unknown) => {
    const row = entry as { profileId?: unknown; yes?: unknown } | null;
    if (typeof row?.profileId !== "string" || !profileIds.has(row.profileId) || row.yes === undefined) {
      return entry;
    }
    changed = true;
    const { yes: _dropped, ...rest } = row;
    return rest;
  });
  return changed ? { ...(value as Record<string, unknown>), accounts: next } : undefined;
}

/** Withdraw every harness list's own yes to these accounts. Throws `refusal` when the lists can't be read. */
export async function dropHarnessYes(
  profileIds: readonly string[],
  refusal = "The harness lists could not be read, so the router was not moved. Try again.",
): Promise<void> {
  if (profileIds.length === 0) {
    return;
  }
  const held = new Set(profileIds);
  const scan = await retargetRoutingReferences(
    {
      chain: () => undefined,
      providerOrder: () => undefined,
      harnessPool: (value) => harnessPoolWithoutYes(value, held),
      rowKey: () => undefined,
      kindSeed: () => undefined,
    },
    { apply: true },
  );
  if (!scan) {
    throw new Error(refusal);
  }
}

/**
 * Hold every account of a router that is about to move. Called before the new address is written, and throws when the
 * accounts or the harness lists can't be saved, so the address never changes under a yes given to the old one. Returns the accounts held.
 */
export async function holdMovedRouter(params: {
  provider: string;
  agentDir?: string;
  now?: number;
}): Promise<string[]> {
  let held: string[] = [];
  const saved = await updateAuthProfileStoreWithLock({
    agentDir: params.agentDir,
    updater: (store) => {
      held = accountsOfRouter(store, params.provider);
      holdAccountsForOperator(store, held, params.now);
      return held.length > 0;
    },
  });
  if (!saved) {
    throw new Error(`${params.provider} was not moved: its accounts could not be saved. Try again.`);
  }
  await dropHarnessYes(held);
  resetKeptOutProviderCache();
  if (held.length > 0) {
    log.info(`evt=router_moved_asks_again provider=${params.provider} accounts=${held.length}`);
  }
  return held;
}

/** The print of a config that gives the router no address: what it calls then is not the address it had. */
const NO_ADDRESS_PRINT = "none";

/**
 * One print for every spelling of an address. One with no router root (a query, a fragment, a user name, not a URL) is
 * the same only as itself, letter for letter, as `isSameCliProxyRouterAddress` and the address guard have it.
 */
function addressPrint(baseUrl: string | undefined): string {
  const address = normalizeRouterUpstreamRootUrl(baseUrl) ?? baseUrl?.trim();
  return address ? createHash("sha256").update(address, "utf8").digest("hex").slice(0, 32) : NO_ADDRESS_PRINT;
}

type NotedAddress = { profileId: string; print: string; moved: boolean };

/** The router connections addressed by the config that `next` moves, or whose address in it is not noted yet. */
function addressesToNote(store: AuthProfileStore, next: PlayerOneConfig, before?: PlayerOneConfig): NotedAddress[] {
  return Object.entries(store.profiles).flatMap(([profileId, credential]) => {
    if (
      credential.type !== "api_key" ||
      isVirtualOrRouterDerivedProfile(store.profiles, profileId) ||
      !isRouterParentProvider(credential.provider) ||
      getProvider(credential.provider)?.baseUrl?.trim()
    ) {
      return [];
    }
    const printIn = (cfg: PlayerOneConfig) =>
      addressPrint(resolveConnectionBaseUrl(credential.provider, cfg) ?? pluginRouterAddress(cfg));
    const noted = credential.metadata?.[ROUTER_CONFIG_ADDRESS_PRINT_KEY];
    const print = printIn(next);
    const differs = (last: unknown) => last !== undefined && last !== print;
    // The address in use counts beside the noted one: a write that failed after its hold has noted an address not in use.
    const moved = differs(noted) || differs(before ? printIn(before) : undefined);
    return moved || print !== noted ? [{ profileId, print, moved }] : [];
  });
}

/**
 * The same for router connections that take their address from the config: held when `next` gives another address, or none, than
 * the one noted last, or than `before`, the config in use, gives. Otherwise the address is only noted. It is noted last,
 * once the accounts and the harness lists are saved, so a look that failed part-way holds again. Throws when anything
 * can't be saved. Returns the accounts held.
 */
export async function holdRoutersForConfig(params: {
  next: PlayerOneConfig;
  before?: PlayerOneConfig;
  agentDir?: string;
  now?: number;
}): Promise<string[]> {
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
  const toNote = (store: AuthProfileStore) => addressesToNote(store, params.next, params.before);
  const save = async (updater: (store: AuthProfileStore) => boolean) => {
    if (!(await updateAuthProfileStoreWithLock({ agentDir, updater }))) {
      throw new Error("The router's accounts could not be saved. Try again.");
    }
  };
  const stored = loadAuthProfileStoreForAgent(agentDir, { mode: "canonical-no-external-sync" });
  if (getAuthStoreLoadError(agentDir)) {
    throw new Error("The router's accounts could not be read. Try again.");
  }
  if (toNote(stored).length === 0) {
    return [];
  }
  let held: string[] = [];
  await save((store) => {
    held = toNote(store)
      .filter((entry) => entry.moved)
      .flatMap(({ profileId }) => [profileId, ...virtualAccountProfilesOf(store, profileId)]);
    holdAccountsForOperator(store, held, params.now);
    return held.length > 0;
  });
  resetKeptOutProviderCache();
  await dropHarnessYes(held);
  await save((store) => {
    const entries = toNote(store);
    for (const { profileId, print } of entries) {
      const credential = store.profiles[profileId];
      store.profiles[profileId] = {
        ...credential,
        metadata: { ...credential?.metadata, [ROUTER_CONFIG_ADDRESS_PRINT_KEY]: print },
      } as AuthProfileCredential;
    }
    return entries.length > 0;
  });
  if (held.length > 0) {
    log.info(`evt=router_moved_asks_again source=config accounts=${held.length}`);
  }
  return held;
}

const RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000, 120_000, 600_000];
let latestLook = 0;

/**
 * `holdRoutersForConfig` for a config that is live already: at start, and after a reload. Never throws. A look that
 * failed is made again a few times, and by the next change or start; a newer config takes its place.
 */
export async function holdRoutersMovedByConfig(
  cfg: PlayerOneConfig,
  opts: { agentDir?: string; now?: number; retryDelaysMs?: readonly number[] } = {},
): Promise<string[]> {
  latestLook += 1;
  const look = latestLook;
  try {
    return await holdRoutersForConfig({ next: cfg, agentDir: opts.agentDir, now: opts.now });
  } catch (err) {
    const [delay, ...later] = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    log.warn(
      `evt=router_config_address_check_failed retryInMs=${delay ?? "none"} error=${err instanceof Error ? err.name : "Error"}`,
    );
    if (delay !== undefined && look === latestLook) {
      setTimeout(() => {
        if (look === latestLook) {
          void holdRoutersMovedByConfig(cfg, { ...opts, retryDelaysMs: later });
        }
      }, delay).unref();
    }
    return [];
  }
}
