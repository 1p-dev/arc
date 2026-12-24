import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { RoutableKind } from "../canon/account-routability.js";
import {
  type DisplacementError,
  explainDisplacement,
  formatSelectedModelDisplacementReason,
  type TraceStep,
} from "../canon/displacement.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import { doesReasonStopWalk, isModelRefusalReason, isPersistentProviderAuthReason } from "../canon/reason-policy.js";
import { capabilitiesDeclareNoToolUse } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { ModelCapabilityGrade } from "../config/types.models.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getGatewayDrainCause, isCommandLaneCancelled, isGatewayDrainingError } from "../process/command-queue.js";
import { holdLaneForTurn } from "../process/lane-hold.js";
import {
  candidateModelFitsThread,
  formatContextFit,
  MODEL_FIT_ESTIMATE_ERROR_BAND,
} from "../sessions/model-fit-check.js";
import { resolveThreadSize, type ThreadMeasurement } from "../sessions/thread-size.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { formatRawAssistantErrorForUi } from "../shared/assistant-error-format.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { sanitizeForLog } from "../terminal/ansi.js";
import { abortLogFields, makeAbortReason } from "./abort-reason.js";
import {
  ensureAuthProfileStore,
  everyProfileInsideProbeFloor,
  everyProfileUnderProviderStatedUsageWindow,
  getSoonestCooldownExpiry,
  getSoonestProbeFloor,
  isProfileInCooldown,
  listProfilesForProvider,
  resolveProfilesUnavailableReason,
  resolveAuthProfileOrder,
  resolveAuthProfileOrderForUse,
} from "./auth-profiles.js";
import {
  accountUseRefusalMessage,
  everyAccountOffInArc,
  firstTurnRefusalOf,
  isRouterConnectionAccount,
} from "./auth-profiles/account-use-refusal.js";
import {
  evaluateStoredCredentialEligibility,
  isManagedInfrastructureCredential,
} from "./auth-profiles/credential-state.js";
import { isProfileModelInCooldown } from "./auth-profiles/model-cooldowns.js";
import { isProfileUnavailableForModel, isVirtualConnectionUnreachable } from "./auth-profiles/order.js";
import {
  parsePinnedModelOverride,
  payerAffinityGroupKey,
  resolvePayerAffinityProfilesForSet,
} from "./auth-profiles/payer-affinity.js";
import { AccountKeptOutError, type OnlyWhenPickedRefusal, onlyWhenPickedMessage } from "./auth-profiles/routability.js";
import { withAuthProfileStoreReadScope } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { describeUnavailableAccounts } from "./auth-profiles/unavailable-accounts.js";
import { isProfileInUsageCooldown, usageAccountLabel } from "./auth-profiles/usage.js";
import { isVirtualAccountCredential } from "./auth-profiles/virtual-account-fields.js";
import { resolveContextTokensForModel } from "./context.js";
import { createProviderAccountFailureReporter } from "./cooldown/provider-account-failure.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  FailoverError,
  isFailoverError,
  isTimeoutError,
} from "./failover-error.js";
import {
  shouldAllowCooldownProbeForReason,
  shouldPreserveTransientCooldownProbeSlot,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import { fixtureProviderPassesPoolFence } from "./fixture-pool-fence.js";
import type { ModelInputType } from "./model-catalog.js";
import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  resolveCooldownWaitResetAt,
  serializeTerminalModelFailure,
  toFallbackTraceSteps,
} from "./model-fallback-failure.js";
import { logModelFallbackDecision } from "./model-fallback-observation.js";
import { passOverNotRoutableFallbacks, resolveKeysThatCouldServe } from "./model-fallback-routable.js";
import type { FallbackAttempt, ModelCandidate } from "./model-fallback.types.js";
import { modelNotOfferedText } from "./model-not-offered.js";
import {
  buildConfiguredAllowlistKeys,
  buildModelAliasIndex,
  modelKey,
  normalizeProviderId,
  normalizeProviderIdForAuth,
  normalizeModelRef,
  resolveConfiguredModelRef,
  resolveModelRefFromString,
} from "./model-selection.js";
import { noModelToRunOnFailure } from "./no-model-failure.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { isLikelyContextOverflowError } from "./pi-embedded-helpers.js";
import { isModelSwitchRequest } from "./pi-embedded-runner/run/model-switch-seam.js";
import { playerOnePlanUsedUpWhileResting } from "./player-one-plan-resting.js";
import { describeProviderNotInPool } from "./providers/provider-access-message.js";
import { providerDisplayName } from "./providers/provider-issue.js";
import { type ChatRowJudge, readChatRowJudge } from "./routing/chat-row-routability.js";
import { turnedOffRefusal } from "./routing/kind-resolver.js";
import { isTurnedOffForKind } from "./routing/kind-sources.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./routing/pool-fence-seen.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  isHardPoolFenceId,
  isPoolListFenced,
  readAccountPool,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "./routing/pools-store.js";
import {
  getPrimedCapabilities,
  getPrimedContextWindow,
  getPrimedInputModalities,
  markRouteModelUnavailable,
  resolveRoute,
} from "./routing/router.js";
import { currentTurnUseScope, effectiveTurnUseContext } from "./turn-use-scope.js";

const log = createSubsystemLogger("model-fallback");

// --- Sticky fallback promotion + dev rate-limit toggle ----------------------

// DURABLE reasons only (operator, 2026-08-20 evening): a transient fault --
// overloaded, rate limit, timeout -- must not promote the served fallback into
// the session's stored selection, because that is a pin the user did not make
// and the chat never returns to its primary on its own (live: the main chat
// fell to a Kimi fallback during an overload drill and stayed there). A transient
// fallback leaves the selection alone; the next turn re-resolves the chain.
const STICKY_FALLBACK_REASONS: ReadonlySet<string> = new Set([
  "billing",
  "auth",
  "auth_permanent",
  "suspended",
  // The most durable failure of all: the model cannot serve this account at
  // all (unknown id, or a region/account gate like xAI's grok 403). Region
  // 403s classified as "auth" (sticky) until 2026-07-10; the reclassification
  // to model_not_found silently dropped them out of promotion, leaving the
  // picker stuck on a dead model that every send re-tried (live hit on mai).
  "model_not_found",
]);

/**
 * True when an active fallback should be promoted to the session's selection:
 * the selected model's own failure (the first attempt) was a durable
 * provider-availability issue, so the model that answered should become the new
 * selection and stick. Gating on the first attempt avoids promoting on a
 * one-off/unknown blip. Structural attempt shape so both the agent-command and
 * auto-reply fallback-result types satisfy it.
 */
export function shouldPromoteFallback(
  attempts: ReadonlyArray<{ reason?: string | null; recommendationMoved?: true }>,
): boolean {
  const first = attempts.find((attempt) => attempt.recommendationMoved !== true);
  if (!first) {
    return false;
  }
  return STICKY_FALLBACK_REASONS.has((first.reason ?? "").trim());
}

/**
 * `code` stamped on the FailoverError thrown by maybeForceDevRateLimit. It
 * remains useful in diagnostics; turn continuation is decided by the runner's
 * explicit persistence signal rather than by this error code.
 */
export const DEV_FORCED_RATE_LIMIT_ERROR_CODE = "dev_forced_rate_limit";

/**
 * Developer-only toggle for testing model fallback without a live rate limit.
 * When PLAYER_ONE_DEV_RATELIMIT_MODELS is set to a comma-separated list of model
 * refs ("provider/model" or bare "model"), any attempt on a listed model throws
 * a rate-limit FailoverError immediately, before the real provider call, so the
 * fallback chain engages deterministically. Invisible to UI users; unset to
 * disable. Call this at the start of each fallback candidate run.
 */
export function maybeForceDevRateLimit(provider: string, model: string): void {
  const raw = process.env.PLAYER_ONE_DEV_RATELIMIT_MODELS?.trim();
  if (!raw) {
    return;
  }
  const forced = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (forced.has(`${provider}/${model}`) || forced.has(model)) {
    throw new FailoverError(`dev forced rate limit (PLAYER_ONE_DEV_RATELIMIT_MODELS) for ${provider}/${model}`, {
      reason: "rate_limit",
      provider,
      model,
      status: 429,
      code: DEV_FORCED_RATE_LIMIT_ERROR_CODE,
    });
  }
}

export type ModelFallbackTransition = {
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  reason: string;
  /**
   * The replacement was the OPERATOR'S own decision (they ignored the model or
   * switched its provider off), so the transition card reads as a calm
   * substitution rather than recovery from a fault (#496). Absent = fault
   * framing, which is every other cause.
   */
  cause?: "operator_intent";
  /**
   * The card's COMPLETE second line for an operator-intent displacement, owned
   * by canon `formatDisplacementDetail` (ruling 25): "You've ignored <model>" /
   * "You've switched off the provider of <model>". Capitalised, no trailing
   * stop. Absent on faults.
   */
  detail?: string;
  /**
   * The explainer (operator, 2026-08-20): the turn's decision walk in order --
   * every candidate passed over or failed, then the one serving -- and the
   * composed plain-language `why` (what happened, why, what you can do). Both
   * canon-owned (`canon/displacement.ts`); every renderer prints them verbatim.
   */
  trace?: TraceStep[];
  why?: string;
  /** WHY, as ranked rows (causes first): one per model that did not serve. */
  errors?: DisplacementError[];
  /** What you can do, derived from the real failures -- its own field so a
   * renderer never has to split the prose on a marker. */
  remedy?: string;
  /** One for the first fallback candidate, two for the next, and so on. */
  attempt: number;
};

export type ModelFallbackRunOptions = {
  allowTransientCooldownProbe?: boolean;
  /**
   * A refusal of the model alone must reach the walk, which has the provider's next model for it: at once for the
   * recommended model, so its next one answers on the connection that refused it, and for the next ones once no
   * account of the provider serves them.
   */
  onModelRefusal?: "leave" | "leave-after-accounts";
  /** Transition being attempted after the selected model failed. */
  fallbackTransition?: ModelFallbackTransition;
  /**
   * Abort signal for THIS candidate attempt (#43). The fallback loop sets a
   * per-candidate wall-clock bound on non-primary candidates and aborts via
   * this signal so a hanging fallback provider can't burn the full inner
   * timeout. The caller's run fn must forward it to the provider request
   * (merged with any user abort signal) for the bound to take effect.
   */
  signal?: AbortSignal;
  /**
   * The effort an agent's mid-turn switch set for this candidate
   * (`pi-embedded-runner/run/model-switch-seam.ts`). Callers run the
   * candidate at it instead of the level they resolved when the turn began.
   */
  thinkLevel?: ThinkLevel;
  /**
   * Hard payer-affinity allowlist for this candidate (from `@profileId` chain entries
   * or migrated router pins). Forwarded to the embedded runner as `allowedProfileIds`.
   */
  allowedProfileIds?: readonly string[];
  /**
   * Refreshed active account pool id after a mid-turn pool change + model switch
   * (T-1212). Present when `resolvePoolId` returned a different pool on
   * `ModelSwitchRequest`; callers forward it over their turn-start snapshot.
   */
  poolId?: string;
  /**
   * True when this attempt is the operator's own `<router>/<model>` pick that no synced account serves: the runner's
   * own account order admits the plain router connection for it. Never set on automatic routes, fallback hops, or
   * Auto's or an agent's pin.
   */
  operatorPickedModel?: boolean;
};

export type BeforeUndersizedCandidateParams = {
  provider: string;
  model: string;
  /** Optional hard payer-affinity allowlist for this candidate, forwarded to pre-turn compaction. */
  allowedProfileIds?: readonly string[];
  projectedInputTokens: number;
  contextWindowTokens: number;
};

export type BeforeUndersizedCandidateResult = {
  compacted: boolean;
  projectedInputTokens?: number;
};

/**
 * Preserve the caller-owned abort while adding a per-candidate fallback bound.
 * Returning either input unchanged on the common one-signal paths keeps its
 * structured abort reason intact; `AbortSignal.any` preserves the first reason
 * when both signals are present.
 */
export function combineModelFallbackAbortSignals(
  callerSignal: AbortSignal | undefined,
  candidateSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!candidateSignal) {
    return callerSignal;
  }
  if (!callerSignal) {
    return candidateSignal;
  }
  return AbortSignal.any([callerSignal, candidateSignal]);
}

/** Standalone reason lines start with a capital (operator, 2026-08-21:
 * "Should be 'Selected model ..'"). Embedded phrases keep their own case. */
