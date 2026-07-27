import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { describeFailoverError, isFailoverError } from "../agents/failover-error.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import type { OpenClawConfig } from "../config/config.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProviderEnvVars } from "../secrets/provider-env-vars.js";
import {
  findImageGenerationCapabilityIssue,
  type ImageGenerationRequestShape,
} from "./capabilities.js";
import { getImageGenerationProvider, listImageGenerationProviders } from "./provider-registry.js";
import type {
  GeneratedImageAsset,
  ImageGenerationResolution,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "./types.js";

const log = createSubsystemLogger("image-generation");

export type GenerateImageParams = {
  cfg: OpenClawConfig;
  prompt: string;
  agentDir?: string;
  authStore?: AuthProfileStore;
  modelOverride?: string;
  /**
   * When a `modelOverride` is pinned and this is falsy (the default), that model
   * is the ONLY candidate: if it is unavailable/broken the failure is reported
   * rather than silently swapped for the configured default chain. Set true to
   * allow falling back to the configured primary + fallback models.
   */
  allowFallback?: boolean;
  count?: number;
  size?: string;
  aspectRatio?: string;
  resolution?: ImageGenerationResolution;
  /**
   * True when `resolution` was inferred from reference images rather than
   * requested by the caller. Inferred resolution is still passed to providers
   * that use it, but it must NOT capability-filter candidates -- a provider
   * without resolution support stays eligible for a request the caller never
   * constrained.
   */
  resolutionInferred?: boolean;
  inputImages?: ImageGenerationSourceImage[];
};

export type GenerateImageRuntimeResult = {
  images: GeneratedImageAsset[];
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  metadata?: Record<string, unknown>;
};

function parseModelRef(raw: string | undefined): { provider: string; model: string } | null {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return null;
  }
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    return null;
  }
  return {
    provider: trimmed.slice(0, slashIndex).trim(),
    model: trimmed.slice(slashIndex + 1).trim(),
  };
}

export type ImageGenerationExcludedCandidate = {
  provider: string;
  model: string;
  reason: "unsupported-params" | "unknown-provider";
  detail: string;
};

export type ImageGenerationSelectionPlan = {
  /** Ordered candidates generateImage will attempt. */
  candidates: Array<{ provider: string; model: string }>;
  /** Candidates dropped during planning, with the user-facing reason. */
  excluded: ImageGenerationExcludedCandidate[];
  /** True when a caller-pinned model without allowFallback is the only candidate. */
  pinned: boolean;
  /** Registered provider ids with some static credential (env/config/profile). */
  connectedProviders: string[];
};

/**
 * Providers tried first when extending beyond the configured chain, matching
 * the tool's historical inference preference.
 */
const FALLBACK_PROVIDER_PREFERENCE = ["openai", "google"];

/**
 * Resolves the ordered candidate chain for a generation request. Shared by
 * generateImage and the image_generate tool's pre-flight checks so the
 * provider the tool validates against is a provider the runtime will attempt.
 *
 * Non-pinned requests get two fixes over the raw configured chain:
 * - Capability filtering: a provider that cannot honor the requested
 *   size/aspectRatio/resolution/edit shape is excluded instead of silently
 *   generating with the wrong geometry (openai ignores aspectRatio, for
 *   example).
 * - Connected-provider extension: when NO surviving configured-chain candidate
 *   has a static credential, the default model of every registered provider
 *   with one is appended. This rescues a configured-but-unkeyed default
 *   (openai pinned in config while only google has a key). A keyed, capable
 *   configured chain is NOT extended, so its failure semantics are unchanged:
 *   a refusal or rate-limit on the operator's chosen provider surfaces instead
 *   of the prompt being silently re-submitted to a provider they never listed.
 *
 * connectedProviders covers registered providers plus any custom
 * (config-synthesized) connection referenced by the chain that has a
 * credential -- a keyed custom-only instance must never be reported as "no
 * provider has a key".
 *
 * A caller-PINNED model without allowFallback stays the ONLY candidate,
 * unfiltered: if it is unkeyed/unavailable/broken the failure surfaces to the
 * agent (so it -- and the user -- learn the chosen model didn't work) instead
 * of being silently swapped. allowFallback re-enables the chain.
 */
