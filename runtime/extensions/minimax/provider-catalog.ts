import type { ProviderRuntimeModel, ProviderWrapStreamFnContext } from "player-one/plugin-sdk/plugin-entry";
import { curatedModelDefinitionsForProvider, type ModelProviderConfig } from "player-one/plugin-sdk/provider-models";

type StreamFn = NonNullable<ProviderWrapStreamFnContext["streamFn"]>;

// Two surfaces, one vendor, with keys that "cannot" stand in for each other
// (https://platform.minimax.io/docs/token-plan/faq). `minimax` is pay as you
// go, billed per token. `minimax-portal` is the Token Plan (a Subscription Key
// or MiniMax's browser sign-in), billed from the plan. Every model fact lives in
// the catalogue files (runtime/src/catalog/models/minimax*.jsonc); this file
// holds only the connection facts and reads the rows when asked.
export const MINIMAX_PROVIDER_ID = "minimax";
export const MINIMAX_PORTAL_PROVIDER_ID = "minimax-portal";

// https://platform.minimax.io/docs/guides/text-generation: the recommended
// Anthropic-compatible endpoint. The Token Plan uses the same hosts, global and
// China (https://platform.minimax.io/docs/token-plan/claude-code). MiniMax's
// China docs give the same China host for the plan: ANTHROPIC_BASE_URL
// "https://api.minimax.cn/anthropic"
// (https://platform.minimax.cn/docs/token-plan/claude-code; the older
// platform.minimaxi.com now redirects there).
export const MINIMAX_BASE_URL = "https://api.minimax.io/anthropic";
export const MINIMAX_CN_BASE_URL = "https://api.minimax.cn/anthropic";

export function buildMinimaxProvider(): ModelProviderConfig {
  return {
    baseUrl: MINIMAX_BASE_URL,
    api: "anthropic-messages",
    authHeader: true,
    models: curatedModelDefinitionsForProvider(MINIMAX_PROVIDER_ID),
  };
}

export function buildMinimaxPortalProvider(): ModelProviderConfig {
  return {
    baseUrl: MINIMAX_BASE_URL,
    api: "anthropic-messages",
    authHeader: true,
    models: curatedModelDefinitionsForProvider(MINIMAX_PORTAL_PROVIDER_ID),
  };
}

/**
 * MiniMax's thinking on its Anthropic-compatible endpoint, a fact of the host
 * (https://platform.minimax.io/docs/api-reference/text-anthropic-api): the
 * `thinking` enum is `disabled` or `adaptive`, and "For MiniMax-M3, `adaptive`
 * is equivalent to thinking on". pi sends `{type: "adaptive"}` only for a model
 * marked forceAdaptiveThinking; otherwise it sends Anthropic's older
 * `{type: "enabled", budget_tokens}`, which is outside that enum.
 */
export function applyMinimaxThinkingCompat(model: ProviderRuntimeModel): ProviderRuntimeModel {
  if (model.api !== "anthropic-messages") {
    return model;
  }
  const compat = model.compat as Record<string, unknown> | undefined;
  if (compat?.forceAdaptiveThinking === true) {
    return model;
  }
  return { ...model, compat: { ...model.compat, forceAdaptiveThinking: true } } as ProviderRuntimeModel;
}

/**
 * pi's adaptive branch also adds Anthropic's `thinking.display` and
 * `output_config.effort`, which MiniMax does not document. The wrapper keeps
 * only the documented `{type}`, so a request carries nothing MiniMax might
 * refuse.
 */
export function createMinimaxThinkingPayloadWrapper(underlying: StreamFn): StreamFn {
  return (model, context, options) => {
    const originalOnPayload = options?.onPayload;
    return underlying(model, context, {
      ...options,
      onPayload: (payload) => {
        if (payload && typeof payload === "object") {
          const body = payload as Record<string, unknown>;
          const thinking = body.thinking;
          if (thinking && typeof thinking === "object" && !Array.isArray(thinking)) {
            const type = (thinking as Record<string, unknown>).type;
            body.thinking = type === undefined ? thinking : { type };
          }
          delete body.output_config;
        }
        return originalOnPayload?.(payload, model);
      },
    });
  };
}
