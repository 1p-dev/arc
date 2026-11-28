// Fast mode, driven by the catalogue.
//
// A curated row declares how its model goes faster (CuratedModel.fast in
// catalog/curated-models.ts); this wrapper is the one place that turns that
// declaration into a request, so adding fast mode to a model is a catalogue
// edit and nothing else. A row with no declaration is sent unchanged, and the
// effort menu hides the toggle for it, so the switch never shows where it
// cannot work.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { curatedFastMode } from "../../catalog/curated-models.js";
import { resolveProviderMessagesForward } from "../../plugins/provider-runtime.js";
import { streamSimple } from "../pi-api-registry.js";
import { isOpenAIPublicApiBaseUrl } from "./openai-stream-wrappers.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses"]);

export function createCatalogueFastModeWrapper(baseStreamFn: StreamFn | undefined, enabled: boolean): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const fast = enabled ? curatedFastMode(model.provider ?? "", model.id ?? "") : undefined;
    if (!fast) {
      return underlying(model, context, options);
    }
    switch (fast.kind) {
      case "service-tier": {
        // The tier is a Responses API field. Only the public OpenAI endpoint
        // is known to take it on the API surface (a proxy or Azure may not).
        const reachable =
          RESPONSES_APIS.has(model.api) && (model.provider !== "openai" || isOpenAIPublicApiBaseUrl(model.baseUrl));
        if (!reachable) {
          return underlying(model, context, options);
        }
        return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
          // An explicit service_tier (operator params) wins.
          if (payload.service_tier === undefined) {
            payload.service_tier = fast.tier;
          }
        });
      }
      case "model-id":
        return underlying({ ...model, id: fast.id }, context, options);
      case "speed": {
        // Anthropic's top-level `speed`. The Claude sign-in answers it with a
        // 429 "Usage credits are required for fast mode" (probed 2026-11-09),
        // which would read as a rate limit and cool the account down, so a
        // sign-in turn is sent at standard speed.
        if (
          model.api !== "anthropic-messages" ||
          (options?.apiKey !== undefined &&
            resolveProviderMessagesForward({
              provider: model.provider,
              api: model.api,
              credential: options.apiKey, // secret-scan-ok: handed to provider hook, never logged
            })?.isSignInCredential?.(options.apiKey) === true)
        ) {
          return underlying(model, context, options);
        }
        return streamWithPayloadPatch(underlying, model, context, options, (payload) => {
          // An explicit speed (operator params) wins.
          if (payload.speed === undefined) {
            payload.speed = "fast";
          }
        });
      }
    }
  };
}
