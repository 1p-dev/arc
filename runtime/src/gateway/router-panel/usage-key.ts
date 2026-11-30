/**
 * The router's management key for its usage read (router plan v2, B-5a).
 *
 * CLIProxyAPI reports the accounts behind it only on its management API; its chat client key has no usage route. So a
 * `"router-management"` usage read takes the management key the router panel linked on the provider's row, read here
 * on the server, with that row's own root. The caller (`infra/provider-usage.auth.ts`) hands both to the bundled
 * owner's usage fetch and nowhere else.
 */

import { getProvider, type ProviderRecord } from "../../agents/providers/store.js";
import { resolveEnabledRouterTarget } from "./config.js";
import { readRouterManagementKeySecret, type RouterVaultReadResult } from "./vault-key.js";

/** How the Vault's audit names this read: a usage read, never a panel request. */
export const ROUTER_USAGE_READ_PURPOSE = "read router usage for the header";

export type RouterManagementUsageKey =
  | { ok: true; secret: string; routerRoot: string }
  /** No enabled CLIProxyAPI row with a root and a linked key: the router shows no usage tile. */
  | { ok: false; linked: false }
  /** Linked, but the key can't be read now (Vault locked, item disabled or refused). */
  | { ok: false; linked: true; message: string };

export type RouterManagementUsageKeyDeps = {
  getProvider?: (id: string) => ProviderRecord | undefined;
  readManagementKey?: (itemId: string) => Promise<RouterVaultReadResult>;
};

export async function resolveRouterManagementUsageKey(
  providerId: string,
  deps: RouterManagementUsageKeyDeps = {},
): Promise<RouterManagementUsageKey> {
  const target = resolveEnabledRouterTarget(providerId, deps.getProvider ?? getProvider);
  if (!target) {
    return { ok: false, linked: false };
  }
  const read = await (
    deps.readManagementKey ??
    ((itemId) => readRouterManagementKeySecret(itemId, { purpose: ROUTER_USAGE_READ_PURPOSE }))
  )(target.managementKeyVaultItemId);
  if (!read.ok) {
    return { ok: false, linked: true, message: read.message };
  }
  return { ok: true, secret: read.secret, routerRoot: target.upstreamRoot }; // secret-scan-ok: the decrypted key handed to the usage read, server-side
}
