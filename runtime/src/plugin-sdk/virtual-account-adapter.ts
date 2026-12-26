/**
 * Public plugin-SDK seam for `VirtualAccountAdapter` plugins (CLIProxyAPI and
 * future router/account-pool adapters).
 *
 * Leaf-only: pure types, adapter registry helpers, and the management-key fetch
 * guard. Never import `auth-profiles/store.ts` or `embeddings/on-connection.ts`.
 */
export {
  clearVirtualAccountAdaptersForTests,
  getVirtualAccountAdapter,
  isVirtualAccountProfileId,
  listVirtualAccountAdapters,
  parseVendorSuspension,
  parseVirtualAccountProfileId,
  redactVirtualAccountDisplay,
  registerVirtualAccountAdapter,
  safeVendorAppealUrl,
  unregisterVirtualAccountAdapter,
  VIRTUAL_ACCOUNT_DISPLAY_STATUSES,
  virtualAccountProfileId,
  type AdapterAccountListing,
  type AdapterConnectionContext,
  type AdapterConnectionHealth,
  type ClassifiedProviderError,
  type NameAccountsOutcome,
  type NameAccountsResult,
  type OutboundProviderRequest,
  type PreparedProviderRequest,
  type ProviderWireError,
  type ResponseHeaderInput,
  type ResponseTraceMeta,
  type VirtualAccountAdapter,
  type VirtualAccountClearCooldownOptions,
  type VirtualAccountClearCooldownResult,
  type VirtualAccountDisplay,
  type VirtualAccountDisplayStatus,
  type VirtualAccountFailureTrace,
  type VirtualAccountFields,
  type VirtualAccountModelEffort,
  type VirtualAccountRouterPauseResult,
  type VirtualAccountSnapshot,
  type VirtualAccountVia,
} from "../agents/providers/virtual-account-adapter.js";
export { isRouterUpstreamOverload } from "../agents/providers/router-upstream-overload.js";
export {
  guardRouterManagementFetch,
  ROUTER_REJECTED_KEY_HOLD_MS,
  ROUTER_REJECTED_KEY_MIN_BACKOFF_MS,
  routerManagementHeldUntil,
  routerManagementHoldMs,
} from "../gateway/router-panel/management-hold.js";
