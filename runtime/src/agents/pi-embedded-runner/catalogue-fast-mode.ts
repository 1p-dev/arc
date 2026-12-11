// Fast mode, driven by the catalogue.
//
// A curated row declares how its model goes faster (CuratedModel.fast in
// catalog/curated-models.ts); this wrapper is the one place that turns that
// declaration into a request, so adding fast mode to a model is a catalogue
// edit and nothing else. A row with no declaration is sent unchanged, and the
// effort menu hides the toggle for it, so the switch never shows where it
// cannot work.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AccountKind } from "../../canon/account-kind.js";
import { curatedFastMode } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveProviderMessagesForward } from "../../plugins/provider-runtime.js";
import { accountKindOfProfile } from "../model-billing.js";
import { streamSimple } from "../pi-api-registry.js";
import { resolveCuratedCanonicalTarget } from "../providers/discovered-model-metadata.js";
import { readStreamAuthProfileId } from "../providers/served-model-capture.js";
import { isOpenAIPublicApiBaseUrl } from "./openai-stream-wrappers.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses"]);

export type CatalogueFastModeOptions = {
  cfg?: PlayerOneConfig;
  /** Canon account kind of the serving account (`"subscription" | "api" | "included"`), when known. */
  accountKind?: AccountKind;
  /** Optional profile id to look up canon `accountKind` when not explicitly passed. */
  profileId?: string;
};

export function createCatalogueFastModeWrapper(
  baseStreamFn: StreamFn | undefined,
  enabled: boolean,
  fastOptions?: CatalogueFastModeOptions,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    if (!enabled) {
      return underlying(model, context, options);
    }
    const provider = model.provider ?? "";
    const modelId = model.id ?? "";
    const curatedTarget = resolveCuratedCanonicalTarget(provider, modelId);
    const effectiveProvider = curatedTarget?.provider ?? provider;
    const effectiveModelId = curatedTarget?.modelId ?? modelId;
    const fast = curatedFastMode(effectiveProvider, effectiveModelId);
    if (!fast) {
      return underlying(model, context, options);
    }
    switch (fast.kind) {
      case "service-tier": {
        // The tier is a Responses API field. Only the public OpenAI endpoint
        // is known to take it on the API surface (a proxy or Azure may not);
        // Codex subscriptions (direct or via a router) always speak Responses
        // under `provider: "openai-codex"`.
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
      case "model-id": {
        return underlying({ ...model, id: fast.id }, context, options);
      }
      case "speed": {
        // Anthropic's top-level `speed`. Claude subscriptions (direct or via a
        // router) answer it with a 429 "Usage credits are required for fast mode"
        // (probed 2026-11-09), which cools the account down, so fast mode is off
        // for Anthropic `"subscription"` accounts and on for Anthropic `"api"` keys.
        if (model.api !== "anthropic-messages") {
          return underlying(model, context, options);
        }
        const profileId = fastOptions?.profileId ?? readStreamAuthProfileId(options);
        const resolvedAccountKind =
          fastOptions?.accountKind ?? (profileId ? accountKindOfProfile(provider, profileId, modelId) : undefined);
        if (resolvedAccountKind === "subscription") {
          return underlying(model, context, options);
        }
        if (
          resolvedAccountKind === undefined &&
          options?.apiKey !== undefined &&
          resolveProviderMessagesForward({
            provider: effectiveProvider,
            api: model.api,
            credential: options.apiKey, // secret-scan-ok: handed to provider hook, never logged
          })?.isSignInCredential?.(options.apiKey) === true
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