function sentenceCase(text: string): string {
  return text.length > 0 ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function formatFallbackAttemptReason(attempt?: {
  error?: string;
  reason?: string;
  status?: number;
  code?: string;
}): string {
  if (!attempt) {
    return "Selected model unavailable";
  }
  const rawError = (attempt.error ?? "").replace(/\s+/g, " ").trim();
  if (rawError) {
    const error = formatRawAssistantErrorForUi(rawError)
      .replace(/^HTTP \d{3}:\s*/i, "")
      .replace(/^(["'])([\s\S]*)\1$/, "$2")
      .replace(/[.!?]+$/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (error) {
      return sentenceCase(error.length > 80 ? `${error.slice(0, 79).trimEnd()}…` : error);
    }
  }
  const reason = attempt.reason?.trim();
  if (reason) {
    return sentenceCase(reason.replace(/_/g, " "));
  }
  const code = attempt.code?.trim();
  if (code) {
    return code;
  }
  if (typeof attempt.status === "number") {
    return `HTTP ${attempt.status}`;
  }
  return "Error";
}

/**
 * Per-candidate wall-clock bound for NON-PRIMARY fallback candidates (#43).
 * Without this, a degraded provider that accepts the connection but never
 * responds burns the full inner inference timeout, and N such candidates stack
 * into the 10+ minute chat latency customers reported. The primary candidate is
 * deliberately NOT bounded here -- a legitimately slow first model must not be
 * cut off.
 *
 * OPT-IN: defaults to 0 (disabled) so the run contract is unchanged until an
 * operator enables it (PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS, e.g. 120000) on
 * an affected tenant to validate. Flip the default to a generous value (~120s)
 * in a follow-up once it's confirmed live that aborting the signal actually
 * cancels the in-flight provider request.
 */
function resolveFallbackCandidateTimeoutMs(): number {
  const raw = process.env.PLAYER_ONE_FALLBACK_CANDIDATE_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return 0;
}

type ModelFallbackRunFn<T> = (provider: string, model: string, options?: ModelFallbackRunOptions) => Promise<T>;

/**
 * Fallback abort check. Only treats explicit AbortError names as user aborts.
 * Message-based checks (e.g., "aborted") can mask timeouts and skip fallback.
 */
function isFallbackAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  if (isFailoverError(err)) {
    return false;
  }
  const name = "name" in err ? String(err.name) : "";
  return name === "AbortError";
}

function shouldRethrowAbort(err: unknown): boolean {
  return isFallbackAbortError(err) && !isTimeoutError(err);
}

function createModelCandidateCollector(
  allowlist: Set<string> | null | undefined,
  getStore?: () => AuthProfileStore | null,
): {
  candidates: ModelCandidate[];
  addExplicitCandidate: (candidate: ModelCandidate) => void;
  addAllowlistedCandidate: (candidate: ModelCandidate) => void;
} {
  const seenUnpinned = new Set<string>();
  const seenPinned = new Set<string>();
  const candidates: ModelCandidate[] = [];
  let cachedStore: AuthProfileStore | null | undefined;
  const readStore = (): AuthProfileStore | null => {
    if (cachedStore === undefined) {
      cachedStore = getStore ? getStore() : null;
    }
    return cachedStore;
  };
  const sharedRouterGroup = (ids: readonly string[]): string | undefined => {
    const store = readStore();
    let group: string | undefined;
    for (const id of ids) {
      const nextGroup = payerAffinityGroupKey(id, store);
      if (!nextGroup) {
        return undefined;
      }
      if (group === undefined) {
        group = nextGroup;
      } else if (group !== nextGroup) {
        return undefined;
      }
    }
    return group;
  };

  const addCandidate = (candidate: ModelCandidate, enforceAllowlist: boolean) => {
    if (!candidate.provider || !candidate.model) {
      return;
    }
    const key = modelKey(candidate.provider, candidate.model);
    if (enforceAllowlist && allowlist && !allowlist.has(key)) {
      return;
    }
    const allowed = candidate.allowedProfileIds?.map((id) => id.trim()).filter(Boolean);
    if (allowed && allowed.length > 0) {
      if (seenUnpinned.has(key)) {
        return;
      }
      const uniqueAllowed = [...new Set(allowed)];
      const prev = candidates[candidates.length - 1];
      if (prev?.allowedProfileIds && prev.allowedProfileIds.length > 0 && modelKey(prev.provider, prev.model) === key) {
        const prevGroup = sharedRouterGroup(prev.allowedProfileIds);
        const nextGroup = sharedRouterGroup(uniqueAllowed);
        if (prevGroup && nextGroup && prevGroup === nextGroup) {
          for (const id of uniqueAllowed) {
            if (!prev.allowedProfileIds.includes(id)) {
              prev.allowedProfileIds.push(id);
            }
          }
          seenPinned.add(`${key}\0${[...prev.allowedProfileIds].toSorted().join(",")}`);
          return;
        }
      }
      const pinnedSig = `${key}\0${[...uniqueAllowed].toSorted().join(",")}`;
      if (seenPinned.has(pinnedSig)) {
        return;
      }
      seenPinned.add(pinnedSig);
      candidates.push({
        provider: candidate.provider,
        model: candidate.model,
        allowedProfileIds: uniqueAllowed,
      });
      return;
    }
    if (seenUnpinned.has(key)) {
      return;
    }
    seenUnpinned.add(key);
    candidates.push({ provider: candidate.provider, model: candidate.model });
  };

  const addExplicitCandidate = (candidate: ModelCandidate) => {
    addCandidate(candidate, false);
  };
  const addAllowlistedCandidate = (candidate: ModelCandidate) => {
    addCandidate(candidate, true);
  };

  return { candidates, addExplicitCandidate, addAllowlistedCandidate };
}

type ModelFallbackErrorHandler = (attempt: {
  provider: string;
  model: string;
  error: unknown;
  attempt: number;
  total: number;
}) => void | Promise<void>;

type ModelFallbackRunResult<T> = {
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
};

/**
 * A hook can replace the primary provider/model inside the embedded runner
 * after the outer fallback candidate was chosen. Only quarantine the route
 * candidate when the resulting FailoverError still identifies that candidate;
 * otherwise a provider-test failure can poison an unrelated real route.
 */
export function shouldFlagRouteCandidateUnavailable(
  candidate: { provider: string; model: string },
  error: unknown,
): boolean {
  if (!isFailoverError(error)) {
    return true;
  }
  if (error.provider && error.provider.trim().toLowerCase() !== candidate.provider.trim().toLowerCase()) {
    return false;
  }
  if (error.model) {
    const failureKey = modelKey(error.provider ?? candidate.provider, error.model);
    const candidateKey = modelKey(candidate.provider, candidate.model);
    if (failureKey !== candidateKey) {
      return false;
    }
  }
  return true;
}

function buildFallbackSuccess<T>(params: {
  result: T;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
}): ModelFallbackRunResult<T> {
  return {
    result: params.result,
    provider: params.provider,
    model: params.model,
    attempts: params.attempts,
  };
}

async function runFallbackCandidate<T>(params: {
  run: ModelFallbackRunFn<T>;
  provider: string;
  model: string;
  options?: ModelFallbackRunOptions;
}): Promise<{ ok: true; result: T } | { ok: false; error: unknown }> {
  try {
    const result = params.options
      ? await params.run(params.provider, params.model, params.options)
      : await params.run(params.provider, params.model);
    return {
      ok: true,
      result,
    };
  } catch (err) {
    // Normalize abort-wrapped rate-limit errors (e.g. Google Vertex RESOURCE_EXHAUSTED)
    // so they become FailoverErrors and continue the fallback loop instead of aborting.
    const normalizedFailover = coerceToFailoverError(err, {
      provider: params.provider,
      model: params.model,
    });
    if (isCommandLaneCancelled(err) || (shouldRethrowAbort(err) && !normalizedFailover)) {
      throw err;
    }
    return { ok: false, error: normalizedFailover ?? err };
  }
}

async function runFallbackAttempt<T>(params: {
  run: ModelFallbackRunFn<T>;
  provider: string;
  model: string;
  attempts: FallbackAttempt[];
  options?: ModelFallbackRunOptions;
}): Promise<{ success: ModelFallbackRunResult<T> } | { error: unknown }> {
  const runResult = await runFallbackCandidate({
    run: params.run,
    provider: params.provider,
    model: params.model,
    options: params.options,
  });
  if (runResult.ok) {
    return {
      success: buildFallbackSuccess({
        result: runResult.result,
        provider: params.provider,
        model: params.model,
        attempts: params.attempts,
      }),
    };
  }
  return { error: runResult.error };
}

function sameModelCandidate(a: ModelCandidate, b: ModelCandidate): boolean {
  return a.provider === b.provider && a.model === b.model;
}

export function resolveSessionActiveModelCandidate(
  entry:
    | {
        modelProvider?: string;
        model?: string;
      }
    | null
    | undefined,
): ModelCandidate | undefined {
  const provider = entry?.modelProvider?.trim();
  const model = entry?.model?.trim();
  if (!provider || !model) {
    return undefined;
  }
  return normalizeModelRef(provider, model);
}

function sameActiveModelCandidate(a: ModelCandidate, b: ModelCandidate): boolean {
  const normalizedA = normalizeModelRef(a.provider, a.model);
  const normalizedB = normalizeModelRef(b.provider, b.model);
  return modelKey(normalizedA.provider, normalizedA.model) === modelKey(normalizedB.provider, normalizedB.model);
}

/**
 * Would routing here strip the tool surface the run started with?
 *
 * The catalogue declares this per model through `capabilities["tool-use"]`, so
 * a chain can drop such a candidate before burning an attempt on it. Scoped the
 * same way as the runner's own guard: only a genuine LOSS is refused, so a run
 * that wants no tools, a directly requested primary, and a chain whose primary
 * is itself tool-less all pass through untouched (old tracker #283).
 *
 * The runner keeps its guard for what the catalogue cannot see: a discovered or
 * operator-defined model arrives with `compat.supportsTools` and no row here.
 */
function candidatePreservesToolSupport(params: {
  requiresTools: boolean;
  isRequestedPrimary: boolean;
  primaryDeclaresNoToolUse: boolean;
  candidateCapabilities: Record<string, ModelCapabilityGrade> | undefined;
}): boolean {
  if (!params.requiresTools || params.isRequestedPrimary || params.primaryDeclaresNoToolUse) {
    return true;
  }
  return !capabilitiesDeclareNoToolUse(params.candidateCapabilities);
}

/**
 * Does this model's declared input list rule image input OUT?
 *
 * Only a NON-EMPTY list that omits "image" is an answer. An absent or empty
 * list is the discovered/operator-defined case, where the catalogue simply does
 * not know, and unknown must stay lenient -- the same stance unknown context
 * windows and ungraded tool support already take.
 */
function declaresNoImageInput(inputs: ModelInputType[] | undefined): boolean {
  return Array.isArray(inputs) && inputs.length > 0 && !inputs.includes("image");
}

/**
 * Can this candidate accept the image this turn carries?
 *
 * An image travels with the PERSISTED user turn, so a fallback continuation
 * resends it from history (`continueFailedTurn`) even though the runner stops
 * attaching prompt images to a text-only model. The provider then rejects the
 * whole request, which is old tracker #242: a long multimodal conversation
 * fails during fallback instead of routing to a model that can serve it.
 *
 * `input` is the same catalogue fact dispatch reads (`modelSupportsImages`), so
 * the chain's decision and the request the runner sends cannot disagree.
 *
 * Scoped exactly like the tool-support gate: only a genuine LOSS is refused, so
 * a turn with no image, a directly requested primary, and a chain whose primary
 * is itself text-only all pass through untouched.
 */
function candidateAcceptsImageInput(params: {
  requiresImageInput: boolean;
  isRequestedPrimary: boolean;
  primaryDeclaresNoImageInput: boolean;
  candidateInputs: ModelInputType[] | undefined;
}): boolean {
  if (!params.requiresImageInput || params.isRequestedPrimary || params.primaryDeclaresNoImageInput) {
    return true;
  }
  return !declaresNoImageInput(params.candidateInputs);
}

function candidateFitsFallbackAdmission(params: {
  candidate: ModelCandidate;
  activeCandidate: ModelCandidate | undefined;
  isRequestedPrimary: boolean;
  requiredTokens: number;
  /** Which model's tokenizer produced `requiredTokens`, when known. */
  measuredOn?: ThreadMeasurement["measuredOn"];
  candidateContextWindow: number | undefined;
  currentContextWindow: number | undefined;
}): boolean {
  const { requiredTokens, candidateContextWindow } = params;
  if (
    params.isRequestedPrimary &&
    params.activeCandidate &&
    sameActiveModelCandidate(params.candidate, params.activeCandidate)
  ) {
    // The selected candidate already owns this session. Its normal compaction
    // boundary belongs to the active runner, not switch/fallback admission.
    // Keep only the physical-fit guard here so a genuinely
    // over-window persisted thread can still enter D17 recovery.
    if (requiredTokens <= 0) {
      return true;
    }
    const contextWindow = candidateContextWindow ?? 0;
    return contextWindow <= 0 || requiredTokens < contextWindow;
  }
  if (params.isRequestedPrimary) {
    // The requested primary may be demoted at the window boundary only by
    // SAME-FAMILY evidence (#503): a projection counted by another tokenizer
    // family is an estimate, not evidence -- live 2026-08-20, an
    // anthropic-counted ~360k demoted a requested 372k-window codex model
    // that then served the same thread. A family-blind estimate may still
    // demote beyond the estimate error band, where no plausible tokenizer
    // disagreement accounts for the gap. Non-primary candidates keep the
    // tight cushion below: their deferral is ordering, not denial.
    const size = resolveThreadSize({
      measurement: { tokens: requiredTokens, measuredOn: params.measuredOn },
      target: { provider: params.candidate.provider, model: params.candidate.model },
    });
    if (size.kind !== "measured") {
      if (requiredTokens <= 0) {
        return true;
      }
      const contextWindow = candidateContextWindow ?? 0;
      return contextWindow <= 0 || requiredTokens < contextWindow * MODEL_FIT_ESTIMATE_ERROR_BAND;
    }
  }
  return candidateModelFitsThread({
    requiredTokens,
    candidateContextWindow,
    currentContextWindow: params.currentContextWindow,
  });
}

/**
 * Last-resort admission: does the thread physically fit this window at all?
 *
 * The estimate cushion in `candidateFitsFallbackAdmission` orders the route --
 * it defers smaller-window candidates so a comfortably fitting one runs first.
 * Once the deferred queue is reached that ordering job is done, so re-applying
 * the cushion as a hard refusal only turns "tight" into "no model at all".
 * A 198k thread on its own 200k model was rejected this way and left unsendable
 * (~198k * 1.05 exceeds 200k) even though it physically fits. Compaction still
 * runs first for anything that does not fit here.
 */
function candidatePhysicallyFits(params: {
  requiredTokens: number;
  candidateContextWindow: number | undefined;
}): boolean {
  if (params.requiredTokens <= 0) {
    return true;
  }
  const contextWindow = params.candidateContextWindow ?? 0;
  return contextWindow <= 0 || params.requiredTokens < contextWindow;
}

function buildFallbackFailureSummaryText(params: {
  attempts: FallbackAttempt[];
  candidates: ModelCandidate[];
  label: string;
  formatAttempt: (attempt: FallbackAttempt) => string;
}): string {
  const summary = params.attempts.length > 0 ? params.attempts.map(params.formatAttempt).join(" | ") : "unknown";
  return `All ${params.label} failed (${params.attempts.length || params.candidates.length}): ${summary}`;
}

function throwFallbackFailureSummary(params: {
  attempts: FallbackAttempt[];
  candidates: ModelCandidate[];
  lastError: unknown;
  label: string;
  formatAttempt: (attempt: FallbackAttempt) => string;
}): never {
  if (params.attempts.length <= 1 && params.lastError) {
    throw params.lastError;
  }
  throw new Error(buildFallbackFailureSummaryText(params), {
    cause: params.lastError instanceof Error ? params.lastError : undefined,
  });
}

function resolveAvailableProvidersOutsideChain(params: {
  cfg?: PlayerOneConfig;
  authStore: ReturnType<typeof ensureAuthProfileStore> | null;
  candidates: readonly ModelCandidate[];
  poolId?: string;
  turnContext?: TurnUseContext;
}): string[] {
  const authStore = params.authStore;
  if (!authStore) {
    return [];
  }
  const configuredProviders = new Set(params.candidates.map((candidate) => normalizeProviderId(candidate.provider)));
  const candidateProviders = new Set<string>();
  for (const credential of Object.values(authStore.profiles)) {
    const provider = normalizeProviderId(credential.provider);
    if (provider && !configuredProviders.has(provider) && !isManagedInfrastructureCredential(credential)) {
      candidateProviders.add(provider);
    }
  }
  const availableProviders: string[] = [];
  for (const provider of candidateProviders) {
    // Reuse the canonical pool-boundary account selector so hints never name accounts outside the turn's pool.
    const order = resolveAuthProfileOrder({
      cfg: params.cfg,
      store: authStore,
      provider,
      ...(params.poolId ? { poolId: params.poolId } : {}),
      routableFor: "chat",
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    const hasUsable = order.some((profileId) => {
      const credential = authStore.profiles[profileId]; // secret-scan-ok -- typed runtime value, not a literal secret
      return (
        credential !== undefined &&
        !isManagedInfrastructureCredential(credential) &&
        evaluateStoredCredentialEligibility({ credential }).eligible &&
        !isProfileInCooldown(authStore, profileId)
      );
    });
    if (hasUsable) {
      availableProviders.push(provider);
    }
  }
  return availableProviders;
}

function resolveTerminalPoolHint(params: { poolId?: string; outside: boolean }): {
  fenced: boolean;
  name?: string;
  outside?: boolean;
} {
  const fenced = isPoolListFenced(params.poolId);
  if (params.outside) {
    return { fenced, outside: true };
  }
  if (!fenced || params.poolId === UNREADABLE_ACCOUNT_POOL_ID) {
    return { fenced };
  }
  let name: string | undefined;
  try {
    name = readAccountPool(params.poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID)?.name?.trim() || undefined;
  } catch {
    name = undefined;
  }
  return { fenced: true, ...(name ? { name } : {}) };
}

function resolveImageFallbackCandidates(params: {
  cfg: PlayerOneConfig | undefined;
  /** The provider a bare id is read against; without one it resolves through the catalogue. */
  defaultProvider?: string;
  modelOverride?: string;
}): ModelCandidate[] {
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider: params.defaultProvider,
  });
  const allowlist = buildConfiguredAllowlistKeys({
    cfg: params.cfg,
    defaultProvider: params.defaultProvider,
  });
  const { candidates, addExplicitCandidate, addAllowlistedCandidate } = createModelCandidateCollector(allowlist);

  const addRaw = (raw: string, opts?: { allowlist?: boolean }) => {
    const parsed = parsePinnedModelOverride(raw ?? "");
    const resolved = resolveModelRefFromString({
      raw: parsed.model,
      defaultProvider: params.defaultProvider,
      cfg: params.cfg,
      aliasIndex,
    });
    if (!resolved) {
      return;
    }
    const candidate: ModelCandidate = parsed.profileId
      ? { ...resolved.ref, allowedProfileIds: [parsed.profileId] }
      : resolved.ref;
    if (opts?.allowlist) {
      addAllowlistedCandidate(candidate);
      return;
    }
    addExplicitCandidate(candidate);
  };

  if (params.modelOverride?.trim()) {
    addRaw(params.modelOverride);
  } else {
    const primary = resolveAgentModelPrimaryValue(params.cfg?.agents?.defaults?.imageModel);
    if (primary?.trim()) {
      addRaw(primary);
    }
  }

  const imageFallbacks = resolveAgentModelFallbackValues(params.cfg?.agents?.defaults?.imageModel);

  for (const raw of imageFallbacks) {
    // Explicitly configured image fallbacks should remain reachable even when a
    // model allowlist is present.
    addRaw(raw);
  }

  return candidates;
}

/**
 * The model the walk was asked for, as its first candidate is normalised
 * (`resolveFallbackCandidates`), or undefined when it names none: the
 * subscription step can put a subscription ahead of it, and it stays a choice
 * on purpose there.
 */
/** Auto's or an agent's pin on `<router>/<model>`, which only the operator's own pick may run. */
function routerPinNeedsOperatorRefusal(provider: string, model: string): string {
  return (
    `Model "${provider}/${model}" runs only through the router itself, and only the operator's own pick may use it: ` +
    `this chat's model was pinned by Auto or an agent. Pick the model by hand, or ask the operator to pick it. ` +
    `No other model was tried in its place.`
  );
}

function requestedCandidate(provider: string, model: string): ModelCandidate | undefined {
  const providerRaw = (provider ?? "").trim();
  const modelRaw = (model ?? "").trim();
  return providerRaw && modelRaw ? normalizeModelRef(providerRaw, modelRaw) : undefined;
}

function resolveFallbackCandidates(params: {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
  /** Optional payer-affinity allowlist for the primary candidate (from `@profileId` pin or route). */
  primaryAllowedProfileIds?: readonly string[];
  /** Optional explicit fallbacks list; when provided (even empty), replaces the fallbacks the router gives for an empty context. */
  fallbacksOverride?: string[];
  /** The one rule for a chat row, for the subscription step. */
  judge?: ChatRowJudge;
  /** The requested model is the chat's pick (a pin), not a route's row: it rotates through every account first. */
  pickedModel?: boolean;
  /** Optional agentDir for resolving virtual account router connections when merging adjacent siblings. */
  agentDir?: string;
}): ModelCandidate[] {
  // The router's default fills a half the caller left empty. With no route
  // either (no provider connected) there is no model to try, and the walk
  // refuses before any dispatch rather than inventing one.
  const primary = params.cfg ? resolveConfiguredModelRef({ cfg: params.cfg }) : undefined;
  // A bare fallback is read against the route's provider; with no route, through the catalogue.
  const defaultProvider = primary?.provider;
  const parsedPrimaryInput = parsePinnedModelOverride(params.model ?? "");
  const providerRaw = (params.provider ?? "").trim() || primary?.provider;
  const modelRaw = parsedPrimaryInput.model || primary?.model;
  if (!providerRaw || !modelRaw) {
    throw noModelToRunOnFailure(params.cfg);
  }
  const normalizedPrimary = normalizeModelRef(providerRaw, modelRaw);
  const primaryAllowed = [
    ...(params.primaryAllowedProfileIds ?? []),
    ...(parsedPrimaryInput.profileId ? [parsedPrimaryInput.profileId] : []),
  ]
    .map((id) => id.trim())
    .filter(Boolean);
  const primaryCandidate: ModelCandidate =
    primaryAllowed.length > 0
      ? { ...normalizedPrimary, allowedProfileIds: [...new Set(primaryAllowed)] }
      : normalizedPrimary;
  const configuredPrimary = primary ? normalizeModelRef(primary.provider, primary.model) : normalizedPrimary;
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg ?? {},
    defaultProvider,
  });
  const allowlist = buildConfiguredAllowlistKeys({
    cfg: params.cfg,
    defaultProvider,
  });
  const { candidates, addExplicitCandidate } = createModelCandidateCollector(allowlist, () => {
    try {
      return ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
    } catch {
      return null;
    }
  });

  addExplicitCandidate(primaryCandidate);

  const modelFallbacks = (() => {
    if (params.fallbacksOverride !== undefined) {
      return params.fallbacksOverride;
    }
    // No explicit override: the configured chain comes from the Model Router
    // (routing store). Callers normally pass the route's fallbacks; this
    // branch is the backstop for direct runWithModelFallback callers.
    const configuredFallbacks = params.cfg ? resolveRoute({ cfg: params.cfg, context: {} }).fallbacks : [];
    // When user runs a different provider than config, only use configured fallbacks
    // if the current model is already in that chain (e.g. session on first fallback).
    if (normalizedPrimary.provider !== configuredPrimary.provider) {
      const isConfiguredFallback = configuredFallbacks.some((raw) => {
        const parsed = parsePinnedModelOverride(raw ?? "");
        const resolved = resolveModelRefFromString({
          raw: parsed.model,
          defaultProvider,
          cfg: params.cfg,
          aliasIndex,
        });
        return resolved ? sameModelCandidate(resolved.ref, normalizedPrimary) : false;
      });
      return isConfiguredFallback ? configuredFallbacks : [];
    }
    // Same provider: always use full fallback chain (model version differences within provider).
    return configuredFallbacks;
  })();

  for (const raw of modelFallbacks) {
    const parsed = parsePinnedModelOverride(raw ?? "");
    const resolved = resolveModelRefFromString({
      raw: parsed.model,
      defaultProvider,
      cfg: params.cfg,
      aliasIndex,
    });
    // Player One Voice only transcribes voice: never a chat fallback (canon/player-one-voice.ts).
    if (!resolved || isVoiceOnlyProvider(resolved.ref.provider)) {
      continue;
    }
    // Fallbacks are explicit user intent; do not silently filter them by the
    // model allowlist.
    addExplicitCandidate(parsed.profileId ? { ...resolved.ref, allowedProfileIds: [parsed.profileId] } : resolved.ref);
  }

  if (params.fallbacksOverride === undefined && primary?.provider && primary.model) {
    const defaultRoute = params.cfg ? resolveRoute({ cfg: params.cfg, context: {} }) : undefined;
    const defaultPrimaryProfile =
      defaultRoute && defaultRoute.source !== "none" ? defaultRoute.primaryProfileId : undefined;
    addExplicitCandidate(
      defaultPrimaryProfile
        ? { provider: primary.provider, model: primary.model, allowedProfileIds: [defaultPrimaryProfile] }
        : { provider: primary.provider, model: primary.model },
    );
  }

  // No cross-provider model folding (D-1203): direct and `via` accounts of the same
  // canonical service rotate within the provider's active pool account order.
  return candidates;
}

const lastProbeAttempt = new Map<string, number>();
const MIN_PROBE_INTERVAL_MS = 30_000; // 30 seconds between probes per key
const PROBE_MARGIN_MS = 2 * 60 * 1000;
const PROBE_SCOPE_DELIMITER = "::";
const PROBE_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PROBE_KEYS = 256;

function resolveProbeThrottleKey(provider: string, agentDir?: string): string {
  const scope = (agentDir ?? "").trim();
  return scope ? `${scope}${PROBE_SCOPE_DELIMITER}${provider}` : provider;
}

function pruneProbeState(now: number): void {
  for (const [key, ts] of lastProbeAttempt) {
    if (!Number.isFinite(ts) || ts <= 0 || now - ts > PROBE_STATE_TTL_MS) {
      lastProbeAttempt.delete(key);
    }
  }
}

function enforceProbeStateCap(): void {
  while (lastProbeAttempt.size > MAX_PROBE_KEYS) {
    let oldestKey: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [key, ts] of lastProbeAttempt) {
      if (ts < oldestTs) {
        oldestKey = key;
        oldestTs = ts;
      }
    }
    if (!oldestKey) {
      break;
    }
    lastProbeAttempt.delete(oldestKey);
  }
}

function isProbeThrottleOpen(now: number, throttleKey: string): boolean {
  pruneProbeState(now);
  const lastProbe = lastProbeAttempt.get(throttleKey) ?? 0;
  return now - lastProbe >= MIN_PROBE_INTERVAL_MS;
}

function markProbeAttempt(now: number, throttleKey: string): void {
  pruneProbeState(now);
  lastProbeAttempt.set(throttleKey, now);
  enforceProbeStateCap();
}

function shouldProbePrimaryDuringCooldown(params: {
  isPrimary: boolean;
  hasFallbackCandidates: boolean;
  now: number;
  throttleKey: string;
  authStore: ReturnType<typeof ensureAuthProfileStore>;
  profileIds: string[];
  modelId?: string;
}): boolean {
  if (!params.isPrimary || !params.hasFallbackCandidates) {
    return false;
  }

  if (!isProbeThrottleOpen(params.now, params.throttleKey)) {
    return false;
  }

  const soonest = getSoonestCooldownExpiry(params.authStore, params.profileIds, params.modelId, params.now);
  if (soonest === null || !Number.isFinite(soonest)) {
    return true;
  }

  // Probe when cooldown already expired or within the configured margin.
  return params.now >= soonest - PROBE_MARGIN_MS;
}

/**
 * Milliseconds until the EARLIEST moment any candidate of the chain can be tried again, for the `Retry-After` a
 * terminal failure hands its transport (T-1208).
 *
 * Each candidate has its own horizon: the soonest of its accounts, each read for that candidate's model. The chain's
 * answer is the earliest of those. A candidate with no active window (it failed on a short rate limit nothing
 * recorded, or on something that is not a cooldown at all) has no stated horizon, and an unknown one may be back at
 * once: the chain then has no honest hint, so the answer is undefined, never the longest window of another candidate
 * (a weekly cap on one model made a whole chain tell its caller to wait a day while another model was one retry away).
 *
 * Returns undefined when nothing is cooled or any candidate has no active window. Callers must treat undefined as
 * "no honest hint", not "retry now".
 */
function resolveTerminalRetryAfterMs(params: {
  authStore: ReturnType<typeof ensureAuthProfileStore> | null;
  candidates: ReadonlyArray<{ model: string; profileIds: readonly string[] }>;
  now?: number;
}): number | undefined {
  if (!params.authStore || params.candidates.length === 0) {
    return undefined;
  }
  const now = params.now ?? Date.now();
  let earliest: number | undefined;
  for (const candidate of params.candidates) {
    const soonest =
      candidate.profileIds.length === 0
        ? null
        : getSoonestCooldownExpiry(params.authStore, [...candidate.profileIds], candidate.model, now);
    if (soonest === null || !Number.isFinite(soonest) || soonest <= now) {
      return undefined;
    }
    earliest = earliest === undefined ? soonest : Math.min(earliest, soonest);
  }
  return earliest === undefined ? undefined : earliest - now;
}

/** @internal – exposed for unit tests only */
export const _probeThrottleInternals = {
  lastProbeAttempt,
  MIN_PROBE_INTERVAL_MS,
  PROBE_MARGIN_MS,
  PROBE_STATE_TTL_MS,
  MAX_PROBE_KEYS,
  resolveProbeThrottleKey,
  isProbeThrottleOpen,
  pruneProbeState,
  markProbeAttempt,
} as const;

type CooldownDecision =
  | {
      type: "skip";
      reason: FailoverReason;
      error: string;
      /** Routers that refused Arc's own key for these accounts (`FallbackAttempt.keyRejectedBy`). */
      keyRejectedBy?: string[];
    }
  | {
      type: "attempt";
      reason: FailoverReason;
      markProbe: boolean;
    };

function keyRejectedField(routers: string[]): { keyRejectedBy?: string[] } {
  return routers.length > 0 ? { keyRejectedBy: routers } : {};
}

function rateLimitAttemptMeta(params: {
  authStore: AuthProfileStore | null;
  profileIds: readonly string[];
  modelId: string;
  now: number;
  turnContext?: TurnUseContext;
}): { limitScope?: "model" | "account"; accountLabel?: string; cooldownReason?: string } {
  const { authStore, profileIds, modelId, now } = params;
  if (!authStore || profileIds.length === 0) {
    return {};
  }
  const allUsageCooled = profileIds.every((id) => isProfileInUsageCooldown(authStore, id, now));
  let cooldownReason: string | undefined;
  if (allUsageCooled) {
    let soonestId = profileIds[0];
    let soonestUsageUntil = authStore.usageStats?.[soonestId]?.usageCooldownUntil ?? Number.POSITIVE_INFINITY;
    for (let idx = 1; idx < profileIds.length; idx += 1) {
      const candidateId = profileIds[idx];
      const until = authStore.usageStats?.[candidateId]?.usageCooldownUntil ?? Number.POSITIVE_INFINITY;
      if (until < soonestUsageUntil) {
        soonestUsageUntil = until;
        soonestId = candidateId;
      }
    }
    const recorded = authStore.usageStats?.[soonestId]?.usageCooldownReason?.trim();
    cooldownReason = recorded || "usage_cooldown";
  }
  const allModelScopedOnly = profileIds.every(
    (id) => isProfileModelInCooldown(authStore, id, modelId, now) && !isProfileInCooldown(authStore, id, now),
  );
  if (!allModelScopedOnly) {
    return cooldownReason ? { cooldownReason } : {};
  }
  const showAccount = !effectiveTurnUseContext(params.turnContext).outside;
  if (!showAccount) {
    return { limitScope: "model", ...(cooldownReason ? { cooldownReason } : {}) };
  }
  let soonestProfileId = profileIds[0];
  let soonestUntil = getSoonestCooldownExpiry(authStore, [soonestProfileId], modelId, now) ?? Number.POSITIVE_INFINITY;
  for (let idx = 1; idx < profileIds.length; idx += 1) {
    const candidateId = profileIds[idx];
    const until = getSoonestCooldownExpiry(authStore, [candidateId], modelId, now) ?? Number.POSITIVE_INFINITY;
    if (until < soonestUntil) {
      soonestUntil = until;
      soonestProfileId = candidateId;
    }
  }
  const label = usageAccountLabel(authStore, soonestProfileId);
  return {
    limitScope: "model",
    ...(label ? { accountLabel: label } : {}),
    ...(cooldownReason ? { cooldownReason } : {}),
  };
}

function resolveCooldownDecision(params: {
  candidate: ModelCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  hasFallbackCandidates: boolean;
  now: number;
  probeThrottleKey: string;
  authStore: ReturnType<typeof ensureAuthProfileStore>;
  profileIds: string[];
  /** The walk's turn: the account sentences are the operator's only (T-1207). */
  turnContext?: TurnUseContext;
}): CooldownDecision {
  // The provider's own floor, ahead of every other consideration that could
  // authorise a live request while all accounts are cooled.
  //
  // The existing throttle is in memory and keyed by provider+agentDir, so it
  // cannot survive a restart and cannot see an account. Neither limitation
  // mattered until a caller began retrying the whole walk: the passthrough
  // lane's ModelFallbackFailureError retry re-enters here, and each entry was
  // a fresh chance to probe. Live on mai 2026-08-31, 10:14:19-10:15:40: about
  // a dozen `probe_cooldown_candidate` + `429 retryAfter=86400s` pairs in 80
  // seconds, asking a provider that had just said "not for a day" -- while the
  // store already held the answer (weekly-limit, resets 24 September).
  //
  // A probe still happens: one per account per floor window, which is what
  // catching an early recovery actually needs. `everyProfileInsideProbeFloor`
  // fails open on a missing or lapsed floor, so nothing here can withhold a
  // request that today's code would make for any other reason.
  const probeFloorClosed = everyProfileInsideProbeFloor(params.authStore, params.profileIds, params.now);
  const declineForProbeFloor = (reason: FailoverReason): CooldownDecision => {
    const until = getSoonestProbeFloor(params.authStore, params.profileIds);
    // Carry the same account detail the ordinary cooldown skip carries. A
    // declined probe is still a candidate the user never got, so the record it
    // leaves must name WHO is limited and WHEN they return -- otherwise a walk
    // where every candidate declined would aggregate into a terminal error that
    // mentions no account at all, which is worse copy than the one we replaced.
    const unavailable = describeUnavailableAccounts({
      store: params.authStore,
      profileIds: params.profileIds,
      providerLabel: providerDisplayName(params.candidate.provider),
      modelId: params.candidate.model,
      now: params.now,
      turn: params.turnContext,
    });
    const usageDetail = unavailable.message;
    const floorPhrase =
      `Provider ${params.candidate.provider} asked us not to retry before ` +
      (until !== null ? new Date(until).toISOString() : "its stated retry time");
    return {
      type: "skip",
      reason,
      error: usageDetail ? `${floorPhrase}: ${usageDetail}` : floorPhrase,
      ...keyRejectedField(unavailable.keyRejectedRouters),
    };
  };

  const shouldProbe = shouldProbePrimaryDuringCooldown({
    isPrimary: params.isPrimary,
    hasFallbackCandidates: params.hasFallbackCandidates,
    now: params.now,
    throttleKey: params.probeThrottleKey,
    authStore: params.authStore,
    profileIds: params.profileIds,
    modelId: params.candidate.model,
  });

  const inferredReason =
    resolveProfilesUnavailableReason({
      store: params.authStore,
      profileIds: params.profileIds,
      modelId: params.candidate.model,
      now: params.now,
    }) ?? "unknown";
  // Canon fact 2: "skip the provider's whole model family" is the
  // persistentProviderSkip column of the canon reason policy.
  const isPersistentAuthIssue = isPersistentProviderAuthReason(inferredReason);
  if (isPersistentAuthIssue) {
    return {
      type: "skip",
      reason: inferredReason,
      error: `Provider ${params.candidate.provider} has ${inferredReason} issue (skipping all models)`,
    };
  }

  // Billing is semi-persistent: the user may fix their balance, or a transient
  // 402 might have been misclassified. Probe single-provider setups on the
  // standard throttle so they can recover without a restart; when fallbacks
  // exist, only probe near cooldown expiry so the fallback chain stays preferred.
  if (inferredReason === "billing") {
    const shouldProbeSingleProviderBilling =
      params.isPrimary && !params.hasFallbackCandidates && isProbeThrottleOpen(params.now, params.probeThrottleKey);
    if (params.isPrimary && (shouldProbe || shouldProbeSingleProviderBilling)) {
      return probeFloorClosed
        ? declineForProbeFloor(inferredReason)
        : { type: "attempt", reason: inferredReason, markProbe: true };
    }
    return {
      type: "skip",
      reason: inferredReason,
      error: `Provider ${params.candidate.provider} has ${inferredReason} issue (skipping all models)`,
    };
  }

  // For primary: try when requested model or when probe allows.
  // For same-provider fallbacks: only relax cooldown on transient provider
  // limits, which are often model-scoped and can recover on a sibling model.
  //
  // "Often model-scoped" is the whole justification for that hop, and it is
  // false for one case the reason vocabulary cannot express on its own: every
  // account cooled by a window the PROVIDER stated about the account. A maxed
  // weekly limit blocks every model equally, so the sibling can only re-walk
  // the same accounts and collect the same refusal. `resolveProfilesUnavailableReason`
  // scores a deliberate usage cooldown as `rate_limit` (usage.ts), which is
  // right for what it answers -- "why is nothing usable" -- but leaves this
  // decision unable to see the difference between a throttle worth a sibling
  // and a ceiling that is not. So ask the store the narrower question the
  // accounts already recorded at mark time.
  //
  // Measured on 2026-08-31: with every ChatGPT account under a weekly window 24 days out, the primary skipped instantly
  // and a same-provider sibling still dispatched, costing
  // 213.7 s of provider calls before failing with the message the primary had
  // already produced in 195 ms.
  const siblingCannotEscapeAccountWideCeiling =
    !params.isPrimary &&
    (everyProfileUnderProviderStatedUsageWindow(params.authStore, params.profileIds, params.now) ||
      params.profileIds.every(
        (id) =>
          isProfileModelInCooldown(params.authStore, id, params.candidate.model, params.now) ||
          isVirtualConnectionUnreachable(params.authStore, id, params.now).unreachable,
      ));
  const shouldAttemptDespiteCooldown =
    (params.isPrimary && (!params.requestedModel || shouldProbe)) ||
    (!params.isPrimary &&
      !siblingCannotEscapeAccountWideCeiling &&
      (inferredReason === "rate_limit" || inferredReason === "overloaded" || inferredReason === "unknown"));
  if (!shouldAttemptDespiteCooldown) {
    // Name the usage-limited account(s) and the reset time in the attempt
    // record -- "in cooldown (all profiles unavailable)" told a user with one
    // subscription account nothing about what happened or when it recovers.
    const unavailable = describeUnavailableAccounts({
      store: params.authStore,
      profileIds: params.profileIds,
      providerLabel: providerDisplayName(params.candidate.provider),
      modelId: params.candidate.model,
      now: params.now,
      turn: params.turnContext,
    });
    const usageDetail = unavailable.message;
    return {
      type: "skip",
      reason: inferredReason,
      error: usageDetail
        ? `Provider ${params.candidate.provider} is in cooldown: ${usageDetail}`
        : `Provider ${params.candidate.provider} is in cooldown (all profiles unavailable)`,
      ...keyRejectedField(unavailable.keyRejectedRouters),
    };
  }

  if (probeFloorClosed) {
    return declineForProbeFloor(inferredReason);
  }

  return {
    type: "attempt",
    reason: inferredReason,
    markProbe: params.isPrimary && shouldProbe,
  };
}

/**
 * The candidates an agent's own mid-turn model switch queued
 * (`pi-embedded-runner/run/model-switch-seam.ts`): the target, then the model
 * that was serving, so a target that cannot serve hands the turn back. Kept by
 * identity, since the same model can sit in the chain as well.
 */
type SwitchQueued = WeakSet<ModelCandidate>;

export type RunWithModelFallbackParams<T> = {
  cfg: PlayerOneConfig | undefined;
  provider: string;
  model: string;
  /**
   * The model is the chat's own pick (a pin), not a route's row: the walk tries it on every account row that serves
   * it, in the one Accounts order, before any other model (T-15b94974f8f3). A route's chain keeps its own order.
   */
  pickedModel?: boolean;
  /**
   * The pin is the operator's own pick (their picker or `/model`), not Auto's or an agent's (`isOperatorModelPin`).
   * Only then may the requested `<router>/<model>` use the router connection itself or the synced accounts serving it;
   * Auto's or an agent's pin there is refused plainly, never switched to another model.
   */
  operatorPickedModel?: boolean;
  runId?: string;
  agentDir?: string;
  /** Optional explicit fallbacks list; when provided (even empty), replaces the fallbacks the router gives for an empty context. */
  fallbacksOverride?: string[];
  /**
   * Current thread's accumulated input-token usage. When provided (> 0),
   * candidates whose KNOWN context window can't hold the thread under the
   * shared equal-or-larger/downsize policy are deferred before they're
   * attempted -- the same guard the manual `/model` switch applies
   * (`assertSessionFitsCandidateModel`). The unchanged active primary keeps
   * only a physical-fit check and delegates normal compaction timing to its
   * runner. Without usage, behaviour is unchanged.
   */
  sessionInputTokens?: number;
  /** Fresh occupancy getter. Read again for every candidate and after compaction. */
  getProjectedInputTokens?: () => number | undefined;
  /** The projection WITH provenance (#503): same-family evidence keeps the
   * tight cushion for the requested primary; a family-blind number only
   * demotes it beyond the estimate error band. */
  getProjectedInputMeasurement?: () => ThreadMeasurement | undefined;
  /**
   * Last candidate known to have run successfully for this session. An
   * unchanged selected primary has already passed model admission, so its
   * active runner owns normal compaction timing. Missing identity keeps the
   * conservative switch/fallback fit gate.
   */
  activeCandidate?: ModelCandidate;
  /**
   * Does this run need tools? Defaults true, the ordinary agent turn. When set,
   * a fallback candidate the catalogue grades `tool-use: "unsupported"` is
   * skipped rather than answering with an empty tool array (old tracker #283).
   * Callers that deliberately run tool-free pass false.
   */
  requiresTools?: boolean;
  /**
   * Does this run carry image input? Defaults false, an ordinary text turn.
   * When set, a fallback candidate whose catalogue `input` list has no "image"
   * is skipped rather than handed a request the provider rejects
   * (old tracker #242). The image reaches it either way: it travels with the
   * persisted user turn a continuation resends.
   */
  requiresImageInput?: boolean;
  /** Compact immediately before dispatching a deferred undersized candidate. */
  beforeUndersizedCandidate?: (candidate: BeforeUndersizedCandidateParams) => Promise<BeforeUndersizedCandidateResult>;
  /** Final caller-owned generation guard, outside candidate error recovery. */
  beforeCandidateDispatch?: (candidate: ModelCandidate) => Promise<void> | void;
  /**
   * What the caller already decided before this walk -- route-compile drops in
   * chain order (ignored by you, switched off by you, flagged unavailable…) --
   * so the explainer's trace is the turn's WHOLE decision sequence, not just
   * the candidates this walk touched (operator, 2026-08-20: "we tried 4
   * providers, and they all failed, here they are").
   */
  priorTrace?: ReadonlyArray<TraceStep>;
  /** Include the attempted model change in the fallback candidate's run options. */
  includeFallbackTransition?: boolean;
  /**
   * The account the user named for this chat (`/model provider/model@profile`),
   * a choice on purpose: it serves even when it is not routable.
   */
  namedProfileId?: string;
  /**
   * Hard payer-affinity profile allowlist for the primary candidate (from a
   * `@profileId` route entry or migrated router pin). Never widens onto direct
   * or other-router accounts.
   */
  primaryAllowedProfileIds?: readonly string[];
  /** Active account pool id for pool-ordered same-model failover (D-1203). */
  poolId?: string;
  /**
   * Live pool reader consulted on a mid-turn `ModelSwitchRequest` (T-1212).
   * Picks up a session pool change made mid-turn before the switch so the
   * resumed attempt runs inside the updated pool rather than the turn-start snapshot.
   */
  resolvePoolId?: () => string | undefined;
  /**
   * The turn the walk runs (`agents/turn-use-context-of-run.ts`): a candidate's accounts its switches keep from such a
   * turn are not counted, as the run itself leaves them out (T-1206).
   */
  turnContext?: TurnUseContext;
  /**
   * For a turn that follows the recommendation (`recommendedModelAfterRefusal`): the provider's next model once the
   * recommended one is refused. It is tried before any other provider. Absent for a model anyone chose.
   */
  nextRecommendedModel?: () => ModelCandidate | undefined;
  run: ModelFallbackRunFn<T>;
  onError?: ModelFallbackErrorHandler;
};

/** Run a turn on its model, then on the next ones. Its session's lane is kept for it until the walk ends. */
export async function runWithModelFallback<T>(
  params: RunWithModelFallbackParams<T>,
): Promise<ModelFallbackRunResult<T>> {
  return await holdLaneForTurn(() => walkModelFallback(params));
}

async function walkModelFallback<T>(params: RunWithModelFallbackParams<T>): Promise<ModelFallbackRunResult<T>> {
  // The candidates are judged against one accounts store, however many there are (whole-scan audit, row 3): the
  // scope covers only this synchronous part, and the walk below keeps the store it was given, as it always did.
  const { authStore, candidates, notRoutablePassedOver, notRoutableCandidates } = withAuthProfileStoreReadScope(() => {
    const authStore = params.cfg ? ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }) : null;
    // The one rule for a chat row, over this agent's accounts and the operator's
    // switches (a store that cannot be read keeps nothing out). The subscription
    // step asks it too, so a subscription switched off for chat is never put
    // ahead of the model asked for.
    const judge = readChatRowJudge({ store: authStore });
    // A failover target is an automatic choice: a candidate the rule keeps out
    // leaves the walk, and the trace says so. The requested model is a choice on
    // purpose, wherever the subscription step put it.
    const passed = passOverNotRoutableFallbacks({
      candidates: resolveFallbackCandidates({
        cfg: params.cfg,
        provider: params.provider,
        model: params.model,
        ...(params.primaryAllowedProfileIds ? { primaryAllowedProfileIds: params.primaryAllowedProfileIds } : {}),
        fallbacksOverride: params.fallbacksOverride,
        judge,
        ...(params.pickedModel ? { pickedModel: true } : {}),
        ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      }),
      judge,
      requested: requestedCandidate(params.provider, params.model),
    });
    return {
      authStore,
      candidates: passed.candidates,
      notRoutablePassedOver: passed.passedOver,
      notRoutableCandidates: passed.passedOverCandidates,
    };
  });
  const priorTrace: ReadonlyArray<TraceStep> = [...(params.priorTrace ?? []), ...notRoutablePassedOver];
  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;
  let fallbackTransitionAttempt = 0;
  const cooldownProbeUsedProviders = new Set<string>();
  // Every auth profile this run considered, grouped by the candidate that could use it. If the run ends terminally the
  // honest "come back at" hint is the earliest any ONE candidate can be tried again, which a flat union of accounts
  // cannot say (T-1208).
  const consideredCandidates: Array<{ model: string; profileIds: string[] }> = [];
  // The requested primary was deferred on context fit: the one displacement
  // that produces no attempt and no decision line, so nothing else records it.
  let requestedPrimaryDeferredOnFit = false;
  const deferredUndersizedCandidates: Array<{
    candidate: ModelCandidate;
    originalIndex: number;
    /** The measurement that deferred it, for the explainer's trace row. */
    requiredTokens: number;
    candidateContextWindow: number | undefined;
  }> = [];
  let sourceCandidateIndex = 0;
  let deferredCandidateIndex = 0;
  const switchQueued: SwitchQueued = new WeakSet();
  /** The effort a switch set, per queued candidate. */
  const switchThinkLevels = new WeakMap<ModelCandidate, ThinkLevel>();
  /** The target of the switch now dispatching: the hop is the agent's choice, not a fault. */
  let switchTarget: ModelCandidate | undefined;
  /** The last switch's target, kept after its dispatch for the hop back. */
  let lastSwitchTarget: ModelCandidate | undefined;
  /** Live pool and named-profile state; refreshed when a mid-turn switch follows a pool change. */
  let activePoolId = params.poolId;
  let activeNamedProfileId = params.namedProfileId;
  let poolRefreshedOnSwitch = false;
  /** The candidates passed over on context fit so far, as explainer trace rows
   * (skipped, with the measured fit text), in candidate order. */
  const deferredTraceRows = (): TraceStep[] =>
    [...deferredUndersizedCandidates]
      .toSorted((a, b) => a.originalIndex - b.originalIndex)
      .map((entry) => ({
        ref: `${entry.candidate.provider}/${entry.candidate.model}`,
        outcome: "skipped" as const,
        reason: "context_too_small" as const,
        note: formatContextFit(entry.requiredTokens, entry.candidateContextWindow ?? 0),
      }));
  let projectedInputTokens =
    typeof params.sessionInputTokens === "number" && Number.isFinite(params.sessionInputTokens)
      ? Math.max(0, Math.floor(params.sessionInputTokens))
      : 0;
  let lastDispatchedCandidate: ModelCandidate | undefined;
  let lastDispatchedAttempt: FallbackAttempt | undefined;
  const activeCandidate = params.activeCandidate
    ? resolveSessionActiveModelCandidate({
        modelProvider: params.activeCandidate.provider,
        model: params.activeCandidate.model,
      })
    : undefined;

  const readProjectedInputTokens = (): number => {
    const fresh = params.getProjectedInputTokens?.();
    if (typeof fresh === "number" && Number.isFinite(fresh) && fresh >= 0) {
      projectedInputTokens = Math.floor(fresh);
    }
    return projectedInputTokens;
  };

  const resolveCandidateContextWindow = (candidate: ModelCandidate): number | undefined =>
    resolveContextTokensForModel({
      cfg: params.cfg,
      provider: candidate.provider,
      model: candidate.model,
      catalogContextTokens: getPrimedContextWindow(candidate.provider, candidate.model), // secret-scan-ok -- context size, not a credential
      allowAsyncLoad: false,
    });
  const currentContextWindow = activeCandidate ? resolveCandidateContextWindow(activeCandidate) : undefined;

  const hasFallbackCandidates = candidates.length > 1;
  // A chain whose primary is itself tool-less has no tool surface to preserve,
  // so it must keep working exactly as before.
  const requiresTools = params.requiresTools !== false;
  const primaryCandidate = candidates[0];
  const primaryDeclaresNoToolUse = primaryCandidate
    ? capabilitiesDeclareNoToolUse(getPrimedCapabilities(primaryCandidate.provider, primaryCandidate.model))
    : false;
  // Same shape for image input: a chain whose primary already cannot take the
  // image has nothing to preserve, so it must keep working exactly as before.
  const requiresImageInput = params.requiresImageInput === true;
  const primaryDeclaresNoImageInput = primaryCandidate
    ? declaresNoImageInput(getPrimedInputModalities(primaryCandidate.provider, primaryCandidate.model))
    : false;

  const requestedRef = requestedCandidate(params.provider, params.model);
  while (sourceCandidateIndex < candidates.length || deferredCandidateIndex < deferredUndersizedCandidates.length) {
    const fromDeferredQueue = sourceCandidateIndex >= candidates.length;
    const deferred = fromDeferredQueue ? deferredUndersizedCandidates[deferredCandidateIndex++] : undefined;
    const originalIndex = deferred?.originalIndex ?? sourceCandidateIndex;
    const candidate = deferred?.candidate ?? candidates[sourceCandidateIndex++];
    if (!candidate) {
      continue;
    }
    const i = originalIndex;
    const isPrimary = originalIndex === 0;
    const requestedModel = params.provider === candidate.provider && params.model === candidate.model;

    const isRequestedPrimary = isPrimary;

    // Scan the configured route first and defer every known-small candidate,
    // including a newly selected primary. The unchanged active primary keeps
    // only a physical-fit check because the active runner owns its Player One
    // compaction boundary. Unknown and fitting windows keep their route order.
    // Only after that fit-first pass is exhausted may a deferred model compact.
    if (
      !candidatePreservesToolSupport({
        requiresTools,
        isRequestedPrimary,
        primaryDeclaresNoToolUse,
        candidateCapabilities: getPrimedCapabilities(candidate.provider, candidate.model),
      })
    ) {
      const error =
        `${candidate.provider}/${candidate.model} cannot use tools, and ` +
        `${params.provider}/${params.model} could. Continuing here would leave ` +
        `this chat without any of its tools.`;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error,
        reason: "unknown",
      });
      logModelFallbackDecision({
        decision: "skip_candidate",
        runId: params.runId,
        requestedProvider: params.provider,
        requestedModel: params.model,
        candidate,
        attempt: i + 1,
        total: candidates.length,
        reason: "unknown",
        error,
        nextCandidate: candidates[i + 1],
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
      continue;
    }

    if (
      !candidateAcceptsImageInput({
        requiresImageInput,
        isRequestedPrimary,
        primaryDeclaresNoImageInput,
        candidateInputs: getPrimedInputModalities(candidate.provider, candidate.model),
      })
    ) {
      const error =
        `${candidate.provider}/${candidate.model} cannot accept image input, and ` +
        `this turn carries an image. Continuing here would send it a request ` +
        `its provider rejects.`;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error,
        reason: "unknown",
      });
      logModelFallbackDecision({
        decision: "skip_candidate",
        runId: params.runId,
        requestedProvider: params.provider,
        requestedModel: params.model,
        candidate,
        attempt: i + 1,
        total: candidates.length,
        reason: "unknown",
        error,
        nextCandidate: candidates[i + 1],
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
      continue;
    }

    if (!fromDeferredQueue) {
      const requiredTokens = readProjectedInputTokens();
      const candidateContextWindow = resolveCandidateContextWindow(candidate);
      if (
        !candidateFitsFallbackAdmission({
          candidate,
          activeCandidate,
          isRequestedPrimary,
          requiredTokens,
          measuredOn: params.getProjectedInputMeasurement?.()?.measuredOn,
          candidateContextWindow,
          currentContextWindow,
        })
      ) {
        deferredUndersizedCandidates.push({
          candidate,
          originalIndex,
          requiredTokens,
          candidateContextWindow,
        });
        // Deferral is silent in the DECISION LOG by design (ordering, not
        // denial), but it still DISPLACES the requested primary for any
        // candidate that serves ahead of it -- remember why, so the success
        // record can say so (#497) and the explainer's trace can show the
        // passed-over candidate with its measurement (live, 2026-08-21: the
        // card said nothing about the chat being too large for the pick).
        if (isRequestedPrimary) {
          requestedPrimaryDeferredOnFit = true;
        }
        continue;
      }
    }

    let runOptions: ModelFallbackRunOptions | undefined;
    let dispatchProvider = candidate.provider;
    let attemptedDuringCooldown = false;
    let transientProbeProviderForAttempt: string | null = null;
    let activeCandidateProfileIds: string[] = [];
    // The requested model itself (by its normalised ref too), never another candidate in its place.
    const isRequestedCandidate =
      requestedModel ||
      (requestedRef !== undefined &&
        requestedRef.provider === candidate.provider &&
        requestedRef.model === candidate.model);
    const explicitModelUse =
      isRequestedCandidate && params.pickedModel === true && params.operatorPickedModel === true
        ? ("on-purpose" as const)
        : undefined;
    const candidateAllowedProfiles =
      candidate.allowedProfileIds && candidate.allowedProfileIds.length > 0
        ? authStore
          ? resolvePayerAffinityProfilesForSet({
              store: authStore,
              profileIds: candidate.allowedProfileIds,
              provider: candidate.provider,
              modelId: candidate.model,
              ...(activePoolId ? { poolId: activePoolId } : {}),
              // A `:via:` account's limit cools only that account; failover still walks healthy
              // same-router siblings serving this model inside the active pool (plans/router-accounts/plan.md, D-1201).
              // `resolvePayerAffinityProfiles` keeps direct accounts, other routers, disabled/off
              // accounts, accounts outside the active pool, and `noAccountRotation` vendors (D-1126) strictly excluded.
              includeSameConnectionSiblings: true,
            })
          : [...candidate.allowedProfileIds]
        : undefined;
    if (params.nextRecommendedModel && !params.pickedModel && candidate.provider === candidates[0]?.provider) {
      runOptions = { onModelRefusal: isPrimary ? "leave" : "leave-after-accounts" };
    }
    if (candidateAllowedProfiles && candidateAllowedProfiles.length > 0) {
      runOptions = { ...runOptions, allowedProfileIds: candidateAllowedProfiles };
    }
    if (authStore) {
      const nowCheck = Date.now();
      const hasHardPoolFence = isHardPoolFenceId(activePoolId);
      const namedProfile =
        activeNamedProfileId &&
        (candidateAllowedProfiles === undefined || candidateAllowedProfiles.includes(activeNamedProfileId))
          ? [activeNamedProfileId]
          : undefined;
      let profileIds: string[];
      let poolFenced = false;
      let onlyWhenPicked: OnlyWhenPickedRefusal | undefined;
      if (hasHardPoolFence) {
        const fenced = resolveAuthProfileOrderForUse({
          cfg: params.cfg,
          store: authStore,
          provider: candidate.provider,
          modelId: candidate.model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(candidateAllowedProfiles !== undefined ? { allowedProfiles: candidateAllowedProfiles } : {}),
          routableFor: "chat",
          ...(explicitModelUse ? { use: explicitModelUse } : {}),
          ...(namedProfile ? { named: namedProfile } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });
        profileIds = fenced.order;
        poolFenced = fenced.poolFenced === true;
        onlyWhenPicked = fenced.onlyWhenPicked;
      } else {
        profileIds = resolveAuthProfileOrder({
          cfg: params.cfg,
          store: authStore,
          provider: candidate.provider,
          modelId: candidate.model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(candidateAllowedProfiles !== undefined ? { allowedProfiles: candidateAllowedProfiles } : {}),
          routableFor: "chat",
          ...(explicitModelUse ? { use: explicitModelUse } : {}),
          ...(namedProfile ? { named: namedProfile } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });
        if (profileIds.length === 0 && authStore.profiles && Object.keys(authStore.profiles).length > 0) {
          // Why the order is empty: a pool's fence, or "only when you pick it" (T-1207), asked once.
          const why = resolveAuthProfileOrderForUse({
            cfg: params.cfg,
            store: authStore,
            provider: candidate.provider,
            modelId: candidate.model,
            ...(activePoolId ? { poolId: activePoolId } : {}),
            ...(candidateAllowedProfiles !== undefined ? { allowedProfiles: candidateAllowedProfiles } : {}),
            routableFor: "chat",
            ...(explicitModelUse ? { use: explicitModelUse } : {}),
            ...(namedProfile ? { named: namedProfile } : {}),
            ...(params.turnContext ? { turnContext: params.turnContext } : {}),
          });
          poolFenced = why.poolFenced === true;
          onlyWhenPicked = why.onlyWhenPicked;
        }
      }
      // "Only when you pick it" is never a fallback (T-1207): the account placed for chat can't serve, and the ones left
      // serve only their own pick. Passed over before any attempt and before any key is resolved, saying why.
      if (profileIds.length === 0 && onlyWhenPicked) {
        const error = onlyWhenPickedMessage(authStore, onlyWhenPicked, params.turnContext);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: "no_usable_account",
          code: onlyWhenPicked.code,
        });
        logModelFallbackDecision({
          decision: "skip_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: "no_usable_account",
          error,
          nextCandidate: candidates[i + 1],
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
          profileCount: 0,
        });
        continue;
      }
      // Use in Arc (T-1206): a provider whose every account is off in Arc is passed over before any attempt and before
      // any key is resolved, whatever fence or payer set applies, with its own reason.
      if (
        profileIds.length === 0 &&
        everyAccountOffInArc(authStore, listProfilesForProvider(authStore, candidate.provider))
      ) {
        const offAccount = listProfilesForProvider(authStore, candidate.provider)[0] ?? candidate.provider;
        // Worded for whoever reads it: an outsider's turn (or one with no context) is told the reason only (T-1207).
        const error = accountUseRefusalMessage(authStore, offAccount, "not_used_in_arc", params.turnContext);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: "no_usable_account",
          code: "not_used_in_arc",
        });
        logModelFallbackDecision({
          decision: "skip_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: "no_usable_account",
          error,
          nextCandidate: candidates[i + 1],
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
          profileCount: 0,
        });
        continue;
      }
      // Every account that could take it is switched off for this kind of turn (unattended, from outside): the run
      // would find none, so the walk passes it over and says why (T-1206).
      const offForTurn =
        profileIds.length === 0 &&
        params.turnContext !== undefined &&
        resolveAuthProfileOrder({
          cfg: params.cfg,
          store: authStore,
          provider: candidate.provider,
          modelId: candidate.model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(candidateAllowedProfiles !== undefined ? { allowedProfiles: candidateAllowedProfiles } : {}),
          routableFor: "chat",
          ...(explicitModelUse ? { use: explicitModelUse } : {}),
          ...(namedProfile ? { named: namedProfile } : {}),
        }).length > 0;
      const candidateProviderProfiles =
        profileIds.length === 0 ? listProfilesForProvider(authStore, candidate.provider) : [];
      const routerConnectionOnlyProvider =
        candidateProviderProfiles.length > 0 &&
        candidateProviderProfiles.every((id) => isRouterConnectionAccount(authStore, id));
      if (
        routerConnectionOnlyProvider &&
        profileIds.length === 0 &&
        isRequestedCandidate &&
        params.pickedModel === true &&
        params.operatorPickedModel !== true
      ) {
        // Auto's or an agent's pin on `<router>/<model>`: only the operator's own pick may use the router (D-1203 §6).
        // Said plainly, and no other model is tried in its place.
        const error = routerPinNeedsOperatorRefusal(candidate.provider, candidate.model);
        attempts.push({ provider: candidate.provider, model: candidate.model, error, reason: "auth" });
        logModelFallbackDecision({
          decision: "skip_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: "auth",
          error,
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
          profileCount: 0,
        });
        break;
      }
      // A fixture provider is passed over by the pool's fence alone (`fixture-pool-fence.ts`); a payer set, a turn
      // refusal or a router-connection-only provider still applies to it.
      const fixturePassesFence = fixtureProviderPassesPoolFence(candidate.provider, params.cfg);
      if (
        (candidateAllowedProfiles !== undefined ||
          ((hasHardPoolFence || poolFenced) && !fixturePassesFence) ||
          offForTurn ||
          routerConnectionOnlyProvider) &&
        profileIds.length === 0
      ) {
        // Refused for this kind of turn (T-1207): one switch named, on the account it refuses, and classed as no account
        // can serve (as Use in Arc off is), never as an auth failure.
        const turnRefusal = offForTurn
          ? firstTurnRefusalOf(authStore, listProfilesForProvider(authStore, candidate.provider), params.turnContext)
          : undefined;
        const error = turnRefusal
          ? accountUseRefusalMessage(authStore, turnRefusal.profileId, turnRefusal.refusal, params.turnContext)
          : activePoolId === UNREADABLE_ACCOUNT_POOL_ID
            ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
            : hasHardPoolFence || poolFenced
              ? describeProviderNotInPool({
                  provider: candidate.provider,
                  poolId: activePoolId,
                  routableFor: "chat",
                  outside: effectiveTurnUseContext(params.turnContext).outside,
                })
              : `No eligible account in the allowed payer set for ${candidate.provider}/${candidate.model}`;
        const skipReason = turnRefusal ? ("no_usable_account" as const) : ("auth" as const);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: skipReason,
          ...(turnRefusal ? { code: turnRefusal.refusal } : {}),
        });
        logModelFallbackDecision({
          decision: "skip_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: skipReason,
          error,
          nextCandidate: candidates[i + 1],
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
          profileCount: 0,
        });
        continue;
      }
      activeCandidateProfileIds = [...profileIds];
      if (explicitModelUse && profileIds.length > 0) {
        const firstCred = authStore.profiles?.[profileIds[0]];
        const candidateAuthKey = normalizeProviderIdForAuth(candidate.provider);
        if (
          firstCred &&
          isVirtualAccountCredential(firstCred) &&
          normalizeProviderIdForAuth(firstCred.provider) !== candidateAuthKey
        ) {
          // Explicit `<router>/<model>` served by synced via account(s): dispatch on the via accounts'
          // canonical service, pinned strictly to those serving via accounts in pool order.
          dispatchProvider = normalizeProviderIdForAuth(firstCred.provider);
          const viaProfiles = profileIds.filter((id) => {
            const cred = authStore.profiles?.[id];
            return Boolean(
              cred &&
              isVirtualAccountCredential(cred) &&
              normalizeProviderIdForAuth(cred.provider) === dispatchProvider,
            );
          });
          runOptions = { ...runOptions, allowedProfileIds: viaProfiles };
        } else if (profileIds.some((id) => isRouterConnectionAccount(authStore, id))) {
          // The operator's `<router>/<model>` served by no synced copy: the runner's own account order admits the
          // plain connection for this attempt only.
          runOptions = { ...runOptions, operatorPickedModel: true };
        }
      }
      consideredCandidates.push({ model: candidate.model, profileIds: [...profileIds] });
      const isAnyProfileAvailable = profileIds.some(
        (id) =>
          !isProfileInCooldown(authStore, id) &&
          !isProfileModelInCooldown(authStore, id, candidate.model, nowCheck) &&
          !isVirtualConnectionUnreachable(authStore, id, nowCheck).unreachable,
      );

      if (profileIds.length > 0 && !isAnyProfileAvailable) {
        // All eligible accounts for this model are in cooldown (account-wide, per-model Retry-After,
        // or shared router connection unreachable). Switch model only now.
        const now = nowCheck;
        const probeThrottleKey = resolveProbeThrottleKey(candidate.provider, params.agentDir);
        const decision = resolveCooldownDecision({
          candidate,
          isPrimary,
          requestedModel,
          hasFallbackCandidates,
          now,
          probeThrottleKey,
          authStore,
          profileIds,
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });

        if (decision.type === "skip") {
          const soonest = getSoonestCooldownExpiry(authStore, profileIds, candidate.model, now);
          // A Player One AI plan resting on its used-up window: the walk ends with the used-up card (A3).
          const planUsedUp = playerOnePlanUsedUpWhileResting({
            store: authStore,
            profileIds,
            model: candidate.model,
            now,
          });
          if (planUsedUp) {
            lastError = planUsedUp;
          }
          const attemptUntil =
            planUsedUp && planUsedUp.retryAfterMs !== undefined
              ? now + planUsedUp.retryAfterMs
              : soonest !== null && Number.isFinite(soonest)
                ? soonest
                : undefined;
          const limitMeta =
            decision.reason === "rate_limit"
              ? rateLimitAttemptMeta({
                  authStore,
                  profileIds,
                  modelId: candidate.model,
                  now,
                  turnContext: params.turnContext,
                })
              : {};
          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            error: planUsedUp ? planUsedUp.message : decision.error,
            reason: decision.reason,
            ...(planUsedUp?.code ? { code: planUsedUp.code } : {}),
            ...(attemptUntil !== undefined ? { until: attemptUntil } : {}),
            ...(decision.keyRejectedBy ? { keyRejectedBy: decision.keyRejectedBy } : {}),
            ...limitMeta,
          });
          logModelFallbackDecision({
            decision: "skip_candidate",
            runId: params.runId,
            requestedProvider: params.provider,
            requestedModel: params.model,
            candidate,
            attempt: i + 1,
            total: candidates.length,
            reason: decision.reason,
            error: decision.error,
            nextCandidate: candidates[i + 1],
            isPrimary,
            requestedModelMatched: requestedModel,
            fallbackConfigured: hasFallbackCandidates,
            profileCount: profileIds.length,
          });
          continue;
        }

        if (decision.markProbe) {
          markProbeAttempt(now, probeThrottleKey);
        }
        if (shouldAllowCooldownProbeForReason(decision.reason)) {
          // Probe at most once per provider per fallback run when all profiles
          // are cooldowned. Re-probing every same-provider candidate can stall
          // cross-provider fallback on providers with long internal retries.
          const isTransientCooldownReason = shouldUseTransientCooldownProbeSlot(decision.reason);
          if (isTransientCooldownReason && cooldownProbeUsedProviders.has(candidate.provider)) {
            const error = `Provider ${candidate.provider} is in cooldown (probe already attempted this run)`;
            const soonest = getSoonestCooldownExpiry(authStore, profileIds, candidate.model, now);
            const limitMeta =
              decision.reason === "rate_limit"
                ? rateLimitAttemptMeta({
                    authStore,
                    profileIds,
                    modelId: candidate.model,
                    now,
                    turnContext: params.turnContext,
                  })
                : {};
            attempts.push({
              provider: candidate.provider,
              model: candidate.model,
              error,
              reason: decision.reason,
              ...(soonest !== null && Number.isFinite(soonest) ? { until: soonest } : {}),
              ...limitMeta,
            });
            logModelFallbackDecision({
              decision: "skip_candidate",
              runId: params.runId,
              requestedProvider: params.provider,
              requestedModel: params.model,
              candidate,
              attempt: i + 1,
              total: candidates.length,
              reason: decision.reason,
              error,
              nextCandidate: candidates[i + 1],
              isPrimary,
              requestedModelMatched: requestedModel,
              fallbackConfigured: hasFallbackCandidates,
              profileCount: profileIds.length,
            });
            continue;
          }
          runOptions = { ...runOptions, allowTransientCooldownProbe: true };
          if (isTransientCooldownReason) {
            transientProbeProviderForAttempt = candidate.provider;
          }
        }
        attemptedDuringCooldown = true;
        logModelFallbackDecision({
          decision: "probe_cooldown_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: decision.reason,
          nextCandidate: candidates[i + 1],
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
          allowTransientCooldownProbe: runOptions?.allowTransientCooldownProbe,
          profileCount: profileIds.length,
        });
      }
    }

    if (fromDeferredQueue) {
      let requiredTokens = readProjectedInputTokens();
      const candidateContextWindow = resolveCandidateContextWindow(candidate);
      let fits = candidatePhysicallyFits({ requiredTokens, candidateContextWindow });
      let compactionError: unknown;
      if (!fits && params.beforeUndersizedCandidate && candidateContextWindow) {
        await params.beforeCandidateDispatch?.(candidate);
        try {
          const compaction = await params.beforeUndersizedCandidate({
            provider: candidate.provider,
            model: candidate.model,
            ...(candidate.allowedProfileIds ? { allowedProfileIds: candidate.allowedProfileIds } : {}),
            projectedInputTokens: requiredTokens,
            contextWindowTokens: candidateContextWindow,
          });
          if (
            typeof compaction.projectedInputTokens === "number" &&
            Number.isFinite(compaction.projectedInputTokens) &&
            compaction.projectedInputTokens >= 0
          ) {
            projectedInputTokens = Math.floor(compaction.projectedInputTokens);
          }
          requiredTokens = readProjectedInputTokens();
          fits = compaction.compacted && candidatePhysicallyFits({ requiredTokens, candidateContextWindow });
        } catch (error) {
          // A compaction cancelled in the session lane (or a user abort) cancels the turn: never skip on to the next
          // model as if this one were too small.
          if (isCommandLaneCancelled(error) || shouldRethrowAbort(error)) {
            throw error;
          }
          compactionError = error;
          lastError = error;
        }
      }
      if (!fits) {
        const fitText = formatContextFit(requiredTokens, candidateContextWindow ?? 0);
        const error = compactionError
          ? `Skipped: ${fitText}; compaction failed: ${
              compactionError instanceof Error ? compactionError.message : textFromUnknown(compactionError)
            }`
          : `Skipped: ${fitText}`;
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: "context_too_small",
        });
        logModelFallbackDecision({
          decision: "skip_candidate",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: "context_too_small",
          error,
          nextCandidate: deferredUndersizedCandidates[deferredCandidateIndex]?.candidate,
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
        });
        continue;
      }
    }

    await params.beforeCandidateDispatch?.(candidate);

    // Per-candidate wall-clock bound for non-primary candidates (#43). The loop
    // owns the timer so it can distinguish its own timeout-abort (retryable,
    // continue to next candidate) from a user abort (opts.abortSignal inside the
    // run fn -> AbortError -> shouldRethrowAbort stops the loop). The primary
    // candidate is never bounded here.
    // A switch's candidates run the rest of a turn, as the primary does.
    const candidateTimeoutMs = isPrimary || switchQueued.has(candidate) ? 0 : resolveFallbackCandidateTimeoutMs();
    let candidateTimedOut = false;
    let candidateTimer: ReturnType<typeof setTimeout> | undefined;
    if (candidateTimeoutMs > 0) {
      const controller = new AbortController();
      candidateTimer = setTimeout(() => {
        candidateTimedOut = true;
        // Tag the abort so downstream surfaces don't mislabel a fallback-candidate
        // timeout as a generic "Request was aborted." / user stop.
        log.info(
          `fallback candidate timed out: ${abortLogFields("candidate_timeout", {
            runId: params.runId,
            origin: `${candidate.provider}/${candidate.model}`,
            detail: `${candidateTimeoutMs}ms`,
          })}`,
        );
        controller.abort(makeAbortReason("candidate_timeout", `${candidateTimeoutMs}ms`));
      }, candidateTimeoutMs);
      runOptions = { ...runOptions, signal: controller.signal };
    }
    if (
      params.includeFallbackTransition &&
      (!isPrimary || lastDispatchedCandidate !== undefined) &&
      candidate !== switchTarget
    ) {
      fallbackTransitionAttempt += 1;
      // The explainer rides the hop: the walk so far -- candidates deferred
      // on context fit (never dispatched) and attempts, in candidate order --
      // plus this candidate as the one serving, and the composed why.
      const trace = toFallbackTraceSteps(attempts, candidate, [...priorTrace, ...deferredTraceRows()]);
      const chosenRef = `${params.provider}/${params.model}`;
      const now = Date.now();
      // Back on the model that switched away: the hop is FROM the switch's
      // target, whether it failed or was passed over before dispatch.
      const switchedFrom = switchQueued.has(candidate) ? lastSwitchTarget : undefined;
      const switchedFromAttempt = switchedFrom
        ? attempts.findLast((a) => a.provider === switchedFrom.provider && a.model === switchedFrom.model)
        : undefined;
      const explained = explainDisplacement({
        selection: "runtime",
        chosenRef,
        steps: trace,
        now,
      });
      runOptions = {
        ...runOptions,
        fallbackTransition: {
          fromProvider: switchedFrom?.provider ?? lastDispatchedCandidate?.provider ?? params.provider,
          fromModel: switchedFrom?.model ?? lastDispatchedCandidate?.model ?? params.model,
          toProvider: candidate.provider,
          toModel: candidate.model,
          // The headline reason belongs to the model the chat fell FROM, and is
          // read out of that model's own trace row -- the row the WHY leads
          // with -- so the card's two lines can never name different causes.
          // Before 2026-08-31 the never-dispatched arm hard-coded a context-size
          // reason, on the assumption that a fit deferral was the only way to
          // reach a fallback without dispatching; a rate-limited primary then
          // read "Selected model context too small" while its own Why said
          // "rate-limited, about 23 days to go" (mai, session 073803f1). A
          // genuine fit deferral still lands on the same string, from its row's
          // reason and measurement note.
          reason: switchedFrom
            ? formatFallbackAttemptReason(switchedFromAttempt)
            : lastDispatchedCandidate === undefined
              ? formatSelectedModelDisplacementReason({ steps: trace, chosenRef, now })
              : formatFallbackAttemptReason(lastDispatchedAttempt),
          trace,
          why: explained.why,
          errors: explained.errors,
          remedy: explained.remedy,
          attempt: fallbackTransitionAttempt,
        },
      };
    }
    const switchThinkLevel = switchThinkLevels.get(candidate);
    if (switchThinkLevel) {
      runOptions = { ...runOptions, thinkLevel: switchThinkLevel };
    }
    if (poolRefreshedOnSwitch) {
      runOptions = { ...runOptions, poolId: activePoolId };
    }
    lastDispatchedCandidate = candidate;
    const attemptRun = await runFallbackAttempt({
      run: params.run,
      provider: dispatchProvider,
      model: candidate.model,
      attempts,
      options: runOptions,
    });
    if (candidateTimer) {
      clearTimeout(candidateTimer);
    }
    if (candidateTimedOut) {
      // The abort can settle as either a rejection or a resolved timeout
      // result. Check our timer before treating a resolved value as candidate
      // success, otherwise the opt-in bound silently stops the fallback chain.
      const timeoutMsg = `Fallback candidate ${candidate.provider}/${candidate.model} exceeded ${candidateTimeoutMs}ms; moving to next candidate`;
      const timeoutError = "error" in attemptRun ? attemptRun.error : new Error(timeoutMsg);
      lastError = timeoutError;
      const timeoutAttempt: FallbackAttempt = {
        provider: candidate.provider,
        model: candidate.model,
        error: timeoutMsg,
        reason: "timeout",
        dispatched: true,
      };
      attempts.push(timeoutAttempt);
      lastDispatchedAttempt = timeoutAttempt;
      logModelFallbackDecision({
        decision: "candidate_failed",
        runId: params.runId,
        requestedProvider: params.provider,
        requestedModel: params.model,
        candidate,
        attempt: i + 1,
        total: candidates.length,
        reason: "timeout",
        error: timeoutMsg,
        nextCandidate: candidates[i + 1],
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
      await params.onError?.({
        provider: candidate.provider,
        model: candidate.model,
        error: timeoutError,
        attempt: i + 1,
        total: candidates.length,
      });
      continue;
    }
    if ("success" in attemptRun) {
      if (i > 0 || attempts.length > 0 || attemptedDuringCooldown) {
        // On candidate_succeeded, `reason` answers the operator's actual
        // question -- why did THIS model serve instead of the one requested --
        // taken from the requested model's own failed attempt, or from its
        // fit deferral, which produces no attempt at all. Absent when the
        // requested model itself served: a late success is not a displacement
        // (#497 -- the line read reason=unknown while the walk knew).
        const requestedDisplacedReason = requestedModel
          ? undefined
          : (attempts.find((a) => a.provider === params.provider && a.model === params.model)?.reason ??
            (requestedPrimaryDeferredOnFit ? "context_too_small" : undefined));
        logModelFallbackDecision({
          decision: "candidate_succeeded",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          ...(requestedDisplacedReason ? { reason: requestedDisplacedReason } : {}),
          previousAttempts: attempts,
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
        });
      }
      const notFoundAttempt = i > 0 ? attempts.find((a) => a.reason === "model_not_found") : undefined;
      if (notFoundAttempt) {
        log.warn(
          `Model "${sanitizeForLog(notFoundAttempt.provider)}/${sanitizeForLog(notFoundAttempt.model)}" not found. Fell back to "${sanitizeForLog(candidate.provider)}/${sanitizeForLog(candidate.model)}".`,
        );
      }
      return attemptRun.success;
    }
    const err = attemptRun.error;
    if (isModelSwitchRequest(err)) {
      // The agent switched its own model mid-turn and the turn paused at a
      // safe seam. Run the target next; it resumes the persisted turn. Not a
      // failure: no attempt row, no account marks, no transition card.
      if (params.resolvePoolId) {
        const refreshedPoolId = params.resolvePoolId();
        const prevNorm = activePoolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
        const nextNorm = refreshedPoolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
        if (nextNorm !== prevNorm) {
          activePoolId = refreshedPoolId;
          activeNamedProfileId = undefined;
          poolRefreshedOnSwitch = true;
        }
      }
      const target: ModelCandidate = { provider: err.target.provider, model: err.target.model };
      if (err.target.thinkLevel) {
        switchThinkLevels.set(target, err.target.thinkLevel);
      }
      const back: ModelCandidate = { provider: candidate.provider, model: candidate.model };
      switchQueued.add(target);
      switchQueued.add(back);
      switchTarget = target;
      lastSwitchTarget = target;
      candidates.splice(sourceCandidateIndex, 0, target, back);
      log.info(
        `model switch mid-turn: ${sanitizeForLog(candidate.provider)}/${sanitizeForLog(candidate.model)} -> ` +
          `${sanitizeForLog(target.provider)}/${sanitizeForLog(target.model)}; resuming the turn on it` +
          (params.runId ? ` runId=${params.runId}` : ""),
      );
      continue;
    }
    if (candidate === switchTarget) {
      switchTarget = undefined;
    }
    {
      if (transientProbeProviderForAttempt) {
        const probeFailureReason = describeFailoverError(err).reason;
        if (!shouldPreserveTransientCooldownProbeSlot(probeFailureReason)) {
          cooldownProbeUsedProviders.add(transientProbeProviderForAttempt);
        }
      }
      // Context overflow errors should be handled by the inner runner's
      // compaction/retry logic, not by model fallback.  If one escapes as a
      // throw, rethrow it immediately rather than trying a different model
      // that may have a smaller context window and fail worse.
      const errMessage = err instanceof Error ? err.message : String(err);
      // The instance is draining for a restart (#542). No other model and no
      // other account can serve either, so walking the rest of the chain only
      // manufactures "All models failed (N)" for a condition that is not about
      // models at all. Record one truthful row and stop. Nothing benches: the
      // reason's policy row is all-false.
      if (isGatewayDrainingError(err)) {
        lastError = err;
        const drainCause = getGatewayDrainCause();
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error: errMessage,
          reason: "gateway_restarting",
          ...(drainCause ? { drainCause } : {}),
        });
        break;
      }
      if (isLikelyContextOverflowError(errMessage)) {
        lastError = err;
        const overflowAttempt: FallbackAttempt = {
          provider: candidate.provider,
          model: candidate.model,
          error: errMessage,
          reason: "unknown",
          dispatched: true,
        };
        attempts.push(overflowAttempt);
        lastDispatchedAttempt = overflowAttempt;
        break;
      }
      const normalized =
        coerceToFailoverError(err, {
          provider: candidate.provider,
          model: candidate.model,
        }) ?? err;

      // Even unrecognized errors should not abort the fallback loop when
      // there are remaining candidates.  Only abort/context-overflow errors
      // (handled above) are truly non-retryable.
      const isKnownFailover = isFailoverError(normalized);
      lastError = isKnownFailover ? normalized : err;
      const described = describeFailoverError(normalized);
      // Some failures are about THIS INSTANCE, not about the candidate that
      // happened to raise them: a drain (#542), or a broken local
      // configuration (#715). Every remaining candidate would fail the same
      // way in the same few milliseconds, so walking on only manufactures
      // "All models failed (N)" for a condition no model can fix, marks
      // healthy candidates failed and -- through the reason each row carries
      // -- cools the accounts behind them. Canon says which reasons behave
      // this way; record one truthful row and stop. Nothing benches: their
      // policy rows are all-false. `dispatched` is deliberately unset because
      // no provider was contacted, so the trace reads "skipped", not "failed".
      if (doesReasonStopWalk(described.reason)) {
        const haltingAttempt: FallbackAttempt = {
          provider: candidate.provider,
          model: candidate.model,
          error: described.message,
          reason: described.reason ?? "unknown",
          ...(described.status !== undefined ? { status: described.status } : {}),
          ...(described.code !== undefined ? { code: described.code } : {}),
        };
        attempts.push(haltingAttempt);
        logModelFallbackDecision({
          decision: "candidate_failed",
          runId: params.runId,
          requestedProvider: params.provider,
          requestedModel: params.model,
          candidate,
          attempt: i + 1,
          total: candidates.length,
          reason: described.reason,
          status: described.status,
          code: described.code,
          error: described.message,
          isPrimary,
          requestedModelMatched: requestedModel,
          fallbackConfigured: hasFallbackCandidates,
        });
        break;
      }
      if (described.reason === "model_not_found") {
        if (shouldFlagRouteCandidateUnavailable(candidate, normalized)) {
          // Feed the Model Router so future resolutions skip this model until a
          // model/provider change purges the flag (routing store, not memory).
          markRouteModelUnavailable(candidate.provider, candidate.model);
        } else {
          const actual = isFailoverError(normalized)
            ? `${normalized.provider ?? "unknown"}/${normalized.model ?? "unknown"}`
            : "unknown";
          log.warn(
            `not flagging route candidate ${sanitizeForLog(candidate.provider)}/${sanitizeForLog(candidate.model)} unavailable: dispatched failure identified ${sanitizeForLog(actual)}`,
          );
        }
      }
      // A refused recommendation is answered by the same provider's next model, in this turn. Only a refusal of the
      // model moves it: a limit or an outage walks the chain as it always has.
      const nextRecommended =
        !params.pickedModel && isModelRefusalReason(described.reason) ? params.nextRecommendedModel?.() : undefined;
      const recommendationMoved =
        nextRecommended !== undefined &&
        nextRecommended.provider === candidate.provider &&
        !candidates.some((entry) => sameModelCandidate(entry, nextRecommended));
      if (recommendationMoved) {
        candidates.splice(sourceCandidateIndex, 0, {
          provider: nextRecommended.provider,
          model: nextRecommended.model,
        });
      }
      // Refresh volatile usageStats written during this attempt (e.g. a per-model or
      // account cooldown recorded by the runner) so both the attempt metadata and later
      // candidates in this walk see the latest cooldown horizon.
      if (authStore && params.agentDir) {
        try {
          // whole-scan: allowed because refresh runs only after a failed candidate; N is bounded by the fallback chain length
          const fresh = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
          if (fresh?.usageStats) {
            authStore.usageStats = fresh.usageStats;
          }
        } catch {
          // Fail-open: keep the existing snapshot.
        }
      }
      const failedNow = Date.now();
      const failedUntil = (() => {
        if (described.reason !== "rate_limit" && described.reason !== "overloaded") {
          return undefined;
        }
        if (
          typeof described.retryAfterMs === "number" &&
          Number.isFinite(described.retryAfterMs) &&
          described.retryAfterMs > 0
        ) {
          return failedNow + described.retryAfterMs;
        }
        if (authStore && activeCandidateProfileIds.length > 0) {
          const soonest = getSoonestCooldownExpiry(authStore, activeCandidateProfileIds, candidate.model, failedNow);
          if (soonest !== null && Number.isFinite(soonest) && soonest > failedNow) {
            return soonest;
          }
        }
        return undefined;
      })();
      const failedLimitMeta =
        described.reason === "rate_limit"
          ? rateLimitAttemptMeta({
              authStore,
              profileIds: activeCandidateProfileIds,
              modelId: candidate.model,
              now: failedNow,
              turnContext: params.turnContext,
            })
          : {};
      const failedAttempt: FallbackAttempt = {
        provider: candidate.provider,
        model: candidate.model,
        error: recommendationMoved ? modelNotOfferedText(candidate.provider, candidate.model) : described.message,
        reason: described.reason ?? "unknown",
        status: described.status,
        code: described.code,
        dispatched: true,
        ...(recommendationMoved ? { recommendationMoved: true as const } : {}),
        ...(failedUntil !== undefined ? { until: failedUntil } : {}),
        ...failedLimitMeta,
      };
      attempts.push(failedAttempt);
      lastDispatchedAttempt = failedAttempt;
      logModelFallbackDecision({
        decision: "candidate_failed",
        runId: params.runId,
        requestedProvider: params.provider,
        requestedModel: params.model,
        candidate,
        attempt: i + 1,
        total: candidates.length,
        reason: described.reason,
        status: described.status,
        code: described.code,
        error: described.message,
        nextCandidate: candidates[i + 1],
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
      await params.onError?.({
        provider: candidate.provider,
        model: candidate.model,
        error: isKnownFailover ? normalized : err,
        attempt: i + 1,
        total: candidates.length,
      });
    }
  }

  // Terminal run failure: every candidate failed, was skipped, or the current
  // candidate hit a non-retryable context overflow. Assistant agent_end errors
  // are attempt-level, so this shared exhausted boundary emits the one run-level
  // error. Command/auto-reply boundaries may defer its delivery while they
  // persist the input or retry a complete fallback cycle.
  const formatModelAttempt = (attempt: FallbackAttempt) =>
    `${attempt.provider}/${attempt.model}: ${attempt.error}${attempt.reason ? ` (${attempt.reason})` : ""}`;
  const rawError = buildFallbackFailureSummaryText({
    attempts,
    candidates,
    label: "models",
    formatAttempt: formatModelAttempt,
  });
  const isExplicitlyOutside = params.turnContext?.outside === true || currentTurnUseScope()?.outside === true;
  const terminalPoolHint = resolveTerminalPoolHint({ poolId: activePoolId, outside: isExplicitlyOutside });
  const terminalFailure = createModelFallbackFailureError({
    message: rawError,
    attempts,
    // A fallback that was configured but is kept out of automatic use is still configured.
    fallbackConfigured: hasFallbackCandidates || notRoutableCandidates.length > 0,
    requestedRef: `${params.provider}/${params.model}`,
    priorTrace: [...priorTrace, ...deferredTraceRows()],
    // Keys kept out of automatic use name the operator's accounts, a /model pick and the Used for panel: the operator's
    // to act on. An outsider's turn (or an unknown one) gets the plain failure only.
    ...(effectiveTurnUseContext(params.turnContext).outside
      ? {}
      : { keysThatCouldServe: resolveKeysThatCouldServe({ store: authStore, attempts }) }),
    // A provider passed over as not routable is named by the key sentence, not offered as "outside the chain".
    availableProviderIds: isExplicitlyOutside
      ? []
      : resolveAvailableProvidersOutsideChain({
          cfg: params.cfg,
          authStore,
          candidates: [...candidates, ...notRoutableCandidates],
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        }),
    poolHint: terminalPoolHint,
    retryAfterMs: resolveTerminalRetryAfterMs({
      authStore,
      candidates: consideredCandidates,
    }),
    lastError,
  });
  if (params.runId) {
    const nowEnded = Date.now();
    const cooldownResetAt = resolveCooldownWaitResetAt(terminalFailure, nowEnded);
    emitAgentEvent({
      runId: params.runId,
      stream: "lifecycle",
      data: {
        phase: "error",
        endedAt: nowEnded,
        error: formatTerminalModelFailureForUser(terminalFailure),
        rawError,
        modelFailure: serializeTerminalModelFailure(terminalFailure),
        ...(cooldownResetAt !== undefined ? { cooldownResetAt } : {}),
      },
    });
  }
  throw terminalFailure;
}

