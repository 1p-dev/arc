/**
 * Public plugin-SDK seam for the router-to-maker model mapping: what a router's `/v1/models` row stands for in the
 * model catalogue (its maker's row, grades, price and effort), shared by every router provider extension so the
 * mapping keeps one copy. Import it as `player-one/plugin-sdk/router-model-map`.
 */
export {
  operatorRouterModelMapPath,
  parseRouterModelMapConfig,
  readOperatorRouterModelMap,
  resolveRouterModelMapping,
  splitCanonicalRef,
  stripEffortFromModelName,
  stripRouterThinkingSuffix,
  type RouterCanonicalModelRow,
  type RouterCatalogueLookup,
  type RouterIdentityHint,
} from "../agents/providers/router-model-map/mapping.js";
export { createCuratedRouterCatalogueLookup } from "../agents/providers/router-model-map/catalogue-lookup.js";
export { dropRouterPrefixedCopies, routerPrefixedCopyBase } from "../agents/providers/router-model-map/prefixed-ids.js";
export {
  ANTIGRAVITY_UPSTREAM,
  readRouterUpstreamChannel,
  ROUTER_CHANNEL_MAKER_BY_PREFIX,
  type RouterChannelReading,
} from "../agents/providers/router-model-map/upstream-channel.js";
export {
  enrichRouterDiscoveredModels,
  loadRouterOperatorModelMap,
  parseRouterOperatorModelMap,
  parseRouterPluginConfig,
  type RouterCostModeInput,
  type RouterInstanceConfig,
  type RouterOperatorModelMap,
  type RouterPluginConfig,
} from "../agents/providers/router-model-map/enrich.js";
