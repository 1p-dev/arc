import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import { curatedAnthropicAdaptiveThinking, curatedEffortSpec } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn, resolveOllamaBaseUrlForRun } from "./ollama-stream.js";

function resolveAnthropicVertexSimpleApi(baseUrl?: string): Api {
  const suffix = baseUrl?.trim() ? encodeURIComponent(baseUrl.trim()) : "default";
  return `openclaw-anthropic-vertex-simple:${suffix}`;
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
  return `openclaw-ollama-simple:${encodeURIComponent(provider)}:${encodeURIComponent(baseUrl)}:${thinking ?? "default"}`;
}

/**
 * A curated adaptive Anthropic row that cannot switch thinking off, marked so
 * pi-ai leaves `thinking` out when a completion asks for no level. pi-ai's
 * Anthropic adapter answers "no level" with `thinking: {type: "disabled"}`
 * whenever the model reasons, unless the model's `thinkingLevelMap` says off is
 * null, and a model whose catalogue row lists no `off` refuses `disabled` with a
 * 400 (the provider-health probe on such a row, 2026-09-28). With thinking left
 * out, the model runs at its own default. Every other model is returned as it
 * came.
 */
function withoutRefusedThinkingOff<TApi extends Api>(model: Model<TApi>): Model<TApi> {
  if (model.api !== "anthropic-messages" || !model.reasoning) {
    return model;
  }
  if (!curatedAnthropicAdaptiveThinking(model.provider, model.id)) {
    return model;
  }
  const spec = curatedEffortSpec(model.provider, model.id);
  if (!spec || spec.levels.includes("off")) {
    return model;
  }
  return { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, off: null } };
}

export function prepareModelForSimpleCompletion<TApi extends Api>(params: {
  model: Model<TApi>;
  cfg?: EasyConfig;
  /**
   * The effort to run at. On Ollama it becomes the request's `think` (off
   * sends `false`); absent, no `think` is sent and the model thinks at its own
   * default. Other transports take the level from the completion's options.
   */
  thinking?: ThinkLevel;
}): Model<Api> {
  const { cfg, thinking } = params;
  const model = withoutRefusedThinkingOff(params.model);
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
