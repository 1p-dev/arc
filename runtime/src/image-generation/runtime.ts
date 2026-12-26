import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { describeFailoverError, isFailoverError } from "../agents/failover-error.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import { modelKey } from "../agents/model-key.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { describeAccessRefusal, describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  accountUseRefusalOfReason,
  isProviderSwitchedOff,
  providerAccessStatus,
  type ProviderAccessReason,
  resolveProviderAccess,
  rowUse,
} from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import { describeKindDrop, isTurnedOff, turnedOffRefusal, type KindOrder } from "../agents/routing/kind-resolver.js";
import { productionKindSources } from "../agents/routing/kind-sources.js";
import { curatedImageGenerationChain, curatedImageModelIdsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { accessDeps, imageGenerationProviderAccess, isImageGenerationProviderConnected } from "./access.js";
import {
  findImageGenerationCapabilityIssue,
  type ImageGenerationRequestShape,
  resolveServableImageGenerationResolution,
} from "./capabilities.js";
import { imageGenerationKindOrder, type ImageKindDeps } from "./image-kind.js";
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

export { imageGenerationProviderAccess, isImageGenerationProviderConnected };

/**
 * The connection an adapter is called with, or the sentence a candidate fails
 * with when its connection cannot serve: the seam's reason as plain words with
 * the Accounts page, never a throw.
 */
async function resolveAdapterConnection(params: {
  provider: ImageGenerationProvider;
  cfg: PlayerOneConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  /** The call named the model: an account kept out of making images may serve it. */
  onPurpose: boolean;
  /** The operator allowed the model, which the list chose: a kept-out account serves it only if it cannot bill. */
  allowed?: boolean;
  /** Model id on `provider` for per-model owner billing resolution. */
  modelId?: string;
}): Promise<{ ok: true; connection?: ImageGenerationConnection } | { ok: false; error: string }> {
  if ((params.provider.auth ?? "connection") !== "connection") {
    // An adapter on a sign-in or on no credential takes no key from the seam, but the provider's switch holds for it,
    // for a model named on purpose as for one the list picks.
    return isProviderSwitchedOff(params.provider.id, accessDeps(params.authStore))
      ? { ok: false, error: describeConnectionUnavailable(params.provider.id, "switched-off") }
      : { ok: true };
  }
  // The account is chosen for making images: a key kept out of the kind never serves a row the list chose by itself.
  const access = await resolveProviderAccess(
    {
      provider: params.provider.id,
      cfg: params.cfg,
      agentDir: params.agentDir,
      ...rowUse("image-generation", { named: params.onPurpose, allowed: params.allowed, modelId: params.modelId }),
    },
    accessDeps(params.authStore),
  );
  if (!access.ok) {
    return { ok: false, error: describeAccessRefusal(access) };
  }
  if ((access.wireModelId || access.fetch) && !params.provider.supportsVirtualTransport) {
    return { ok: false, error: describeConnectionUnavailable(access.provider, "unavailable") };
  }
  return {
    ok: true,
    connection: {
      apiKey: access.apiKey, // secret-scan-ok: the connection's key passed on
      ...(access.baseUrl ? { baseUrl: access.baseUrl } : {}),
      ...(access.wireModelId ? { wireModelId: access.wireModelId } : {}),
      ...(access.fetch ? { fetch: access.fetch } : {}),
    },
  };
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
  /** What the lists read besides the providers; tests hand these in. */
  kind?: ImageKindDeps;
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
  /** What the Image Models lists keep out of the order, in a sentence each: its provider cannot serve, the model is ignored, or it is not routable. */
  keptOut?: string[];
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
 * Non-pinned requests are the caller's model (when it names one) and then the
 * Image Models routable list in its order (image-kind.ts), the one order for
 * the kind: the first row that can serve, and the next when it cannot. A row
 * the list keeps out (its provider is off or not connected, the model is
 * ignored, its account or the model is not routable) is not a candidate.
 * Capability filtering: a provider that cannot honor the requested
 * size/aspectRatio/resolution/edit shape is excluded instead of silently
 * generating with the wrong geometry (openai ignores aspectRatio, for
 * example).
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
  /** What the lists read besides the providers; tests hand these in. */
  kind?: ImageKindDeps;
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
  let chosenSurvives = false;

  let blockedSelection: ImageGenerationExcludedCandidate | undefined;

  // The caller's override leads, then the Image Models routable list in its order: the one order, and the failover.
  // A row the operator placed in that list is a CHOICE, as the override is; a row sitting there by the catalogue's
  // default is our own suggestion. Only a choice can block (below).
  const order = imageGenerationKindOrder({
    cfg: params.cfg,
    agentDir: params.agentDir,
    authStore: params.authStore,
    ...params.kind,
  });
  logKindRouteDecision("image-generation", order);
  const placed = new Set(order.routable.filter((state) => state.placed).map((state) => state.row.key));
  const addAndAssess = (raw: string | undefined, source: "chain" | "extension") => {
    const parsed = parseModelRef(raw);
    if (!parsed) {
      return;
    }
    // Dedup on the NORMALIZED provider id so a user-typed "OpenAI/<model>"
    // override collapses with the canonical row instead of the same model
    // being attempted twice.
    const provider = getImageGenerationProvider(parsed.provider, params.cfg);
    // The adapter's own id, so an alias spelling and the canonical one are the same row.
    const key = `${provider?.id ?? normalizeProviderId(parsed.provider) ?? parsed.provider}/${parsed.model}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);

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
        // Any CHOSEN model -- the caller's override or a row the operator placed. A default row is our own
        // suggestion, so dropping one of those is not a thwarted choice and must not block.
        if (source === "chain") {
          blockedSelection ??= entry;
        }
        return;
      }
    }
    candidates.push(parsed);
    if (source === "chain" && connectedSet.has(provider.id)) {
      chosenSurvives = true;
    }
  };

  addAndAssess(params.modelOverride, "chain");
  for (const row of order.candidates) {
    addAndAssess(row.key, placed.has(row.key) ? "chain" : "extension");
  }

  // A CHOSEN image model is a choice, not a hint. When every chosen model is
  // dropped purely because it cannot honour the requested geometry, do NOT quietly
  // run on a row the operator never placed: that spends a different account on a
  // different model and the caller is never told. Fail instead, so the agent can
  // decide -- drop the aspectRatio/size and retry, or pin another model on purpose,
  // or ask the user which they would rather have.
  //
  // "Chosen" means the caller's override or anything the operator placed in the list. The
  // default rows are our OWN suggestions, so a capability-excluded one does not block. This also never
  // touches runtime failures such as a dead key or a provider outage: those happen after planning and still
  // fall through to the next row. `allowFallback` is the explicit opt-out.
  //
  // Real case (2026-08-14): an operator set a Codex image row as their image
  // model; an agent passed an aspectRatio the ChatGPT surface cannot honour, so the
  // provider was capability-excluded and the prompt silently ran on Google instead.
  // Expecting GPT and repeatedly getting Gemini is exactly the failure to prevent.
  // Gated on the chosen provider being CONNECTED. An unkeyed choice cannot serve
  // at all, so the next row still applies; this block is only for a choice that WOULD
  // work but for the parameters.
  if (blockedSelection && connectedSet.has(blockedSelection.provider) && !chosenSurvives && !params.allowFallback) {
    return { candidates: [], excluded, pinned: false, connectedProviders, blockedSelection };
  }

  return {
    candidates,
    excluded,
    pinned: false,
    connectedProviders,
    keptOut: describeKeptOut(order, { cfg: params.cfg, agentDir: params.agentDir, authStore: params.authStore }),
  };
}

/**
 * The sentence for a provider the list passed over: for one whose accounts this turn may not use (T-1207), the seam's
 * own, worded for the turn (the reason only for an outsider, the account and its switch for the operator); else the
 * reason's.
 */
function passedOverSentence(provider: string, reason: ProviderAccessReason, store: PassedOverStore): string {
  if (accountUseRefusalOfReason(reason) === undefined && reason !== "not-in-pool") {
    return describeConnectionUnavailable(provider, reason);
  }
  // Asked of the same store the list read, so the sentence names the account the list passed over.
  const status = providerAccessStatus(
    { provider, cfg: store.cfg, agentDir: store.agentDir, kind: "image-generation" },
    accessDeps(store.authStore),
  );
  return status.ok ? describeConnectionUnavailable(provider, reason) : describeAccessRefusal(status);
}

/** The store a selection plan read its accounts from. */
type PassedOverStore = { cfg?: PlayerOneConfig; agentDir?: string; authStore?: AuthProfileStore };

/** What the lists passed over, for the message that says nothing can serve: the seam's own words for a provider, then the model rows. */
function describeKeptOut(order: KindOrder, store: PassedOverStore): string[] {
  const sentences: string[] = [];
  const providers = new Set<string>();
  for (const entry of order.passedOver) {
    if (entry.drop === "provider_unavailable") {
      if (!providers.has(entry.row.provider)) {
        providers.add(entry.row.provider);
        sentences.push(passedOverSentence(entry.row.provider, entry.detail as ProviderAccessReason, store));
      }
    } else {
      sentences.push(`${entry.row.key}: ${describeKindDrop(entry)}.`);
    }
  }
  return sentences;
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
    `No image-generation model can serve. Put a model like "${sampleRef}" in the routable list on Routing & Models → Other Uses → Images.`,
    "Its provider must be connected on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool.",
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
    const keptOut = plan.keptOut ?? [];
    // Why the lists could not serve comes with the message when they hold rows the connections, the switches or the ignore keep out.
    const why = keptOut.length > 0 ? [`The Images lists keep these out: ${keptOut.slice(0, 4).join(" ")}`] : [];
    // Credential problems lead: with no provider connected, that is the thing to fix.
    return plan.connectedProviders.length === 0
      ? [
          "No image-generation provider is connected for this request.",
          "Connect one on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool.",
          ...why,
        ].join(" ")
      : [buildNoImageGenerationModelConfiguredMessage(params.cfg), ...why].join(" ");
  }
  // Say which model was chosen and what to do about it. Without this the caller
  // reads a bare capability complaint and cannot tell that the model it names is
  // the one selected for them (Admin → Image Models, or their own pin).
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
    "Connect one on the Accounts page (Admin → Accounts & Pools), or with the `providers` tool.",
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
    kind: params.kind,
  });
  const candidates = [...plan.candidates];
  if (candidates.length === 0) {
    throw new Error(buildEmptySelectionPlanMessage({ cfg: params.cfg, plan }));
  }

  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;
  const order = imageGenerationKindOrder({
    cfg: params.cfg,
    agentDir: params.agentDir,
    authStore: params.authStore,
    ...params.kind,
  });
  const chosen = chosenImageModelKeys(params, order);
  // The models the call named or the operator allowed: chosen on purpose, so an account kept out of the kind serves them.
  const onPurpose = new Set(
    [
      params.modelOverride,
      ...order.routable.filter((state) => state.decidedBy === "allowed").map((state) => state.row.key),
    ].flatMap((raw) => {
      const parsed = parseModelRef(raw);
      return parsed ? [imageModelKey(parsed)] : [];
    }),
  );
  // The model the call named is on purpose: any account may serve it. A row the operator allowed is the list's own
  // choice, and its kept-out account serves it only if it cannot bill (resolveAdapterConnection).
  const namedRef = parseModelRef(params.modelOverride);
  const namedKey = namedRef ? imageModelKey(namedRef) : undefined;
  // An ignored model is off, chosen on purpose or not, and so is one the operator turned off for making images.
  const sources = params.kind?.sources ?? productionKindSources("image-generation");
  const ignored = sources.ignored();
  const stored = sources.stored();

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

    if (ignored.has(modelKey(provider.id, candidate.model))) {
      const error = `${provider.id}/${candidate.model} is ignored on Routing & Models → Chat & Rules, so it serves nothing`;
      attempts.push({ provider: candidate.provider, model: candidate.model, error });
      lastError = new Error(error);
      continue;
    }
    if (isTurnedOff(stored, modelKey(provider.id, candidate.model))) {
      const error = turnedOffRefusal("image-generation", modelKey(provider.id, candidate.model));
      attempts.push({ provider: candidate.provider, model: candidate.model, error });
      lastError = new Error(error);
      continue;
    }

    const resolved = await resolveAdapterConnection({
      provider,
      cfg: params.cfg,
      agentDir: params.agentDir,
      authStore: params.authStore,
      onPurpose: namedKey !== undefined && namedKey === imageModelKey(candidate),
      allowed: onPurpose.has(imageModelKey(candidate)),
      modelId: candidate.model,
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
        // Named by the call: on purpose. Allowed by the operator: the adapter's own account pick (a sign-in) takes a
        // kept-out account only if it cannot bill.
        ...(namedKey !== undefined && namedKey === imageModelKey(candidate) ? { onPurpose: true } : {}),
        ...(onPurpose.has(imageModelKey(candidate)) ? { allowed: true } : {}),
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
      // image row the list would pick by itself, tried next. Only for our own suggestion. A pinned model or one the operator chose is never swapped for
      // another of the same provider; its refusal reaches the agent, or the operator's own fallbacks.
      if (!plan.pinned && isImageGenerationRefusal(err) && !chosen.has(imageModelKey(candidate))) {
        const next = nextImageRowAfterRefusal({ provider, candidate, request, candidates, index, order });
        if (next) {
          log.debug(`image-generation retrying a refused prompt on ${next.provider}/${next.model}`);
          if (next.queuedAt !== undefined) {
            candidates.splice(next.queuedAt, 1);
          }
          candidates.splice(index + 1, 0, { provider: next.provider, model: next.model });
        }
      }
    }
  }

  throwImageGenerationFailure({ attempts, lastError });
}

function imageModelKey(ref: { provider: string; model: string }): string {
  return `${normalizeProviderId(ref.provider) ?? ref.provider}/${ref.model}`;
}

/** The models the caller or the operator chose: the override and the rows the operator placed in the routable list. */
function chosenImageModelKeys(params: GenerateImageParams, order: KindOrder): Set<string> {
  const refs = [params.modelOverride, ...order.routable.filter((state) => state.placed).map((state) => state.row.key)];
  return new Set(
    refs.flatMap((raw) => {
      const parsed = parseModelRef(raw);
      return parsed ? [imageModelKey(parsed)] : [];
    }),
  );
}

/**
 * After `candidate` refused a prompt: the provider's next catalogue image row, in catalogue order, that the routable
 * list would pick by itself (above the line, able to serve) and that can serve the request. A row it holds later in
 * the walk is moved up to be tried next; one already tried is not tried again. Undefined when there is none: a row
 * below the line (offered only, blocked, or on an account kept out of making images) is never the retry's.
 */
function nextImageRowAfterRefusal(params: {
  provider: NonNullable<ReturnType<typeof getImageGenerationProvider>>;
  candidate: { provider: string; model: string };
  request?: ImageGenerationRequestShape;
  candidates: ReadonlyArray<{ provider: string; model: string }>;
  /** Where the walk is: rows at or before it were tried. */
  index: number;
  order: KindOrder;
}): { provider: string; model: string; queuedAt?: number } | undefined {
  const rows = curatedImageModelIdsForProvider(params.provider.id);
  const upper = new Set(params.order.candidates.map((row) => row.key));
  const queuedAt = new Map(params.candidates.map((entry, at) => [imageModelKey(entry), at] as const));
  for (const model of rows.slice(rows.indexOf(params.candidate.model) + 1)) {
    const next = { provider: params.candidate.provider, model };
    if (!upper.has(modelKey(params.provider.id, model))) {
      continue;
    }
    const at = queuedAt.get(imageModelKey(next));
    if (at !== undefined && at <= params.index) {
      continue;
    }
    if (params.request && findImageGenerationCapabilityIssue(params.provider, params.request, model)) {
      continue;
    }
    return { ...next, ...(at !== undefined ? { queuedAt: at } : {}) };
  }
  return undefined;
}
