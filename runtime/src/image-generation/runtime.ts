import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { describeFailoverError, isFailoverError } from "../agents/failover-error.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  type ProviderAccessDeps,
  type ProviderAccessReason,
  productionProviderAccessDeps,
  providerAccessDepsForStore,
  providerAccessStatus,
  resolveProviderAccess,
} from "../agents/providers/provider-access.js";
import { curatedImageGenerationChain, curatedImageModelIdsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  findImageGenerationCapabilityIssue,
  type ImageGenerationRequestShape,
  resolveServableImageGenerationResolution,
} from "./capabilities.js";
import { getImageGenerationProvider, listImageGenerationProviders } from "./provider-registry.js";
import { isImageGenerationRefusal } from "./refusal.js";
import type {
  GeneratedImageAsset,
  ImageGenerationConnection,
  ImageGenerationProvider,
  ImageGenerationResolution,
  ImageGenerationResult,
  ImageGenerationSourceImage,
} from "./types.js";

const log = createSubsystemLogger("image-generation");

/** The seam's readers: over the store a caller handed in, else the agent's own. */
function accessDeps(authStore: AuthProfileStore | undefined): ProviderAccessDeps {
  return authStore ? providerAccessDepsForStore(authStore) : productionProviderAccessDeps;
}

type ImageGenerationAccessParams = {
  provider: ImageGenerationProvider;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
};

/**
 * Whether an image adapter can be called now, and why not. One that runs on
 * its provider's connection (the default, types.ts `ImageGenerationAuth`) asks
 * the provider access seam, which reads the connection and nothing else, so a
 * provider with only an environment key or an inline config key is not
 * connected (plan one-provider-connection, phase 5), and the reason is the
 * seam's. A sign-in adapter (ChatGPT's Codex images) and the keyless test
 * harness keep chat's own account check, and with no account are
 * `not-connected`. The re-add check names the reason
 * (image-generation/default-access.ts).
 */
export function imageGenerationProviderAccess(
  params: ImageGenerationAccessParams,
): { ok: true } | { ok: false; reason: ProviderAccessReason } {
  if ((params.provider.auth ?? "connection") === "connection") {
    const status = providerAccessStatus(
      { provider: params.provider.id, cfg: params.cfg, agentDir: params.agentDir },
      accessDeps(params.authStore),
    );
    return status.ok ? { ok: true } : { ok: false, reason: status.reason };
  }
  return hasStaticProviderAuth({ provider: params.provider.id, cfg: params.cfg, agentDir: params.agentDir })
    ? { ok: true }
    : { ok: false, reason: "not-connected" };
}

/** Whether an image adapter can be called now (`imageGenerationProviderAccess`). */
export function isImageGenerationProviderConnected(params: ImageGenerationAccessParams): boolean {
  return imageGenerationProviderAccess(params).ok;
}

/**
 * The connection an adapter is called with, or the sentence a candidate fails
 * with when its connection cannot serve: the seam's reason as plain words with
 * the Providers page, never a throw.
 */
async function resolveAdapterConnection(params: {
  provider: ImageGenerationProvider;
  cfg: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
}): Promise<{ ok: true; connection?: ImageGenerationConnection } | { ok: false; error: string }> {
  if ((params.provider.auth ?? "connection") !== "connection") {
    return { ok: true };
  }
  const access = await resolveProviderAccess(
    { provider: params.provider.id, cfg: params.cfg, agentDir: params.agentDir },
    accessDeps(params.authStore),
  );
  if (!access.ok) {
    return { ok: false, error: describeConnectionUnavailable(access.provider, access.reason) };
  }
  return { ok: true, connection: { apiKey: access.apiKey, ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}) } }; // secret-scan-ok: the connection's key passed on
}

export type GenerateImageParams = {
  cfg: PlayerOneConfig;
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
  /** The serving provider's notice about these images, passed through unchanged. */
  notice?: string;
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
  /** Registered provider ids whose adapter can be called now (`isImageGenerationProviderConnected`). */
  connectedProviders: string[];
  /**
   * Set when a CHOSEN model (caller override, configured default, or configured
   * fallback) was dropped on capability grounds and nothing else chosen could
   * replace it. The plan is then deliberately empty rather than extended to some
   * other connected provider -- see the note in
   * resolveImageGenerationSelectionPlan.
   */
  blockedSelection?: ImageGenerationExcludedCandidate;
};

