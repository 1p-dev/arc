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
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveProviderMessagesForward } from "../../plugins/provider-runtime.js";
import { streamSimple } from "../pi-api-registry.js";
import type { ResolvedRouterAccount } from "../providers/router-account-trace-check.js";
import { getDiscoveredModelMetadata, resolveEffectiveModelIdentity } from "../providers/router-feature-carry.js";
import { deriveRouterAccounts, getRouterManagementView } from "../providers/router-management-view.js";
import { readStreamAuthProfileId } from "../providers/served-model-capture.js";
import { isOpenAIPublicApiBaseUrl } from "./openai-stream-wrappers.js";
import { streamWithPayloadPatch } from "./stream-payload-utils.js";

const RESPONSES_APIS = new Set(["openai-responses", "openai-codex-responses"]);

export type CatalogueFastModeOptions = {
  cfg?: PlayerOneConfig;
  routerAccount?: ResolvedRouterAccount;
};

function routerAccountServesPlainModel(
  account: { prefix?: string; models: ReadonlyArray<{ id: string }> },
  modelId: string,
): boolean {
  const trimmed = modelId.trim();
  const prefixed = account.prefix ? `${account.prefix}/${trimmed}` : undefined;
  return account.models.some((entry) => entry.id === trimmed || (prefixed !== undefined && entry.id === prefixed));
}

/**
 * Whether a delegated Anthropic `speed: "fast"` request may hit a Claude OAuth
 * sign-in behind a router (which answers fast mode with 429 "Usage credits are
 * required for fast mode", cooling the account down).
 */
function isRouterSignInSpeedBlocked(params: {
  provider: string;
  modelId: string;
  routerAccount?: ResolvedRouterAccount;
  options: unknown;
}): boolean {
  const view = getRouterManagementView(params.provider);
  if (!view) {
    return getDiscoveredModelMetadata(params.provider, params.modelId) !== undefined;
  }
  if (params.routerAccount?.ref) {
    const account = view.accounts.find((entry) => entry.ref === params.routerAccount?.ref);
    return !account || account.signIn;
  }
  const streamProfileId = readStreamAuthProfileId(params.options);
  if (streamProfileId) {
    const derived = deriveRouterAccounts(params.provider, view).find((entry) => entry.profileId === streamProfileId);
    if (derived) {
      const account = view.accounts.find((entry) => entry.ref === derived.ref);
      return !account || account.signIn;
    }
  }
  const serving = view.accounts.filter(
    (account) => !account.disabled && routerAccountServesPlainModel(account, params.modelId),
  );
  return serving.length === 0 || serving.some((account) => account.signIn);
}

export function createCatalogueFastModeWrapper(
  baseStreamFn: StreamFn | undefined,
  enabled: boolean,
  fastOptions?: CatalogueFastModeOptions,
): StreamFn {
  const underlying = baseStreamFn ?? streamSimple;
  return (model, context, options) => {
    const provider = model.provider ?? "";
    const modelId = model.id ?? "";
    const identity = enabled ? resolveEffectiveModelIdentity({ provider, modelId, cfg: fastOptions?.cfg }) : undefined;
    const fast = identity ? curatedFastMode(identity.effectiveProvider, identity.effectiveModelId) : undefined;
    if (!fast || !identity) {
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
      case "model-id": {
        if (identity.isDelegated && getDiscoveredModelMetadata(provider, fast.id) === undefined) {
          return underlying(model, context, options);
        }
        return underlying({ ...model, id: fast.id }, context, options);
      }
      case "speed": {
        // Anthropic's top-level `speed`. The Claude sign-in answers it with a
        // 429 "Usage credits are required for fast mode" (probed 2026-11-09),
        // which would read as a rate limit and cool the account down, so a
        // sign-in turn (direct or behind a router) is sent at standard speed.
        if (
          model.api !== "anthropic-messages" ||
          (identity.isDelegated &&
            isRouterSignInSpeedBlocked({
              provider,
              modelId,
              routerAccount: fastOptions?.routerAccount,
              options,
            })) ||
          (options?.apiKey !== undefined &&
            resolveProviderMessagesForward({
              provider: identity.effectiveProvider,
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