export function resolveImageGenerationSelectionPlan(params: {
  cfg: OpenClawConfig;
  agentDir?: string;
  modelOverride?: string;
  allowFallback?: boolean;
  request?: ImageGenerationRequestShape;
}): ImageGenerationSelectionPlan {
  const registered = listImageGenerationProviders(params.cfg);
  const registeredIds = new Set(registered.map((provider) => provider.id));
  const connectedProviders = registered
    .filter((provider) =>
      hasStaticProviderAuth({
        provider: provider.id,
        cfg: params.cfg,
        agentDir: params.agentDir,
      }),
    )
    .map((provider) => provider.id);
  const connectedSet = new Set(connectedProviders);

  const pinnedRef = parseModelRef(params.modelOverride);
  if (pinnedRef && !params.allowFallback) {
    return { candidates: [pinnedRef], excluded: [], pinned: true, connectedProviders };
  }

  const candidates: Array<{ provider: string; model: string }> = [];
  const excluded: ImageGenerationExcludedCandidate[] = [];
  const seen = new Set<string>();
  let chainHasConnectedCandidate = false;

  const addAndAssess = (raw: string | undefined, source: "chain" | "extension") => {
    const parsed = parseModelRef(raw);
    if (!parsed) {
      return;
    }
    // Dedup on the NORMALIZED provider id so a user-typed "OpenAI/gpt-image-1"
    // config ref collapses with the canonical extension entry instead of the
    // same model being attempted twice.
    const key = `${normalizeProviderId(parsed.provider) ?? parsed.provider}/${parsed.model}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);

    const provider = getImageGenerationProvider(parsed.provider, params.cfg);
    if (!provider) {
      excluded.push({
        provider: normalizeProviderId(parsed.provider) || parsed.provider,
        model: parsed.model,
        reason: "unknown-provider",
        detail: `No image-generation provider registered for ${parsed.provider}`,
      });
      return;
    }
    // A custom (config-synthesized) connection with a credential counts as
    // connected. Without this, a keyed custom-only instance whose candidate is
    // capability-excluded would be misreported as "no provider has a key".
    if (
      !registeredIds.has(provider.id) &&
      !connectedSet.has(provider.id) &&
      hasStaticProviderAuth({ provider: provider.id, cfg: params.cfg, agentDir: params.agentDir })
    ) {
      connectedSet.add(provider.id);
      connectedProviders.push(provider.id);
    }
    if (params.request) {
      const issue = findImageGenerationCapabilityIssue(provider, params.request);
      if (issue) {
        excluded.push({
          provider: provider.id,
          model: parsed.model,
          reason: "unsupported-params",
          detail: issue,
        });
        return;
      }
    }
    candidates.push(parsed);
    if (source === "chain" && connectedSet.has(provider.id)) {
      chainHasConnectedCandidate = true;
    }
  };

  addAndAssess(params.modelOverride, "chain");
  addAndAssess(
    resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.imageGenerationModel),
    "chain",
  );
  for (const fallback of resolveAgentModelFallbackValues(
    params.cfg.agents?.defaults?.imageGenerationModel,
  )) {
    addAndAssess(fallback, "chain");
  }

  if (!chainHasConnectedCandidate) {
    const seenProviders = new Set<string>();
    for (const providerId of [
      ...FALLBACK_PROVIDER_PREFERENCE,
      ...registered.map((provider) => provider.id),
    ]) {
      if (seenProviders.has(providerId)) {
        continue;
      }
      seenProviders.add(providerId);
      if (!connectedSet.has(providerId)) {
        continue;
      }
      const provider = registered.find((entry) => entry.id === providerId);
      const defaultModel = provider?.defaultModel?.trim();
      if (!defaultModel) {
        continue;
      }
      addAndAssess(`${providerId}/${defaultModel}`, "extension");
    }
  }

  return { candidates, excluded, pinned: false, connectedProviders };
}

function throwImageGenerationFailure(params: {
  attempts: FallbackAttempt[];
  lastError: unknown;
}): never {
  if (params.attempts.length <= 1 && params.lastError) {
    throw params.lastError;
  }
  const summary =
    params.attempts.length > 0
      ? params.attempts
          .map((attempt) => `${attempt.provider}/${attempt.model}: ${attempt.error}`)
          .join(" | ")
      : "unknown";
  throw new Error(`All image generation models failed (${params.attempts.length}): ${summary}`, {
    cause: params.lastError instanceof Error ? params.lastError : undefined,
  });
}

function buildNoImageGenerationModelConfiguredMessage(cfg: OpenClawConfig): string {
  const providers = listImageGenerationProviders(cfg);
  const sampleModel =
    providers.find((provider) => provider.defaultModel) ??
    ({ id: "google", defaultModel: "gemini-3-pro-image" } as const);
  const authHints = providers
    .flatMap((provider) => {
      const envVars = getProviderEnvVars(provider.id);
      if (envVars.length === 0) {
        return [];
      }
      return [`${provider.id}: ${envVars.join(" / ")}`];
    })
    .slice(0, 3);
  return [
    `No image-generation model configured. Set agents.defaults.imageGenerationModel.primary to a provider/model like "${sampleModel.id}/${sampleModel.defaultModel}".`,
    authHints.length > 0
      ? `If you want a specific provider, also configure that provider's auth/API key first (${authHints.join("; ")}).`
      : "If you want a specific provider, also configure that provider's auth/API key first.",
  ].join(" ");
}