// Provider priority is NOT defined here. It is derived from the curated
// catalogue via curatedImageGenerationChain() -- see the note on that helper.
// A hardcoded ["openai", "google"] preference lived here until 2026-08-14 and
// silently outranked every other connected provider, including plan-billed
// ones, with no way to steer it from the catalogue.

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
  cfg: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  modelOverride?: string;
  allowFallback?: boolean;
  request?: ImageGenerationRequestShape;
}): ImageGenerationSelectionPlan {
  const registered = listImageGenerationProviders(params.cfg);
  const registeredIds = new Set(registered.map((provider) => provider.id));
  const connected = (provider: ImageGenerationProvider) =>
    isImageGenerationProviderConnected({
      provider,
      cfg: params.cfg,
      agentDir: params.agentDir,
      authStore: params.authStore,
    });
  const connectedProviders = registered.filter(connected).map((provider) => provider.id);
  const connectedSet = new Set(connectedProviders);

  const pinnedRef = parseModelRef(params.modelOverride);
  if (pinnedRef && !params.allowFallback) {
    return { candidates: [pinnedRef], excluded: [], pinned: true, connectedProviders };
  }

  const candidates: Array<{ provider: string; model: string }> = [];
  const excluded: ImageGenerationExcludedCandidate[] = [];
  const seen = new Set<string>();
  let chainHasConnectedCandidate = false;

  let blockedSelection: ImageGenerationExcludedCandidate | undefined;

  const addAndAssess = (raw: string | undefined, source: "chain" | "extension") => {
    const parsed = parseModelRef(raw);
    if (!parsed) {
      return;
    }
    // Dedup on the NORMALIZED provider id so a user-typed "OpenAI/<model>"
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
    if (!registeredIds.has(provider.id) && !connectedSet.has(provider.id) && connected(provider)) {
      connectedSet.add(provider.id);
      connectedProviders.push(provider.id);
    }
    if (params.request) {
      const issue = findImageGenerationCapabilityIssue(provider, params.request, parsed.model);
      if (issue) {
        const entry: ImageGenerationExcludedCandidate = {
          provider: provider.id,
          model: parsed.model,
          reason: "unsupported-params",
          detail: issue,
        };
        excluded.push(entry);
        // Any CHOSEN model -- the caller's override, the configured default, or a
        // configured fallback. An extension candidate is our own suggestion, so
        // dropping one of those is not a thwarted choice and must not block.
        if (source === "chain") {
          blockedSelection ??= entry;
        }
        return;
      }
    }
    candidates.push(parsed);
    if (source === "chain" && connectedSet.has(provider.id)) {
      chainHasConnectedCandidate = true;
    }
  };

  addAndAssess(params.modelOverride, "chain");
  addAndAssess(resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.imageGenerationModel), "chain");
  for (const fallback of resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.imageGenerationModel)) {
    addAndAssess(fallback, "chain");
  }

  // A CHOSEN image model is a choice, not a hint. When every chosen model is
  // dropped purely because it cannot honour the requested geometry, do NOT quietly
  // extend to some other connected provider: that spends a different account on a
  // different model and the caller is never told. Fail instead, so the agent can
  // decide -- drop the aspectRatio/size and retry, or pin another model on purpose,
  // or ask the user which they would rather have.
  //
  // "Chosen" means the caller's override or anything the operator configured. Our
  // OWN extension suggestions are not choices, so a capability-excluded suggestion
  // does not block. This also never touches runtime failures such as a dead key or
  // a provider outage: those happen after planning and still fall through.
  // `allowFallback` is the explicit opt-out.
  //
  // Real case (2026-08-14): an operator set a Codex image row as their image
  // model; an agent passed an aspectRatio the ChatGPT surface cannot honour, so the
  // provider was capability-excluded and the prompt silently ran on Google instead.
  // Expecting GPT and repeatedly getting Gemini is exactly the failure to prevent.
  // Gated on the chosen provider being CONNECTED. An unkeyed choice cannot serve
  // at all, so the long-standing rescue still applies there (a configured-but-
  // unkeyed default routes to a connected provider rather than dead-ending); this
  // block is only for a choice that WOULD work but for the parameters.
  if (
    blockedSelection &&
    connectedSet.has(blockedSelection.provider) &&
    candidates.length === 0 &&
    !params.allowFallback
  ) {
    return { candidates: [], excluded, pinned: false, connectedProviders, blockedSelection };
  }

  if (!chainHasConnectedCandidate) {
    const seenProviders = new Set<string>();
    // Curated providers first, in catalogue order, each with the model the
    // catalogue says it leads with.
    for (const ref of curatedImageGenerationChain()) {
      const providerId = ref.slice(0, ref.indexOf("/"));
      if (seenProviders.has(providerId) || !connectedSet.has(providerId)) {
        continue;
      }
      seenProviders.add(providerId);
      addAndAssess(ref, "extension");
    }
    // Then any connected provider the catalogue does not describe -- fal is
    // image-only with no curated rows, and custom OpenAI-compatible connections
    // are discovered, not curated. Their adapter's own defaultModel is the only
    // model identity available, so it stays the fallback for THEM alone.
    for (const provider of registered) {
      if (seenProviders.has(provider.id) || !connectedSet.has(provider.id)) {
        continue;
      }
      seenProviders.add(provider.id);
      const defaultModel = provider.defaultModel?.trim();
      if (!defaultModel) {
        continue;
      }
      addAndAssess(`${provider.id}/${defaultModel}`, "extension");
    }
  }

  return { candidates, excluded, pinned: false, connectedProviders };
}

