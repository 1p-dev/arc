import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { curatedAnthropicAdaptiveThinking } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  ANTHROPIC_OAUTH_CLIENT_VERSION_FLOOR,
  anthropicOAuthClientVersion,
  withSignInClaimHeaders,
} from "./anthropic-oauth.js";
import { createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn, resolveOllamaBaseUrlForRun } from "./ollama-stream.js";
import { streamSimple } from "./pi-api-registry.js";
import { createAnthropicEffortWrapper } from "./pi-embedded-runner/anthropic-stream-wrappers.js";

function resolveAnthropicVertexSimpleApi(baseUrl?: string): Api {
  const suffix = baseUrl?.trim() ? encodeURIComponent(baseUrl.trim()) : "default";
  return `player-one-anthropic-vertex-simple:${suffix}`;
}

/**
 * The api a simple completion on Ollama runs through: one per provider, base
 * URL and level. The Ollama stream fixes its URL, headers and level (the
 * request's `think`) when it is made, and a registration lasts as long as the
 * process, so completions sharing the plain `ollama` registration all ran at
 * the first registrant's URL and level, and a level asked for later never
 * reached the model (#841).
 */
function resolveOllamaSimpleApi(provider: string, baseUrl: string, thinking: ThinkLevel | undefined): Api {
  return `player-one-ollama-simple:${encodeURIComponent(provider)}:${encodeURIComponent(baseUrl)}:${thinking ?? "default"}`;
}

/**
 * The api a simple completion on an adaptive Claude row runs through: one per
 * provider, base URL and level, so its request is shaped from the row
 * (pi-embedded-runner/anthropic-request-shape.ts) exactly as a chat turn's is.
 * pi-ai alone sends a thinking budget when a level is set and
 * `thinking: {type: "disabled"}` when none is, and a model whose row cannot
 * switch thinking off refuses `disabled` (the provider-health probe, 2026-09-28).
 * No level is `off`, which the row turns into its off setting, or its lowest
 * thinking level when it cannot switch thinking off.
 */
function resolveAnthropicShapedApi(provider: string, baseUrl: string | undefined, level: string): Api {
  const url = baseUrl?.trim() ? encodeURIComponent(baseUrl.trim()) : "default";
  return `player-one-anthropic-shaped:${encodeURIComponent(provider)}:${url}:${level}`;
}

export function prepareModelForSimpleCompletion<TApi extends Api>(params: {
  model: Model<TApi>;
  cfg?: PlayerOneConfig;
  /**
   * The effort to run at. On Ollama it becomes the request's `think` (off
   * sends `false`); absent, no `think` is sent and the model thinks at its own
   * default. Other transports take the level from the completion's options.
   */
  thinking?: ThinkLevel;
}): Model<Api> {
  const { model, cfg, thinking } = params;
  if (
    model.api === "anthropic-messages" &&
    (curatedAnthropicAdaptiveThinking(model.provider, model.id) ||
      anthropicOAuthClientVersion(model.provider, model.id) !== ANTHROPIC_OAUTH_CLIENT_VERSION_FLOOR)
  ) {
    const level = thinking ?? "off";
    const api = resolveAnthropicShapedApi(model.provider, model.baseUrl, level);
    const base: StreamFn =
      model.provider === "anthropic-vertex" ? createAnthropicVertexStreamFnForModel(model) : streamSimple;
    const shaped = createAnthropicEffortWrapper(base, level);
    // The shaper reads the row's own api; the registration's name is only the route here. A sign-in
    // credential takes the client version the catalogue asks for with this model.
    ensureCustomApiRegistered(api, (routed, context, options) => {
      const headers = withSignInClaimHeaders(routed, options?.apiKey, options?.headers);
      return shaped({ ...routed, api: "anthropic-messages" } as typeof routed, context, { ...options, headers });
    });
    return { ...model, api };
  }
  if (model.api === "ollama") {
    const providerBaseUrl =
      typeof cfg?.models?.providers?.[model.provider]?.baseUrl === "string"
        ? cfg.models.providers[model.provider]?.baseUrl
        : undefined;
    const api = resolveOllamaSimpleApi(
      model.provider,
      resolveOllamaBaseUrlForRun({ modelBaseUrl: model.baseUrl, providerBaseUrl }),
      thinking,
    );
    ensureCustomApiRegistered(
      api,
      createConfiguredOllamaStreamFn({
        model,
        providerBaseUrl,
        ...(thinking ? { thinkingLevel: thinking } : {}),
      }),
    );
    return { ...model, api };
  }

  if (model.provider === "anthropic-vertex") {
    const api = resolveAnthropicVertexSimpleApi(model.baseUrl);
    ensureCustomApiRegistered(api, createAnthropicVertexStreamFnForModel(model));
    return { ...model, api };
  }

  return model;
}
