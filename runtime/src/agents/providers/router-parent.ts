import { getProvider } from "./store.js";
import { getVirtualAccountAdapter } from "./virtual-account-adapter.js";

const ROUTER_PARENT_TYPES = new Set(["cliproxy"]);

/**
 * A router-parent connection (e.g. `cliproxy`, or a custom-named router row
 * backed by a virtual-account adapter, router type, or `routerPanel` metadata)
 * whose upstream accounts are exposed as virtual accounts under their real
 * service providers. The connection itself never makes images: the image
 * registry and `image_generate(action="list")` skip it, and the kinds its key
 * serves (`servedKindsOfStoredProfile`) leave image generation out, so its card
 * and its placement say the same thing the dispatcher does.
 */
export function isRouterParentProvider(providerId: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (ROUTER_PARENT_TYPES.has(normalized) || getVirtualAccountAdapter(normalized)) {
    return true;
  }
  const record = getProvider(normalized);
  if (!record) {
    return false;
  }
  const recordType = record.type.trim().toLowerCase();
  return Boolean(
    ROUTER_PARENT_TYPES.has(recordType) || getVirtualAccountAdapter(record.type) || record.meta?.routerPanel,
  );
}
