/**
 * Where a connected router's calls go is the operator's to change, never an agent's: chats set to the router by hand
 * run at its new address, on accounts the operator has not seen. `providers.connect` and `providers.set` refuse anyone
 * else's change of address (`routerMoveNeedsOperator`). A router whose row holds no address takes it from the config,
 * so an agent's config write that changes that one is refused too (`changedRouterAddressPaths`), by the config RPCs and
 * `site_admin`. A first connect, a new key and another spelling of the same address stay open to an agent.
 */

import { isSameCliProxyRouterAddress } from "../../gateway/router-panel/config.js";
import { ownField } from "../../signed-requests/mcp-auth.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { normalizeProviderId } from "../provider-id.js";
import { isRouterParentProvider } from "../providers/router-parent.js";
import { getProvider } from "../providers/store.js";
import { profileIdsOfProvider } from "./routability.js";
import { routerPluginOutsideAllow } from "./router-plugin-allow.js";
import { ensureAuthProfileStore, getAuthStoreLoadError } from "./store.js";

export const ROUTER_MOVE_NEEDS_OPERATOR =
  "a connected router's address is the operator's to change (Admin → Accounts & Pools, the router's address); an agent cannot change it. Nothing was changed";

const PLUGIN_ADDRESS_PATH = "plugins.entries.cliproxy.config.baseUrl";

/** Whether the provider has a stored account. Accounts that can't be read count as there. */
export function routerMoveNeedsOperator(provider: string): boolean {
  const agentDir = resolvePlayerOneCodingAgentDir();
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  return getAuthStoreLoadError(agentDir) !== undefined || profileIdsOfProvider(store, provider).length > 0;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The router plugin's own address in the config: what a router with no other address calls. None while it is ignored. */
export function pluginRouterAddress(config: unknown): string | undefined {
  const plugins = ownField(config, "plugins");
  if (routerPluginOutsideAllow(ownField(plugins, "allow"))) {
    return undefined;
  }
  const entry = ownField(ownField(plugins, "entries"), "cliproxy");
  return textOf(ownField(ownField(entry, "config"), "baseUrl"));
}

function providerAddresses(config: unknown): Map<string, string | undefined> {
  const providers = ownField(ownField(config, "models"), "providers");
  const entries = providers && typeof providers === "object" ? Object.entries(providers) : [];
  return new Map(entries.map(([id, block]) => [id, textOf(ownField(block, "baseUrl"))]));
}

const moved = (before: string | undefined, after: string | undefined): boolean =>
  before !== after && !isSameCliProxyRouterAddress(before, after);

/** The config paths whose change would send a connected router with no address of its own elsewhere. */
export function changedRouterAddressPaths(before: unknown, after: unknown): string[] {
  const [was, is] = [providerAddresses(before), providerAddresses(after)];
  const changed = [...new Set([...was.keys(), ...is.keys()])]
    .filter((id) => moved(was.get(id), is.get(id)))
    .map((id) => ({ provider: normalizeProviderId(id), path: `models.providers.${id}.baseUrl` }));
  if (moved(pluginRouterAddress(before), pluginRouterAddress(after))) {
    changed.push({ provider: "cliproxy", path: PLUGIN_ADDRESS_PATH });
  }
  return changed
    .filter(
      ({ provider }) =>
        isRouterParentProvider(provider) &&
        !getProvider(provider)?.baseUrl?.trim() &&
        routerMoveNeedsOperator(provider),
    )
    .map(({ path }) => path);
}
