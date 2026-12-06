import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveProviderMessagesForward } from "../plugins/provider-runtime.js";
import { BEDROCK_SHAPED_API_PREFIX } from "./amazon-bedrock-region.js";
import { createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { createConfiguredOllamaStreamFn, resolveOllamaBaseUrlForRun } from "./ollama-stream.js";
import { streamSimple } from "./pi-api-registry.js";
import { createAnthropicEffortWrapper } from "./pi-embedded-runner/anthropic-stream-wrappers.js";
import { BEDROCK_CONVERSE_API, createBedrockRequestShapeWrapper } from "./pi-embedded-runner/bedrock-request-shape.js";
import { resolveEffectiveAnthropicThinkingTarget } from "./providers/delegated-effort.js";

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
function resolveAnthropicShapedApi(
  provider: string,
  baseUrl: string | undefined,
  level: string,
  targetKey: string,
): Api {
  const url = baseUrl?.trim() ? encodeURIComponent(baseUrl.trim()) : "default";
  return `player-one-anthropic-shaped:${encodeURIComponent(provider)}:${url}:${level}:${encodeURIComponent(targetKey)}`;
}

/**
 * The api a simple completion on Amazon Bedrock runs through: one per provider,
 * base URL (its region) and level, so the region pin and the row's request
 * shape are fixed per registration.
 */
function resolveBedrockShapedApi(provider: string, baseUrl: string | undefined, level: string): Api {
  const url = baseUrl?.trim() ? encodeURIComponent(baseUrl.trim()) : "default";
  return `${BEDROCK_SHAPED_API_PREFIX}${encodeURIComponent(provider)}:${url}:${level}`;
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
  const messagesForward =
    model.api === "anthropic-messages"
      ? resolveProviderMessagesForward({ provider: model.provider, api: model.api, model, config: cfg })
      : undefined;
  const anthropicTarget =
    model.api === "anthropic-messages"
      ? resolveEffectiveAnthropicThinkingTarget({ provider: model.provider, modelId: model.id, cfg })
      : undefined;
  if (
    model.api === "anthropic-messages" &&
    (Boolean(anthropicTarget) || messagesForward?.needsSignInClaimHeaders?.(model) === true)
  ) {
    const level = thinking ?? "off";
    const delegatedCanonicalRef =
      anthropicTarget && (anthropicTarget.provider !== model.provider || anthropicTarget.modelId !== model.id)
        ? `${anthropicTarget.provider}/${anthropicTarget.modelId}`
        : undefined;
    const targetKey = delegatedCanonicalRef ?? (anthropicTarget ? "direct" : "passthrough");
    const api = resolveAnthropicShapedApi(model.provider, model.baseUrl, level, targetKey);
    const onVertex = model.provider === "anthropic-vertex";
    const base: StreamFn = onVertex ? createAnthropicVertexStreamFnForModel(model) : streamSimple;
    const shaped = createAnthropicEffortWrapper(
      base,
      level,
      delegatedCanonicalRef ? { canonicalRef: delegatedCanonicalRef } : anthropicTarget ? undefined : { cfg: {} },
    );
    // The shaper reads the row's own api; the registration's name is only the route here. A sign-in
    // credential takes the client version the catalogue asks for with this model. Off Vertex the
    // shaped request goes on through the registry's own anthropic-messages stream, so a router
    // account's transport is prepared for that wire (custom-api-wire.ts); Vertex's stream calls its
    // host itself and names no wire, so a router account on it still fails closed.
    ensureCustomApiRegistered(
      api,
      (routed, context, options) => {
        const forward = options?.apiKey
          ? resolveProviderMessagesForward({
              provider: routed.provider,
              api: "anthropic-messages",
              credential: options.apiKey, // secret-scan-ok: handed to provider hook, never logged
              config: cfg,
            })
          : undefined;
        const headers =
          forward?.signInClaimHeaders?.({
            model: routed,
            credential: options?.apiKey, // secret-scan-ok: handed to provider hook, never logged
            headers: options?.headers,
          }) ?? options?.headers;
        return shaped({ ...routed, api: "anthropic-messages" } as typeof routed, context, { ...options, headers });
      },
      onVertex ? undefined : { handsOnTo: "anthropic-messages" },
    );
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

  if (model.api === BEDROCK_CONVERSE_API) {
    // Amazon Bedrock: the request is pinned to the region of the model's
    // endpoint and, for a catalogue row, shaped from the row exactly as a chat
    // turn's is (pi-embedded-runner/bedrock-request-shape.ts). No level is
    // `off`, which the row turns into its off setting or its lowest level.
    const level = thinking ?? "off";
    const api = resolveBedrockShapedApi(model.provider, model.baseUrl, level);
    const shaped = createBedrockRequestShapeWrapper(streamSimple, level);
    ensureCustomApiRegistered(
      api,
      (routed, context, options) => shaped({ ...routed, api: BEDROCK_CONVERSE_API } as typeof routed, context, options),
      { handsOnTo: BEDROCK_CONVERSE_API },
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