/**
 * Why a media candidate is passed over: every account of its provider is
 * unavailable in the shared account store. The same words the chat walk uses
 * for the same state (`resolveCooldownDecision`).
 */
function describeUnavailableMediaProvider(params: {
  provider: string;
  modelId?: string;
  authStore: ReturnType<typeof ensureAuthProfileStore>;
  profileIds: string[];
  now: number;
}): { reason: FailoverReason; error: string; until?: number } {
  const reason =
    resolveProfilesUnavailableReason({
      store: params.authStore,
      profileIds: params.profileIds,
      modelId: params.modelId,
      now: params.now,
    }) ?? "unknown";
  const soonest = getSoonestCooldownExpiry(params.authStore, params.profileIds, params.modelId, params.now);
  const until = soonest !== null && Number.isFinite(soonest) ? { until: soonest } : {};
  if (isPersistentProviderAuthReason(reason)) {
    return { reason, error: `Provider ${params.provider} has ${reason} issue (skipping all models)`, ...until };
  }
  const usageDetail = describeUnavailableAccounts({
    store: params.authStore,
    profileIds: params.profileIds,
    providerLabel: providerDisplayName(params.provider),
    ...(params.modelId ? { modelId: params.modelId } : {}),
    now: params.now,
  }).message;
  return {
    reason,
    error: usageDetail
      ? `Provider ${params.provider} is in cooldown: ${usageDetail}`
      : `Provider ${params.provider} is in cooldown (all profiles unavailable)`,
    ...until,
  };
}

