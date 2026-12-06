/**
 * Which router connections have synced accounts of their own (D-1203, Option A).
 *
 * Once a router's accounts are synced, each one lives in its real service
 * (Claude, ChatGPT, Antigravity...) and serves that service's models. The
 * connection itself keeps only its connection-level controls (Admin → Routers),
 * so lists of models (the pickers, the Routing page) leave out the connection's
 * own rows: shown, they read as one "CLIProxyAPI" account holding every model.
 * A router with no synced account keeps its rows, so its models stay reachable.
 */
import { normalizeProviderIdForAuth } from "../provider-id.js";
import type { AuthProfileStore } from "./types.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/** Providers of router connections that at least one synced (virtual) account names as its connection. */
export function routerProvidersWithSyncedAccounts(store: AuthProfileStore): Set<string> {
  const providers = new Set<string>();
  const profiles = store.profiles ?? {};
  for (const credential of Object.values(profiles)) {
    if (!isVirtualAccountCredential(credential)) {
      continue;
    }
    const connection = profiles[credential.via.connectionProfileId];
    if (connection && typeof connection.provider === "string" && connection.provider.trim()) {
      providers.add(normalizeProviderIdForAuth(connection.provider));
    }
  }
  return providers;
}