function throwImageGenerationFailure(params: { attempts: FallbackAttempt[]; lastError: unknown }): never {
  if (params.attempts.length <= 1 && params.lastError) {
    throw params.lastError;
  }
  const summary =
    params.attempts.length > 0
      ? params.attempts.map((attempt) => `${attempt.provider}/${attempt.model}: ${attempt.error}`).join(" | ")
      : "unknown";
  throw new Error(`All image generation models failed (${params.attempts.length}): ${summary}`, {
    cause: params.lastError instanceof Error ? params.lastError : undefined,
  });
}

function buildNoImageGenerationModelConfiguredMessage(cfg: PlayerOneConfig): string {
  const providers = listImageGenerationProviders(cfg);
  const registered = providers.find((provider) => provider.defaultModel);
  // The example is a real ref: a registered provider's own default, else the
  // catalogue's first image-generation row, else a placeholder.
  const sampleRef = registered?.defaultModel
    ? `${registered.id}/${registered.defaultModel}`
    : (curatedImageGenerationChain()[0] ?? "<provider>/<model>");
  return [
    `No image-generation model configured. Set agents.defaults.imageGenerationModel.primary to a provider/model like "${sampleRef}".`,
    "The provider it names must be connected on the Providers page (Settings, Providers), or with the `providers` tool.",
  ].join(" ");
}

export function listRuntimeImageGenerationProviders(params?: { config?: PlayerOneConfig }) {
  return listImageGenerationProviders(params?.config);
}

/**
 * Explains an empty candidate plan. Credential problems lead: a caller must
 * never have to fix a parameter to discover a missing key, so the parameter
 * angle is only raised when at least one provider is actually connected.
 */
