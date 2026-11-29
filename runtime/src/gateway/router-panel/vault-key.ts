/**
 * Operator-only Vault validation and server-side secret reads for router
 * management keys (A-1128-06 Step 4).
 *
 * The router's management key is strictly separate from its inference client
 * API key: it lives in its own operator-managed Vault item, is never granted
 * to agents or models, and is read strictly server-side per proxied request.
 */

import { getKnownProvider } from "../../agents/providers/known-providers.js";
import { getVaultService } from "../../vault/runtime.js";
import type { VaultService } from "../../vault/service.js";
import type { VaultAuthorizationContext, VaultStoredItem } from "../../vault/types.js";

export interface RouterManagementKeySummary {
  id: string;
  name: string;
  title?: string;
}

export type RouterVaultValidationResult =
  | { ok: true; item: RouterManagementKeySummary }
  | { ok: false; code: "not_found" | "disabled" | "unsafe_provenance" | "unavailable"; message: string };

function routerPanelOperatorContext(purpose: string): VaultAuthorizationContext {
  return {
    principalType: "operator",
    principalId: "routers.panel",
    operator: true,
    consumer: "routers.panel",
    purpose,
  };
}

function summaryOf(item: VaultStoredItem): RouterManagementKeySummary {
  const title = item.metadata.title?.trim() || item.id;
  return {
    id: item.id,
    name: title,
    ...(item.metadata.title ? { title: item.metadata.title } : {}),
  };
}

/**
 * Validates that a Vault item may serve as a router management key:
 * - exists and is enabled,
 * - is not `legacy-exposed` (never an imported/exposed secret),
 * - does not belong to a known non-cliproxy commercial provider (so an
 *   Anthropic/OpenAI/GitHub/AWS key can never be linked as a router management
 *   key by mistake).
 */
export async function validateRouterManagementKeyVaultItem(
  itemId: string,
  deps: { getService?: () => Promise<VaultService> } = {},
): Promise<RouterVaultValidationResult> {
  const trimmed = itemId.trim();
  if (!trimmed) {
    return { ok: false, code: "not_found", message: "Vault item id is required" };
  }
  let service: VaultService;
  try {
    service = await (deps.getService ?? getVaultService)();
  } catch (err) {
    return { ok: false, code: "unavailable", message: `Vault is unavailable: ${String(err)}` };
  }
  let item: VaultStoredItem;
  try {
    item = await service.getManagedItem(routerPanelOperatorContext("validate router management key"), trimmed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes("not found")) {
      return { ok: false, code: "not_found", message: `Vault item not found: ${trimmed}` };
    }
    return { ok: false, code: "unavailable", message: msg };
  }
  if (item.status !== "active") {
    return { ok: false, code: "disabled", message: `Vault item is ${item.status}` };
  }
  if (item.metadata.exposure === "legacy-exposed") {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: "Legacy-exposed Vault items cannot be used as a router management key; store a fresh Vault secret",
    };
  }
  const namedProvider = item.metadata.provenance?.provider?.trim().toLowerCase();
  if (namedProvider && namedProvider !== "cliproxy" && getKnownProvider(namedProvider)) {
    return {
      ok: false,
      code: "unsafe_provenance",
      message: `Vault item belongs to provider "${namedProvider}" and cannot be linked as a router management key`,
    };
  }
  return { ok: true, item: summaryOf(item) };
}

/**
 * Reads the plaintext management key strictly server-side, returning a trimmed
 * string and zeroing the intermediate Buffer in `finally`.
 */
export async function readRouterManagementKeySecret(
  itemId: string,
  deps: { getService?: () => Promise<VaultService> } = {},
): Promise<{ ok: true; secret: string } | { ok: false; message: string }> {
  const validation = await validateRouterManagementKeyVaultItem(itemId, deps);
  if (!validation.ok) {
    return { ok: false, message: validation.message };
  }
  const service = await (deps.getService ?? getVaultService)();
  const material = await service.readManagedMaterialForValidation(
    routerPanelOperatorContext("proxy router management UI request"),
    validation.item.id,
  );
  try {
    const secret = material.toString("utf8").trim(); // secret-scan-ok -- decrypted Vault buffer read server-side
    if (!secret) {
      return { ok: false, message: "Router management key Vault item is empty" };
    }
    return { ok: true, secret };
  } finally {
    material.fill(0);
  }
}