/**
 * The model walk for media read-back (the image and PDF tools).
 *
 * It reads and writes the same account store as the chat walk. Until the
 * v0.3.280 shakedown it did neither: an Anthropic organisation that refuses
 * OAuth answered every image and PDF call with a 403
 * (`oauth_not_allowed_for_organization`), the chat walk had already disabled
 * that account for it (`auth_permanent`), and media asked it first anyway, on
 * every call, before falling back to the next provider. Now a provider whose
 * accounts are all unavailable is passed over while a later candidate remains
 * (the last one is still tried, so a single-provider setup can recover), and a
 * failure is reported against the account the call used, so the next media
 * call, and the next chat turn, know.
 *
 * `agentDir` names the account store; without it the walk behaves as before.
 *
 * The account order names the kind it chooses for (`kind`: describing images,
 * or reading PDFs; canon/account-routability.ts), so where a provider has an
 * account the kind may use by itself, a key kept out of the kind beside it is
 * neither counted nor reported against. Each caller names its kind, the same
 * one its own key pick names, so the walk's cooldown check and its failure
 * bookkeeping read the account the call runs on.
 */
export async function runWithImageModelFallback<T>(params: {
  cfg: PlayerOneConfig | undefined;
  modelOverride?: string;
  agentDir?: string;
  /** The kind the media call chooses an account for: the kind its own key pick names. */
  kind: Extract<RoutableKind, "image-description" | "pdf-reading">;
  /**
   * Whether the operator allowed a candidate for the kind. It, and the model the call names (`modelOverride`, the
   * first candidate), are chosen on purpose; every other candidate (the list's rows, configured fallbacks) is chosen
   * by itself, so a provider with no account used automatically for the kind is passed over without a call, never run
   * on a kept-out key. `run` is told which, for the call's own key pick.
   */
  onPurpose?: (provider: string, model: string) => boolean;
  run: (provider: string, model: string, attempt: { onPurpose: boolean; allowed?: boolean }) => Promise<T>;
  onError?: ModelFallbackErrorHandler;
}): Promise<ModelFallbackRunResult<T>> {
  const candidates = resolveImageFallbackCandidates({
    cfg: params.cfg,
    modelOverride: params.modelOverride,
  });
  if (candidates.length === 0) {
    throw new Error(
      "No image model configured. Set agents.defaults.imageModel.primary or agents.defaults.imageModel.fallbacks.",
    );
  }
  const authStore = params.agentDir ? ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }) : null;
  // The pool the call pays from, the turn's (`TurnUseContext.poolId`), as its key pick reads it
  // (`resolveApiKeyForProvider`): the walk counts and reports against that pool's accounts only, so a refusal for a
  // provider the pool does not hold never benches another pool's account that was never called.
  const turnPoolId = effectiveTurnUseContext(undefined).poolId;

  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    // A model the operator turned off for the kind serves nothing there, the one the call names included.
    if (isTurnedOffForKind(params.kind, modelKey(candidate.provider, candidate.model))) {
      const error = turnedOffRefusal(params.kind, modelKey(candidate.provider, candidate.model));
      attempts.push({ provider: candidate.provider, model: candidate.model, error });
      lastError = new Error(error);
      continue;
    }
    // The model the call names is on purpose. One the operator allowed is the list's own choice: a kept-out account
    // serves it only if it cannot bill (Frank, 2026-11-16).
    const onPurpose = i === 0 && Boolean(params.modelOverride?.trim());
    const allowed = !onPurpose && params.onPurpose?.(candidate.provider, candidate.model) === true;
    const ordered = authStore
      ? resolveAuthProfileOrderForUse({
          cfg: params.cfg,
          store: authStore,
          provider: candidate.provider,
          modelId: candidate.model,
          routableFor: params.kind,
          use: onPurpose ? "on-purpose" : allowed ? "allowed" : "automatic",
          ...(turnPoolId ? { poolId: turnPoolId } : {}),
        })
      : { order: [] };
    if (ordered.refused) {
      // Chosen by itself, and every account it could take is kept out of the kind: not called at all.
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: new AccountKeptOutError(candidate.provider, params.kind).message,
      });
      continue;
    }
    const profileIds = ordered.order;
    const availableProfileIds = authStore
      ? profileIds.filter((id) => !isProfileUnavailableForModel(authStore, id, candidate.model))
      : [];
    if (authStore && profileIds.length > 0 && availableProfileIds.length === 0 && i < candidates.length - 1) {
      const unavailable = describeUnavailableMediaProvider({
        provider: candidate.provider,
        modelId: candidate.model,
        authStore,
        profileIds,
        now: Date.now(),
      });
      attempts.push({ provider: candidate.provider, model: candidate.model, ...unavailable });
      continue;
    }
    const attemptRun = await runFallbackAttempt({
      run: (provider, model) => params.run(provider, model, { onPurpose, ...(allowed ? { allowed: true } : {}) }),
      ...candidate,
      attempts,
    });
    if ("success" in attemptRun) {
      return attemptRun.success;
    }
    {
      const err = attemptRun.error;
      lastError = err;
      // The account the call used is the first available one in the order
      // `resolveApiKeyForProvider` walks, which is how media resolves its key.
      const usedProfileId = availableProfileIds[0];
      if (authStore && usedProfileId) {
        await createProviderAccountFailureReporter({
          provider: candidate.provider,
          profileId: usedProfileId,
          modelId: candidate.model,
          store: authStore,
          cfg: params.cfg,
          agentDir: params.agentDir,
        })
          .report(err)
          .catch(() => {
            // Bookkeeping is best effort; the fallback walk goes on regardless.
          });
      }
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: err instanceof Error ? err.message : String(err),
        dispatched: true,
      });
      await params.onError?.({
        provider: candidate.provider,
        model: candidate.model,
        error: err,
        attempt: i + 1,
        total: candidates.length,
      });
    }
  }

  throwFallbackFailureSummary({
    attempts,
    candidates,
    lastError,
    label: "image models",
    formatAttempt: (attempt) => `${attempt.provider}/${attempt.model}: ${attempt.error}`,
  });
}
