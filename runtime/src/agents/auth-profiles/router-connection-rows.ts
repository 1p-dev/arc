/**
 * Which of a router connection's own model rows its synced accounts already serve (D-1203, Option A).
 *
 * Once a router's accounts are synced, each one lives in its real service
 * (Claude, ChatGPT, Antigravity...) and serves its models from there. The
 * connection keeps only its connection-level controls (Admin → Routers), so
 * lists of models (the pickers, the Routing page) leave out a connection row
 * that a synced account in a real service serves: shown, the rows read as one
 * "CLIProxyAPI" account holding every model. A row no such account serves (an
 * unprefixed account's model, an account whose backend maps to no service and
 * stays under the router's own provider) is kept, so every model stays reachable.
 */
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { bundledProviderDeclaresRouterDiscovery } from "../providers/router-discovery-bundled.js";
import { routerPoolReachesAccountOffInArc } from "./account-use-refusal.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/** Router connection provider -> the model ids (lower case) its synced accounts in real services serve. */
export function routerRowsServedByAccounts(store: AuthProfileStore): Map<string, Set<string>> {
  const served = new Map<string, Set<string>>();
  const profiles = store.profiles ?? {};
  for (const credential of Object.values(profiles)) {
    if (!isVirtualAccountCredential(credential)) {
      continue;
    }
    const connection = profiles[credential.via.connectionProfileId];
    if (!connection || typeof connection.provider !== "string" || !connection.provider.trim()) {
      continue;
    }
    const connectionProvider = normalizeProviderIdForAuth(connection.provider);
    // An account that stays under the router's own provider serves those rows itself: keep them.
    if (normalizeProviderIdForAuth(credential.provider) === connectionProvider) {
      continue;
    }
    const ids = served.get(connectionProvider) ?? new Set<string>();
    for (const id of credential.servedModels ?? []) {
      if (typeof id === "string" && id.trim()) {
        ids.add(id.trim().toLowerCase());
      }
    }
    for (const wire of Object.values(credential.wireModelIds ?? {})) {
      if (typeof wire === "string" && wire.trim()) {
        ids.add(wire.trim().toLowerCase());
      }
    }
    served.set(connectionProvider, ids);
  }
  return served;
}

/**
 * Router connection providers whose own rows are all left out of lists: an account behind the connection is off in
 * Arc, so its plain pool is too (Use in Arc 03 row 7). A row a synced account serves is listed from that account's
 * service; a row none serves could only go to the plain pool, which would reach the account that is off.
 */
export function routerConnectionsOffInArc(store: AuthProfileStore): Set<string> {
  const off = new Set<string>();
  const profiles = store.profiles ?? {};
  const connections = new Set<string>();
  for (const credential of Object.values(profiles)) {
    if (isVirtualAccountCredential(credential)) {
      connections.add(credential.via.connectionProfileId);
    }
  }
  for (const connectionProfileId of connections) {
    const connection = profiles[connectionProfileId];
    if (typeof connection?.provider === "string" && routerPoolReachesAccountOffInArc(store, connectionProfileId)) {
      off.add(normalizeProviderIdForAuth(connection.provider));
    }
  }
  return off;
}

/**
 * Providers whose model rows come from a router: each router account's own service (Claude, ChatGPT, Antigravity...)
 * and the router connection's provider, including a router connection with no synced virtual accounts (such as a
 * client-key-only router without a management key or a named router instance in providers.db). Lists leave a retired
 * catalogue id out of these providers' rows, because a router keeps listing ids Arc has dropped; a direct account's
 * rows are the catalogue's current rows already.
 */
export function routerListedProviders(
  store: AuthProfileStore | undefined,
  providers: readonly { id: string; type?: string }[] = [],
): Set<string> {
  const listed = new Set<string>();
  const profiles = store?.profiles ?? {};
  for (const credential of Object.values(profiles)) {
    if (isVirtualAccountCredential(credential)) {
      if (typeof credential.provider === "string" && credential.provider.trim()) {
        listed.add(normalizeProviderIdForAuth(credential.provider));
      }
      const connection = profiles[credential.via.connectionProfileId];
      if (typeof connection?.provider === "string" && connection.provider.trim()) {
        listed.add(normalizeProviderIdForAuth(connection.provider));
      }
      continue;
    }
    if (
      typeof credential.provider === "string" &&
      credential.provider.trim() &&
      bundledProviderDeclaresRouterDiscovery({ id: credential.provider })
    ) {
      listed.add(normalizeProviderIdForAuth(credential.provider));
    }
  }
  for (const provider of providers) {
    if (provider.id.trim() && bundledProviderDeclaresRouterDiscovery(provider)) {
      listed.add(normalizeProviderIdForAuth(provider.id));
    }
  }
  return listed;
}
