import {
  curatedAnthropicAdaptiveThinking,
  curatedEffortDefault,
  curatedEffortSpec,
  type EffortLevel,
  type EffortSpec,
  effortSpecForModel,
} from "../../catalog/curated-models.js";
import { hasRouterEffortLimits, limitEffortSpecForRouterId, routerPinnedEffort } from "../../catalog/effort-ladder.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  getConfiguredModelMetadata,
  getDiscoveredModelMetadata,
  normalizeVerifiedCanonicalRef,
  resolveConfiguredMetadataFromConfig,
  resolveCuratedCanonicalTarget,
} from "./discovered-model-metadata.js";
import { splitCanonicalRef } from "./discovered-model-metadata.js";
import { getCachedRouterCapabilities } from "./router-capabilities.js";
import type { RouterCapabilityReport } from "./router-provider.types.js";

export type EffectiveEffortTarget = {
  provider: string;
  modelId: string;
  delegated: boolean;
  routerCapabilities?: RouterCapabilityReport;
};

/**
 * Resolves the curated catalogue target that owns effort levels, defaults, and
 * thinking rules for `(provider, modelId)`:
 *   1. The model's own curated row (direct providers always win untouched).
 *   2. Delegated identity (`canonicalRef` from router enrichment, configured row,
 *      or curated `inheritsFrom`), unless router capabilities report `thinking: "dropped"`.
 *   3. Configured non-curated `anthropic-messages` rows whose id matches a curated
 *      Anthropic model (e.g. a custom Anthropic-wire proxy serving Claude 5.5),
 *      respecting `routerCapabilities.thinking !== "dropped"` and carrying
 *      `routerCapabilities` so wire-shaping callers honor `nativeAnthropicWire`.
 */
export function resolveEffectiveEffortTarget(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
}): EffectiveEffortTarget | undefined {
  const provider = params.provider.trim();
  const modelId = params.modelId.trim();
  if (!provider || !modelId) {
    return undefined;
  }
  if (curatedEffortSpec(provider, modelId)) {
    return { provider, modelId, delegated: false };
  }
  const curatedTarget = resolveCuratedCanonicalTarget(provider, modelId);
  if (curatedTarget) {
    return {
      provider: curatedTarget.provider,
      modelId: curatedTarget.modelId,
      delegated: true,
    };
  }
  const discovered = getDiscoveredModelMetadata(provider, modelId);
  const routerCapabilities =
    params.routerCapabilities ?? discovered?.routerCapabilities ?? getCachedRouterCapabilities(provider);
  if (routerCapabilities?.thinking === "dropped") {
    return undefined;
  }
  const configured =
    params.cfg !== undefined
      ? resolveConfiguredMetadataFromConfig(params.cfg, provider, modelId)
      : getConfiguredModelMetadata(provider, modelId);
  const discoveredOrExplicitRef =
    normalizeVerifiedCanonicalRef(params.canonicalRef) ??
    normalizeVerifiedCanonicalRef(discovered?.canonicalRef) ??
    normalizeVerifiedCanonicalRef(configured?.canonicalRef);
  if (discoveredOrExplicitRef) {
    const parsed = splitCanonicalRef(discoveredOrExplicitRef);
    if (parsed) {
      return {
        provider: parsed.provider,
        modelId: parsed.modelId,
        delegated: true,
        ...(routerCapabilities ? { routerCapabilities } : {}),
      };
    }
  }
  if (params.api !== undefined && params.api !== "anthropic-messages") {
    return undefined;
  }
  const anthropicRef = configured?.anthropicEffortCanonicalRef;
  if (!anthropicRef) {
    return undefined;
  }
  const parsed = splitCanonicalRef(anthropicRef);
  if (!parsed) {
    return undefined;
  }
  return {
    provider: parsed.provider,
    modelId: parsed.modelId,
    delegated: true,
    ...(routerCapabilities ? { routerCapabilities } : {}),
  };
}

/**
 * Curated `EffortSpec` for a model, following router/configured delegation and
 * configured `anthropic-messages` Claude rows; a router id the catalogue doesn't
 * know that pins its level (`model(high)`) holds that one level; undefined for
 * other uncurated models.
 */
