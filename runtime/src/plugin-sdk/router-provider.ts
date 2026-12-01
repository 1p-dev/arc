/**
 * Public plugin-SDK seam for multi-model router providers (CLIProxyAPI,
 * Player One Provider, LiteLLM, custom gateways).
 *
 * Leaf-only: imports pure types, model-map logic, and capability probe helpers
 * with zero channel or heavy runtime fan-out.
 */
export type {
  DiscoveredRouterModelRaw,
  EnrichedRouterModel,
  ProviderDescribeUpstreamsContext,
  ProviderEnrichDiscoveredModelsContext,
  ProviderAssignRouterAccountPrefixesContext,
  ProviderProbeRouterCapabilitiesContext,
  ProviderReadRouterManagementContext,
  ProviderRouterCapabilities,
  ProviderRouterWireBaseUrlsFn,
  RouterAccountNameAssignment,
  RouterAccountNameOutcome,
  RouterAccountNamingWrite,
  RouterAccountRoute,
  RouterCapabilityReport,
  RouterCapabilityStatus,
  RouterCostMode,
  RouterDerivedAccount,
  RouterModelBilling,
  RouterModelEffortDefinition,
  RouterModelMapConfig,
  RouterModelMapEntry,
  RouterModelMapMatchers,
  RouterModelMappingStatus,
  RouterManagementAccount,
  RouterManagementModel,
  RouterManagementModelDefinition,
  RouterManagementRead,
  RouterManagementView,
  RouterModelUpstream,
  RouterUpstream,
  RouterUpstreamAccount,
  RouterUpstreamKind,
  RouterUpstreamSource,
} from "../agents/providers/router-provider.types.js";
export {
  exportCliProxyModelAliases,
  operatorRouterModelMapPath,
  parseRouterModelMapConfig,
  readOperatorRouterModelMap,
  resolveRouterModelMapping,
  splitCanonicalRef,
  stripRouterThinkingSuffix,
  type RouterCanonicalModelRow,
  type RouterCatalogueLookup,
  type RouterIdentityHint,
} from "../agents/providers/router-model-map.js";
export {
  formatRouterDegradationNotices,
  getCachedRouterCapabilities,
  probeRouterCapabilitiesDefault,
} from "../agents/providers/router-capabilities.js";
export {
  applyCliProxySessionAffinity,
  buildCliProxyWireBaseUrls,
  createCliProxyStreamWrapper,
  normalizeCliProxyRootUrl,
  resolveCliProxyAffinityKey,
} from "../agents/providers/cliproxy-wire.js";
export {
  createCliProxyTraceCaptureWrapper,
  parseCliProxyTraceId,
  type CliProxyRouterTrace,
} from "../agents/providers/cliproxy-trace.js";
export { stripRouterAccountPrefix, withRouterAccountPrefix } from "../agents/providers/router-account-prefix.js";