function buildEmptySelectionPlanMessage(params: { cfg: PlayerOneConfig; plan: ImageGenerationSelectionPlan }): string {
  const { plan } = params;
  if (plan.excluded.length === 0) {
    return buildNoImageGenerationModelConfiguredMessage(params.cfg);
  }
  // Say which model was chosen and what to do about it. Without this the caller
  // reads a bare capability complaint and cannot tell that the model it names is
  // the one selected for them (Settings -> Images, or their own pin).
  // Only when that provider is actually CONNECTED. An unkeyed selection is a
  // credential problem first: nobody should have to fix a parameter to discover
  // a missing key, so fall through to the credential wording below.
  if (plan.blockedSelection && plan.connectedProviders.includes(plan.blockedSelection.provider)) {
    const { provider, model, detail } = plan.blockedSelection;
    return [
      detail,
      `${provider}/${model} is the selected image model, so the request was NOT re-sent to a different provider.`,
      "Retry without that parameter to use it, or pin a model that supports the parameter, or ask the user which they prefer.",
    ].join(" ");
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
  const unknown = plan.excluded.filter((entry) => entry.reason === "unknown-provider").map((entry) => entry.provider);
  return [
    "No image-generation provider is connected for this request.",
    ...(unknown.length > 0 ? [`Unregistered providers in the configured chain: ${unknown.join(", ")}.`] : []),
    "Connect one on the Providers page (Settings, Providers), or with the `providers` tool.",
  ].join(" ");
}

export async function generateImage(params: GenerateImageParams): Promise<GenerateImageRuntimeResult> {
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
    authStore: params.authStore,
    modelOverride: params.modelOverride,
    allowFallback: params.allowFallback,
    request,
  });
  const candidates = [...plan.candidates];
  if (candidates.length === 0) {
    throw new Error(buildEmptySelectionPlanMessage({ cfg: params.cfg, plan }));
  }

  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;
  const chosen = chosenImageModelKeys(params);

  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index];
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

    const resolved = await resolveAdapterConnection({
      provider,
      cfg: params.cfg,
      agentDir: params.agentDir,
      authStore: params.authStore,
    });
    if (!resolved.ok) {
      attempts.push({ provider: candidate.provider, model: candidate.model, error: resolved.error });
      lastError = new Error(resolved.error);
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
        ...(resolved.connection ? { connection: resolved.connection } : {}),
        count: params.count,
        size: params.size,
        aspectRatio: params.aspectRatio,
        // An inferred resolution is dropped when THIS candidate cannot honor
        // it -- selection did not filter on it, so the serving model may not
        // support the hinted value even though the request stays servable.
        resolution: resolveServableImageGenerationResolution({
          provider,
          model: candidate.model,
          resolution: params.resolution,
          resolutionInferred: params.resolutionInferred,
          inputImageCount: params.inputImages?.length ?? 0,
        }),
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
        ...(result.notice?.trim() ? { notice: result.notice.trim() } : {}),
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
      // A model that declined the prompt is not a broken provider: the same key may draw it on the provider's next
      // image row. Only for our own suggestion. A pinned model or one the operator chose is never swapped for
      // another of the same provider; its refusal reaches the agent, or the operator's own fallbacks.
      if (!plan.pinned && isImageGenerationRefusal(err) && !chosen.has(imageModelKey(candidate))) {
        const next = nextImageRowAfterRefusal({ provider, candidate, request, candidates });
        if (next) {
          log.debug(`image-generation retrying a refused prompt on ${next.provider}/${next.model}`);
          candidates.splice(index + 1, 0, next);
        }
      }
    }
  }

  throwImageGenerationFailure({ attempts, lastError });
}

function imageModelKey(ref: { provider: string; model: string }): string {
  return `${normalizeProviderId(ref.provider) ?? ref.provider}/${ref.model}`;
}

/** The models the caller or the operator chose: the override and the configured image model and its fallbacks. */
function chosenImageModelKeys(params: GenerateImageParams): Set<string> {
  const refs = [
    params.modelOverride,
    resolveAgentModelPrimaryValue(params.cfg.agents?.defaults?.imageGenerationModel),
    ...resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.imageGenerationModel),
  ];
  return new Set(
    refs.flatMap((raw) => {
      const parsed = parseModelRef(raw);
      return parsed ? [imageModelKey(parsed)] : [];
    }),
  );
}

/**
 * After `candidate` refused a prompt: the provider's next catalogue image row, in catalogue order, that can serve the
 * request and is not already queued. Undefined when there is none.
 */
function nextImageRowAfterRefusal(params: {
  provider: NonNullable<ReturnType<typeof getImageGenerationProvider>>;
  candidate: { provider: string; model: string };
  request?: ImageGenerationRequestShape;
  candidates: ReadonlyArray<{ provider: string; model: string }>;
}): { provider: string; model: string } | undefined {
  const rows = curatedImageModelIdsForProvider(params.provider.id);
  const queued = new Set(params.candidates.map(imageModelKey));
  for (const model of rows.slice(rows.indexOf(params.candidate.model) + 1)) {
    const next = { provider: params.candidate.provider, model };
    if (queued.has(imageModelKey(next))) {
      continue;
    }
    if (params.request && findImageGenerationCapabilityIssue(params.provider, params.request, model)) {
      continue;
    }
    return next;
  }
  return undefined;
}