export function resolveEffectiveEffortSpec(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
}): EffortSpec | undefined {
  const target = resolveEffectiveEffortTarget(params);
  const spec = target ? curatedEffortSpec(target.provider, target.modelId) : undefined;
  if (!spec) {
    return target ? undefined : pinnedUncuratedSpec(params.provider, params.modelId);
  }
  return target?.delegated ? capByRouterCeiling(spec, params.provider, params.modelId) : spec;
}

/**
 * A router id that serves its canonical model only up to a level (an upstream
 * channel's own id, such as Antigravity's `-high`) offers the canonical ladder
 * cut there, so the picker never shows a level the router would quietly lower;
 * one that pins its level in the id (`model(high)`) offers that level alone.
 */
function capByRouterCeiling(spec: EffortSpec, provider: string, modelId: string): EffortSpec {
  return limitEffortSpecForRouterId(spec, getDiscoveredModelMetadata(provider.trim(), modelId.trim()));
}

/**
 * A router id the catalogue doesn't know that pins its level in the id (`model(high)`): it runs at that level alone,
 * so it shows one fixed level rather than the generic surface.
 */
function pinnedUncuratedSpec(provider: string, modelId: string): EffortSpec | undefined {
  const pinned = routerPinnedEffort(getDiscoveredModelMetadata(provider.trim(), modelId.trim()));
  return pinned ? { levels: [pinned], native: pinned, default: pinned } : undefined;
}

/**
 * Effort surface for a model: the effective curated `EffortSpec` when direct or
 * delegated, else the generic surface derived from `reasoning`.
 */
export function resolveEffectiveEffortSpecOrDerived(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  reasoning?: boolean;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
}): EffortSpec {
  return (
    resolveEffectiveEffortSpec(params) ??
    effortSpecForModel({
      provider: params.provider,
      id: params.modelId,
      reasoning: params.reasoning,
    })
  );
}

/**
 * Curated default effort for a model, following router/configured delegation and
 * configured `anthropic-messages` Claude rows; undefined for genuinely uncurated models.
 */
export function resolveEffectiveEffortDefault(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
}): EffortLevel | undefined {
  const provider = params.provider.trim();
  const modelId = params.modelId.trim();
  if (!provider || !modelId) {
    return undefined;
  }
  const own = curatedEffortDefault(provider, modelId);
  if (own) {
    return own;
  }
  const target = resolveEffectiveEffortTarget(params);
  if (!target) {
    return undefined;
  }
  const spec = target.delegated ? curatedEffortSpec(target.provider, target.modelId) : undefined;
  const meta = getDiscoveredModelMetadata(provider, modelId);
  return spec && hasRouterEffortLimits(meta)
    ? capByRouterCeiling(spec, provider, modelId).default
    : curatedEffortDefault(target.provider, target.modelId);
}

/**
 * Resolves the curated Anthropic adaptive-thinking row governing an `anthropic-messages`
 * request, respecting `routerCapabilities.thinking` and `nativeAnthropicWire` degradation.
 */
export function resolveEffectiveAnthropicThinkingTarget(params: {
  provider: string;
  modelId: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
}): { provider: string; modelId: string; spec: EffortSpec } | undefined {
  const provider = params.provider.trim();
  const modelId = params.modelId.trim();
  if (!provider || !modelId) {
    return undefined;
  }
  const directSpec = curatedAnthropicAdaptiveThinking(provider, modelId)
    ? curatedEffortSpec(provider, modelId)
    : undefined;
  if (directSpec) {
    return { provider, modelId, spec: directSpec };
  }
  const target = resolveEffectiveEffortTarget({ ...params, api: "anthropic-messages" });
  if (!target || target.routerCapabilities?.nativeAnthropicWire === "dropped") {
    return undefined;
  }
  if (!curatedAnthropicAdaptiveThinking(target.provider, target.modelId)) {
    return undefined;
  }
  const spec = curatedEffortSpec(target.provider, target.modelId);
  return spec ? { provider: target.provider, modelId: target.modelId, spec } : undefined;
}