export function listRuntimeImageGenerationProviders(params?: { config?: OpenClawConfig }) {
  return listImageGenerationProviders(params?.config);
}

/**
 * Explains an empty candidate plan. Credential problems lead: a caller must
 * never have to fix a parameter to discover a missing key, so the parameter
 * angle is only raised when at least one provider is actually connected.
 */
function buildEmptySelectionPlanMessage(params: {
  cfg: OpenClawConfig;
  plan: ImageGenerationSelectionPlan;
}): string {
  const { plan } = params;
  if (plan.excluded.length === 0) {
    return buildNoImageGenerationModelConfiguredMessage(params.cfg);
  }
  const paramIssues = plan.excluded.filter((entry) => entry.reason === "unsupported-params");
  if (paramIssues.length > 0 && plan.connectedProviders.length > 0) {
    const connected = new Set(plan.connectedProviders);
    const lead = paramIssues.find((entry) => connected.has(entry.provider)) ?? paramIssues[0];
    const others = paramIssues
      .filter((entry) => entry !== lead)
      .map((entry) => entry.detail)
      .slice(0, 3);
    return [
      lead?.detail ?? "No connected image provider supports the requested parameters.",
      ...(others.length > 0 ? [`Also excluded: ${others.join(" | ")}`] : []),
      "Adjust the request parameters or connect a provider that supports them.",
    ].join(" ");
  }
  const unknown = plan.excluded
    .filter((entry) => entry.reason === "unknown-provider")
    .map((entry) => entry.provider);
  const authHints = listImageGenerationProviders(params.cfg)
    .flatMap((provider) => {
      const envVars = getProviderEnvVars(provider.id);
      return envVars.length > 0 ? [`${provider.id}: ${envVars.join(" / ")}`] : [];
    })
    .slice(0, 4);
  return [
    "No image-generation provider has a usable API key for this request.",
    ...(unknown.length > 0
      ? [`Unregistered providers in the configured chain: ${unknown.join(", ")}.`]
      : []),
    `Connect a provider with the \`providers\` tool${authHints.length > 0 ? ` or set a key (${authHints.join("; ")})` : ""}.`,
  ].join(" ");
}

export async function generateImage(
  params: GenerateImageParams,
): Promise<GenerateImageRuntimeResult> {
  const request: ImageGenerationRequestShape = {
    count: params.count ?? 1,
    inputImageCount: params.inputImages?.length ?? 0,
    ...(params.size ? { size: params.size } : {}),
    ...(params.aspectRatio ? { aspectRatio: params.aspectRatio } : {}),
    ...(params.resolution && !params.resolutionInferred ? { resolution: params.resolution } : {}),
  };
  const plan = resolveImageGenerationSelectionPlan({
    cfg: params.cfg,
    agentDir: params.agentDir,
    modelOverride: params.modelOverride,
    allowFallback: params.allowFallback,
    request,
  });
  const candidates = plan.candidates;
  if (candidates.length === 0) {
    throw new Error(buildEmptySelectionPlanMessage({ cfg: params.cfg, plan }));
  }

  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;

  for (const candidate of candidates) {
    const provider = getImageGenerationProvider(candidate.provider, params.cfg);
    if (!provider) {
      const error = `No image-generation provider registered for ${candidate.provider}`;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error,
      });
      lastError = new Error(error);
      continue;
    }

    try {
      const result: ImageGenerationResult = await provider.generateImage({
        provider: candidate.provider,
        model: candidate.model,
        prompt: params.prompt,
        cfg: params.cfg,
        agentDir: params.agentDir,
        authStore: params.authStore,
        count: params.count,
        size: params.size,
        aspectRatio: params.aspectRatio,
        resolution: params.resolution,
        inputImages: params.inputImages,
      });
      if (!Array.isArray(result.images) || result.images.length === 0) {
        throw new Error("Image generation provider returned no images.");
      }
      return {
        images: result.images,
        provider: candidate.provider,
        model: result.model ?? candidate.model,
        attempts,
        metadata: result.metadata,
      };
    } catch (err) {
      lastError = err;
      const described = isFailoverError(err) ? describeFailoverError(err) : undefined;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: described?.message ?? (err instanceof Error ? err.message : String(err)),
        reason: described?.reason,
        status: described?.status,
        code: described?.code,
      });
      log.debug(`image-generation candidate failed: ${candidate.provider}/${candidate.model}`);
    }
  }

  throwImageGenerationFailure({ attempts, lastError });
}
