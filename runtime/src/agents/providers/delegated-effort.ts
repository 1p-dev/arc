import {
  curatedAnthropicAdaptiveThinking,
  curatedEffortDefault,
  curatedEffortSpec,
  type EffortLevel,
  type EffortSpec,
  effortSpecForModel,
} from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  getConfiguredModelMetadata,
  getDiscoveredModelMetadata,
  inferConfiguredAnthropicEffortRef,
  resolveConfiguredMetadataFromConfig,
  resolveEffectiveModelIdentity,
} from "./router-feature-carry.js";
import { splitCanonicalRef } from "./router-model-map.js";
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
 *      Anthropic model (e.g. a custom Anthropic-wire proxy serving Claude 5.5).
 */
export function resolveEffectiveEffortTarget(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
  /**
   * When true (catalog assembly for a row whose `api` is known to be `anthropic-messages`),
   * allow the narrow non-curated `anthropic-messages` curated-Anthropic fallback even if
   * the row was registered via `models.json` rather than `cfg.models.providers`.
   */
  allowAnthropicWireFallback?: boolean;
}): EffectiveEffortTarget | undefined {
  const provider = params.provider.trim();
  const modelId = params.modelId.trim();
  if (!provider || !modelId) {
    return undefined;
  }
  if (curatedEffortSpec(provider, modelId)) {
    return { provider, modelId, delegated: false };
  }
  const identity = resolveEffectiveModelIdentity({
    provider,
    modelId,
    ...(params.canonicalRef ? { canonicalRef: params.canonicalRef } : {}),
    ...(params.routerCapabilities ? { routerCapabilities: params.routerCapabilities } : {}),
    ...(params.cfg ? { cfg: params.cfg } : {}),
  });
  if (identity.isDelegated) {
    if (identity.routerCapabilities?.thinking === "dropped") {
      return undefined;
    }
    return {
      provider: identity.effectiveProvider,
      modelId: identity.effectiveModelId,
      delegated: true,
      ...(identity.routerCapabilities ? { routerCapabilities: identity.routerCapabilities } : {}),
    };
  }
  const discovered = getDiscoveredModelMetadata(provider, modelId);
  if (discovered?.routerCapabilities?.thinking === "dropped") {
    return undefined;
  }
  const configured =
    resolveConfiguredMetadataFromConfig(params.cfg, provider, modelId) ?? getConfiguredModelMetadata(provider, modelId);
  const anthropicRef =
    configured?.anthropicEffortCanonicalRef ??
    (params.allowAnthropicWireFallback ? inferConfiguredAnthropicEffortRef(provider, params.api, modelId) : undefined);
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
  };
}

/**
 * Curated `EffortSpec` for a model, following router/configured delegation and
 * configured `anthropic-messages` Claude rows; undefined for genuinely uncurated models.
 */
export function resolveEffectiveEffortSpec(params: {
  provider: string;
  modelId: string;
  api?: string;
  canonicalRef?: string;
  routerCapabilities?: RouterCapabilityReport;
  cfg?: PlayerOneConfig;
  allowAnthropicWireFallback?: boolean;
}): EffortSpec | undefined {
  const target = resolveEffectiveEffortTarget(params);
  return target ? curatedEffortSpec(target.provider, target.modelId) : undefined;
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
  allowAnthropicWireFallback?: boolean;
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
  allowAnthropicWireFallback?: boolean;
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
  return target ? curatedEffortDefault(target.provider, target.modelId) : undefined;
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
  const target = resolveEffectiveEffortTarget(params);
  if (!target || target.routerCapabilities?.nativeAnthropicWire === "dropped") {
    return undefined;
  }
  if (!curatedAnthropicAdaptiveThinking(target.provider, target.modelId)) {
    return undefined;
  }
  const spec = curatedEffortSpec(target.provider, target.modelId);
  return spec ? { provider: target.provider, modelId: target.modelId, spec } : undefined;
}
