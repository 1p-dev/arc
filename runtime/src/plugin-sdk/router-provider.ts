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
  ProviderEnrichDiscoveredModelsContext,
  ProviderProbeRouterCapabilitiesContext,
  ProviderRouterCapabilities,
  ProviderRouterWireBaseUrlsFn,
  RouterCapabilityReport,
  RouterCapabilityStatus,
  RouterCostMode,
  RouterModelBilling,
  RouterModelMapConfig,
  RouterModelMapEntry,
  RouterModelMapMatchers,
  RouterModelMappingStatus,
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
} from "../agents/providers/router-model-map.js";
export {
  clearRouterCapabilitiesCache,
  formatRouterDegradationNotices,
  getCachedRouterCapabilities,
  probeRouterCapabilitiesDefault,
  setCachedRouterCapabilities,
} from "../agents/providers/router-capabilities.js";
