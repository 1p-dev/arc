import type { ThinkLevel } from "../auto-reply/thinking.js";
import type { RoutableKind } from "../canon/account-routability.js";
import {
  type DisplacementError,
  explainDisplacement,
  formatDisplacementDetail,
  formatSelectedModelDisplacementReason,
  type TraceStep,
} from "../canon/displacement.js";
import { isPlayerOneTrialAccount, isPlayerOneTrialProvider } from "../canon/player-one-plans.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import { doesReasonStopWalk, isModelRefusalReason, isPersistentProviderAuthReason } from "../canon/reason-policy.js";
import { capabilitiesDeclareNoToolUse } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../config/model-input.js";
import type { ModelCapabilityGrade } from "../config/types.models.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { computeUsageRateLimitBackoffMs, PROVIDER_USAGE_POLICIES } from "../infra/provider-usage.orchestrator.js";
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
  accountUseSubject,
  everyAccountOffInArc,
  firstTurnRefusalOf,
  isRouterConnectionAccount,
} from "./auth-profiles/account-use-refusal.js";
import {
  evaluateStoredCredentialEligibility,
  isManagedInfrastructureCredential,
} from "./auth-profiles/credential-state.js";
import {
  credentialExtensionState,
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
  formatMissingExtensionFallbackRefusal,
  mayCredentialExtensionServe,
} from "./auth-profiles/extension-ready.js";
import { asksHeldAccountAtRest, type HeldAccount } from "./auth-profiles/held-account.js";
import { keepChatOnItsAccount } from "./auth-profiles/kept-account.js";
import { storedProfileBill } from "./auth-profiles/may-bill.js";
import {
  getActiveModelCooldown,
  isNoLimitReason,
  isProfileModelInCooldown,
  normalizeModelCooldownKey,
} from "./auth-profiles/model-cooldowns.js";
import { accountOffMessage, isOverrideInActivePool, namedAccountOff } from "./auth-profiles/named-account-off.js";
import { isProfileUnavailableForModel, isVirtualConnectionUnreachable } from "./auth-profiles/order.js";
import {
  parsePinnedModelOverride,
  payerAffinityGroupKey,
  resolvePayerAffinityProfilesForSet,
} from "./auth-profiles/payer-affinity.js";
import {
  pickedAccountExtensionFailure,
  pickedAccountUnableToServe,
} from "./auth-profiles/picked-account-extension-failure.js";
import { AccountKeptOutError, type OnlyWhenPickedRefusal, onlyWhenPickedMessage } from "./auth-profiles/routability.js";
import { providerKeepsOneAccount } from "./auth-profiles/stays-on-account.js";
import { withAuthProfileStoreReadScope } from "./auth-profiles/store.js";
import { withTurnAccounts } from "./auth-profiles/turn-accounts.js";
import type { AuthProfileStore, ProfileModelCooldown } from "./auth-profiles/types.js";
import { describeUnavailableAccounts } from "./auth-profiles/unavailable-accounts.js";
import {
  clearProfileModelCooldown,
  isProfileInUsageCooldown,
  restoreProfileModelCooldown,
  usageAccountLabel,
} from "./auth-profiles/usage.js";
import { isVirtualAccountCredential, virtualAccountServesModel } from "./auth-profiles/virtual-account-fields.js";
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
  cliBackendRefusedInPool,
  describeCliBackendRefusal,
  reportCliBackendRefusal,
} from "./model-fallback-cli-pools.js";
import {
  createModelFallbackFailureError,
  formatTerminalModelFailureForUser,
  notOfferedCardWords,
  resolveCooldownWaitResetAt,
  sanitizeAttemptsForSandboxedDetails,
  serializeTerminalModelFailure,
  toFallbackTraceSteps,
} from "./model-fallback-failure.js";
import { logModelFallbackDecision } from "./model-fallback-observation.js";
import { passOverNotRoutableFallbacks } from "./model-fallback-routable.js";
import {
  CLI_BACKEND_WITH_POOLS_CODE,
  type FallbackAttempt,
  type ModelCandidate,
  PROVIDER_SWITCHED_OFF_CODE,
  type RouteNamedAccount,
  ROUTER_MODEL_NOT_PICKED_CODE,
} from "./model-fallback.types.js";
import { modelNotOfferedText } from "./model-not-offered.js";
import { recordModelRefusal } from "./model-refusal.js";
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
import { modelCarriesTurn } from "./no-answer/carries.js";
import { describeNoAnswer } from "./no-answer/index.js";
import { forgetTurnActed, noteTurnActed, turnMayHaveActed } from "./no-answer/turn-acted.js";
import { isTrialNoAnswerCause } from "./no-answer/types.js";
import { noModelToRunOnFailure } from "./no-model-failure.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { didAgentRunAnswerSuccessfully, isLikelyContextOverflowError } from "./pi-embedded-helpers.js";
import { isModelSwitchRequest } from "./pi-embedded-runner/run/model-switch-seam.js";
import { playerOnePlanUsedUpWhileResting } from "./player-one-plan-resting.js";
import {
  chatProviderOffFailure,
  isProviderOffFailure,
  providerOffFailure,
  switchedOffProviderOf,
} from "./provider-off.js";
import { describeProviderNotInPool } from "./providers/provider-access-message.js";
import { providerDisplayName } from "./providers/provider-issue.js";
import { ensureVirtualAccountAdapterLoaded, getVirtualAccountAdapter } from "./providers/virtual-account-adapter.js";
import { type ChatRowJudge, readChatRowJudge } from "./routing/chat-row-routability.js";
import { turnedOffRefusal } from "./routing/kind-resolver.js";
import { isTurnedOffForKind } from "./routing/kind-sources.js";
import { ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "./routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, isHardPoolFenceId, UNREADABLE_ACCOUNT_POOL_ID } from "./routing/pools-store.js";
import {
  formatRemovedPinnedAccountRefusal,
  formatRemovedRouteAccountRefusal,
  isProfileIdForProvider,
  isRemovedAccountErrorCode,
  REMOVED_ACCOUNT_ERROR_CODE,
  REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
  removedDirectAccountRecordIfSingleStore,
  removedRouteAccountRecord,
} from "./routing/removed-account-refusal.js";
import type { RemovedAccount } from "./routing/removed-accounts.js";
import {
  getPrimedCapabilities,
  getPrimedContextWindow,
  getPrimedInputModalities,
  markRouteModelUnavailable,
  resolveRoute,
} from "./routing/router.js";
import { sandboxedAccountRef, withStandInsInErrors } from "./tools/sandboxed-profile-ids.js";
import {
  currentTurnUseScope,
  effectiveTurnUseContext,
  refusalMayNameAccounts,
  runForSandboxedReader,
} from "./turn-use-scope.js";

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
  attempts: ReadonlyArray<{ reason?: string | null; code?: string | null; recommendationMoved?: true }>,
): boolean {
  const first = attempts.find((attempt) => attempt.recommendationMoved !== true);
  if (!first) {
    return false;
  }
  if (attempts.some((attempt) => isRemovedAccountErrorCode(attempt.code))) {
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
  /** This model stands in for the one the turn started on, which was refused (`AttemptThinkingParams.standIn`). */
  standIn?: true;
  /** Transition being attempted after the selected model failed. */
  fallbackTransition?: ModelFallbackTransition;
  /** Another candidate is still queued behind this one (`RunEmbeddedPiAgentParams.callerHasNextCandidate`). */
  hasNextCandidate?: true;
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
  /** `allowedProfileIds` is in the order to ask them. */
  allowedInOrder?: true;
  /** Set only for the route's first entry. Callers forward it to the run. */
  routeAccount?: RouteNamedAccount;
  /** The picked account this candidate is held to while it can't run. Callers forward it to the run. */
  pickedAccountId?: string;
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
  /** `ModelFallbackRunOptions.routeAccount`, for the account the compaction pays from. */
  routeAccount?: RouteNamedAccount;
  /** `ModelFallbackRunOptions.operatorPickedModel`, for the same account order in the compaction. */
  operatorPickedModel?: boolean;
  /** `ModelFallbackRunOptions.pickedAccountId`, for the same. */
  pickedAccountId?: string;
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
        ...(candidate.allowedInOrder ? { allowedInOrder: true as const } : {}),
        ...(candidate.routeProfileId ? { routeProfileId: candidate.routeProfileId } : {}),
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
/** Auto's, an agent's or a rule's pin on `<router>/<model>`, which only the operator's own pick may run. */
function routerPinNeedsOperatorRefusal(provider: string, model: string): string {
  return (
    `Model "${provider}/${model}" runs only through the router itself, and only the operator's own pick may use it: ` +
    `this chat's model was chosen by Auto, an agent or a routing rule. Pick the model by hand, or ask the operator to pick it. ` +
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
  /** `primaryAllowedProfileIds` is in the order to ask them. */
  primaryAllowedInOrder?: boolean;
  /** The account the route names for the primary candidate. */
  primaryRouteProfileId?: string;
  /** Optional explicit fallbacks list; when provided (even empty), replaces the fallbacks the router gives for an empty context. */
  fallbacksOverride?: string[];
  /** The one rule for a chat row, for the subscription step. */
  judge?: ChatRowJudge;
  /** The requested model is the chat's pick (a pin), not a route's row: it rotates through every account first. */
  pickedModel?: boolean;
  /** Optional agentDir for resolving virtual account router connections when merging adjacent siblings. */
  agentDir?: string;
  /** `RunWithModelFallbackParams.ownMessage`, for a turn with no model to run on. */
  ownMessage?: boolean;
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
    throw noModelToRunOnFailure(params.cfg, undefined, params.ownMessage);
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
      ? {
          ...normalizedPrimary,
          allowedProfileIds: [...new Set(primaryAllowed)],
          ...(params.primaryAllowedInOrder ? { allowedInOrder: true as const } : {}),
          ...(params.primaryRouteProfileId ? { routeProfileId: params.primaryRouteProfileId } : {}),
        }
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
type TrialModelCooldownProbeEntry = {
  /** Consecutive probe failures during the current pause (0 while initial probe is in flight). */
  failures: number;
  /** Earliest epoch ms when the next probe may run (bounded by usage refresh's floor & backoff ladder). */
  nextProbeAt: number;
  /** Last update time for TTL pruning. */
  updatedAt: number;
};
const trialModelCooldownProbes = new Map<string, TrialModelCooldownProbeEntry>();
const TRIAL_USAGE_POLICY = PROVIDER_USAGE_POLICIES["player-one-provider"];
const MIN_PROBE_INTERVAL_MS = 30_000; // 30 seconds between probes per key
const PROBE_MARGIN_MS = 2 * 60 * 1000;
const PROBE_SCOPE_DELIMITER = "::";
const PROBE_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PROBE_KEYS = 256;

function resolveProbeThrottleKey(provider: string, agentDir?: string): string {
  const scope = (agentDir ?? "").trim();
  return scope ? `${scope}${PROBE_SCOPE_DELIMITER}${provider}` : provider;
}

function resolveTrialProbeKey(profileId: string, modelId: string): string {
  const modelKey = normalizeModelCooldownKey(modelId);
  return `${profileId}${PROBE_SCOPE_DELIMITER}${modelKey}`;
}

function isTrialProbeSuccessfulResult(result: unknown): boolean {
  if (typeof result !== "object" || result === null) {
    return true;
  }
  if (
    "meta" in result &&
    typeof (result as { meta?: unknown }).meta === "object" &&
    (result as { meta?: unknown }).meta !== null
  ) {
    return didAgentRunAnswerSuccessfully(result as Parameters<typeof didAgentRunAnswerSuccessfully>[0]);
  }
  if ("payloads" in result && Array.isArray((result as { payloads?: unknown }).payloads)) {
    return didAgentRunAnswerSuccessfully({
      payloads: (result as { payloads: readonly unknown[] }).payloads,
      meta: {},
    });
  }
  return true;
}

function pruneTrialProbeState(now: number): void {
  for (const [key, entry] of trialModelCooldownProbes) {
    if (!Number.isFinite(entry.updatedAt) || now - entry.updatedAt > PROBE_STATE_TTL_MS) {
      trialModelCooldownProbes.delete(key);
    }
  }
  while (trialModelCooldownProbes.size > MAX_PROBE_KEYS) {
    let oldestKey: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [key, entry] of trialModelCooldownProbes) {
      if (entry.updatedAt < oldestTs) {
        oldestTs = entry.updatedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) {
      break;
    }
    trialModelCooldownProbes.delete(oldestKey);
  }
}

/**
 * Free-trial long-pause probe gate (allows one probe of one resting account):
 * - free-trial provider only, primary candidate only, no fallback candidates (never by switching model or provider);
 * - attended turns only (`!turnContext?.unattended` — excludes scheduled jobs, crons, heartbeats, and runtime system
 *   entries; non-unattended agent and contact turns share the same per-account+model backoff);
 * - every account that could answer is resting (caller already checked `!isAnyProfileAvailable`);
 * - one non-billing trial account resting strictly on an active busy `modelCooldown` (never used-up, disabled,
 *   auth-failed, or billable);
 * - keyed per `(profileId, modelId)` across all agents and bounded by `PROVIDER_USAGE_POLICIES["player-one-provider"]`
 *   (`5m -> 10m -> 20m -> 40m -> 60m` cap).
 */
function pickTrialModelCooldownProbeProfile(params: {
  candidate: ModelCandidate;
  isPrimary: boolean;
  hasFallbackCandidates: boolean;
  now: number;
  authStore: ReturnType<typeof ensureAuthProfileStore>;
  profileIds: string[];
  turnContext?: TurnUseContext;
}): string | undefined {
  if (
    !params.isPrimary ||
    params.hasFallbackCandidates ||
    params.turnContext?.unattended === true ||
    !isPlayerOneTrialProvider(params.candidate.provider)
  ) {
    return undefined;
  }
  pruneTrialProbeState(params.now);
  const initialFloorMs = computeUsageRateLimitBackoffMs(TRIAL_USAGE_POLICY, 1);
  for (const profileId of params.profileIds) {
    if (
      !isPlayerOneTrialAccount(profileId) ||
      storedProfileBill(params.authStore, profileId, params.candidate.model, params.candidate.provider) !==
        "cannot_bill" ||
      isProfileInCooldown(params.authStore, profileId, params.now) ||
      isProfileInUsageCooldown(params.authStore, profileId, params.now)
    ) {
      continue;
    }
    const cooldown = getActiveModelCooldown(params.authStore, profileId, params.candidate.model, params.now);
    if (!cooldown || isNoLimitReason(cooldown.reason)) {
      continue;
    }
    const key = resolveTrialProbeKey(profileId, params.candidate.model);
    const entry = trialModelCooldownProbes.get(key);
    if (entry) {
      if (params.now < entry.nextProbeAt) {
        continue;
      }
    } else {
      const lastFailureAt = params.authStore.usageStats?.[profileId]?.lastFailureAt;
      if (
        typeof lastFailureAt === "number" &&
        Number.isFinite(lastFailureAt) &&
        params.now < lastFailureAt + initialFloorMs
      ) {
        continue;
      }
    }
    return profileId;
  }
  return undefined;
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
  trialModelCooldownProbes,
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
      trialModelCooldownProbeProfileId?: string;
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
  /** The walk runs for a sandboxed session: the limited account is named by its stand-in. */
  sandboxed?: boolean;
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
  const label = params.sandboxed
    ? sandboxedAccountRef(soonestProfileId)
    : usageAccountLabel(authStore, soonestProfileId);
  return {
    limitScope: "model",
    ...(label ? { accountLabel: label } : {}),
    ...(cooldownReason ? { cooldownReason } : {}),
  };
}

/** Failures that are the account's own: its sign-in or key, or a suspension by its provider. */
const ACCOUNT_FAULT_REASONS: ReadonlySet<string> = new Set(["auth", "auth_permanent", "session_expired", "suspended"]);

/**
 * The account named for the turn, as a refusal names it, on an attempt that failed for the account's own fault: the
 * error says so, or the store does. Another account's failure doesn't name it. Its own reason goes with it, since the
 * attempt's can be that of the other accounts asked with it.
 */
function namedAccountMeta(params: {
  authStore: AuthProfileStore | null;
  profileId: string | undefined;
  candidate: ModelCandidate;
  reason: string | null | undefined;
  error?: unknown;
  turnContext?: TurnUseContext;
  sandboxed?: boolean;
}): Pick<FallbackAttempt, "namedAccount" | "namedAccountReason"> {
  const { authStore, profileId, candidate, reason, error } = params;
  const credential = profileId ? authStore?.profiles?.[profileId] : undefined; // secret-scan-ok -- typed runtime value
  if (
    !authStore ||
    !profileId ||
    !credential ||
    !ACCOUNT_FAULT_REASONS.has(reason ?? "") ||
    normalizeProviderIdForAuth(credential.provider) !== normalizeProviderIdForAuth(candidate.provider) ||
    params.sandboxed === true ||
    effectiveTurnUseContext(params.turnContext).outside
  ) {
    return {};
  }
  const cause = isFailoverError(error) ? error.cause : undefined;
  // The failure that names an account: the error itself, or the one it wraps, whose reason can be another.
  const failure = [error, cause].filter(isFailoverError).find((entry) => entry.profileId);
  if (failure && failure.profileId !== profileId) {
    return {};
  }
  const ownReason =
    failure?.reason ??
    resolveProfilesUnavailableReason({ store: authStore, profileIds: [profileId], modelId: candidate.model });
  return ownReason && ACCOUNT_FAULT_REASONS.has(ownReason)
    ? { namedAccount: accountUseSubject(authStore, profileId), namedAccountReason: ownReason }
    : {};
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
  /** The walk runs for a sandboxed session: its account sentences name stand-ins (`describeUnavailableAccounts`). */
  sandboxed?: boolean;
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
      ...(params.sandboxed ? { standIn: sandboxedAccountRef } : {}),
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
  const trialModelCooldownProbeProfileId = pickTrialModelCooldownProbeProfile({
    candidate: params.candidate,
    isPrimary: params.isPrimary,
    hasFallbackCandidates: params.hasFallbackCandidates,
    now: params.now,
    authStore: params.authStore,
    profileIds: params.profileIds,
    turnContext: params.turnContext,
  });
  if (trialModelCooldownProbeProfileId) {
    return probeFloorClosed
      ? declineForProbeFloor(inferredReason)
      : {
          type: "attempt",
          reason: inferredReason,
          markProbe: false,
          trialModelCooldownProbeProfileId,
        };
  }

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
      ...(params.sandboxed ? { standIn: sandboxedAccountRef } : {}),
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
  /**
   * The chat's account at a provider, read when asked (`readChatAccountAt`). For the operator's `<router>/<model>`
   * alone: such a turn is given no account, and stays on this one where the provider allows no move
   * (`auth-profiles/kept-account.ts`). Its fallbacks take the pool's order.
   */
  chatAccountOf?: (provider: string) => string | undefined;
  runId?: string;
  /** The run's agent, named to the operator when a model is refused in a turn nobody watches. */
  agentId?: string;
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
  /** Asked when a draining gateway refuses a turn that had started no model: `FallbackAttempt.messageHeld`. */
  isMessageHeld?: () => boolean | undefined;
  /**
   * Whether the turn ran before this walk, or its message is in the transcript, asked when a draining gateway refuses it.
   * The walk itself knows only which models it started.
   */
  turnAlreadyRan?: () => boolean;
  /**
   * What the caller already decided before this walk -- route-compile drops in
   * chain order (ignored by you, switched off by you, flagged unavailable…) --
   * so the explainer's trace is the turn's WHOLE decision sequence, not just
   * the candidates this walk touched (operator, 2026-08-20: "we tried 4
   * providers, and they all failed, here they are").
   */
  priorTrace?: ReadonlyArray<TraceStep>;
  /**
   * Tell each candidate's run its place in the walk: the model change that led to it, and whether another candidate is
   * queued behind it.
   */
  includeFallbackTransition?: boolean;
  /**
   * The account the user named for this chat (`/model provider/model@profile`),
   * a choice on purpose: it serves even when it is not routable.
   */
  namedProfileId?: string;
  /**
   * The account a person picked for the chat, whether or not the turn was given it. It changes nothing while it can
   * run. While it can't, for want of its extension or of a list that can be read, the turn stops and no other pays.
   */
  pickedProfileId?: string;
  /**
   * Hard payer-affinity profile allowlist for the primary candidate (from a
   * `@profileId` route entry or migrated router pin). Never widens onto direct
   * or other-router accounts.
   */
  primaryAllowedProfileIds?: readonly string[];
  /**
   * The turn is for this account alone (`auth-profiles/held-account.ts`), which `primaryAllowedProfileIds` names: the
   * router's other accounts don't join. Goes with an empty `fallbacksOverride`.
   */
  onlyAccount?: HeldAccount;
  /** `primaryAllowedProfileIds` is in the order to ask them (`routing/route-accounts.ts`). */
  primaryAllowedInOrder?: boolean;
  /** The account the route names for the primary candidate: once it is removed in Arc, only the chat's own answers. */
  primaryRouteProfileId?: string;
  /**
   * The chat's model is Auto's choice: that its provider is switched off is said once, not on every turn, and never as
   * the reader's pin. `told` is what the chat's row says it was told (`from` and `to` as `provider/model`).
   */
  autoPick?: { told?: { from?: string; to?: string } };
  /** The routing rule that chose the run's model, named to the owner when every model fails. */
  ruleId?: string;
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
   * For a turn on a model nobody chose by its exact id (`recommendedModelAfterRefusal`, `resolveNamedModel`): the
   * provider's next model once that one is refused. It is tried before any other provider. Never given for a model a
   * person picked; given for one Auto picked.
   */
  nextRecommendedModel?: () => ModelCandidate | undefined;
  /** The owner's own message starts the turn (`runAnswersOwnersMessage`): a failure card may offer to answer it. */
  ownMessage?: boolean;
  /**
   * The walk runs for a sandboxed session (`agents/sandbox/runtime-status.ts` `sessionSandboxedOrUnknown`): the
   * sentences that name resting accounts name their stand-ins.
   */
  sandboxed?: boolean;
  run: ModelFallbackRunFn<T>;
  onError?: ModelFallbackErrorHandler;
};

/**
 * Whether the run or a compaction found that the picked account can't run. An unreadable extension list is only ever
 * given as the reason for a pick, which may be a newer one than the walk was told of. A missing extension can be any
 * account's, so it has to name the pick.
 */
function endsOnPickedAccount(error: FailoverError, pickedAccountId: string | undefined): boolean {
  return (
    error.code === EXTENSION_STATE_UNREADABLE_ERROR_CODE ||
    (error.code === EXTENSION_NOT_INSTALLED_ERROR_CODE &&
      pickedAccountId !== undefined &&
      error.profileId === pickedAccountId)
  );
}

/** Run a turn on its model, then on the next ones. Its session's lane is kept for it until the walk ends. */
export async function runWithModelFallback<T>(
  params: RunWithModelFallbackParams<T>,
): Promise<ModelFallbackRunResult<T>> {
  forgetTurnActed(params.runId);
  if (params.turnAlreadyRan?.() === true) {
    noteTurnActed(params.runId);
  }
  try {
    return await withTurnAccounts(() => holdLaneForTurn(() => walkModelFallback(params)));
  } finally {
    forgetTurnActed(params.runId);
  }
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
        ...(params.primaryAllowedInOrder ? { primaryAllowedInOrder: true } : {}),
        ...(params.primaryRouteProfileId ? { primaryRouteProfileId: params.primaryRouteProfileId } : {}),
        fallbacksOverride: params.fallbacksOverride,
        judge,
        ...(params.ownMessage ? { ownMessage: true } : {}),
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
  /** Entries that failed, or were passed over because their accounts rest, with the accounts each could use. */
  const spentEntries: Array<{ candidate: ModelCandidate; profileIds: readonly string[] }> = [];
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
  /** The candidates `nextRecommendedModel` answers for. */
  const standIns = new WeakSet<ModelCandidate>();
  const mayMove = new Set<ModelCandidate>(
    candidates.filter(
      (entry, index) => index === 0 || (entry.provider === params.provider && entry.model === params.model),
    ),
  );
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
  let activePickedProfileId = params.pickedProfileId;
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
  /** A draining gateway refused `candidate`. No other model can serve either, so the caller ends the walk with it. */
  const recordDrainRefusal = (candidate: ModelCandidate, error: unknown, startedAModel: boolean): void => {
    lastError = error;
    const drainCause = getGatewayDrainCause();
    const nothingRan = !startedAModel && params.turnAlreadyRan?.() !== true;
    const messageHeld = nothingRan ? params.isMessageHeld?.() : undefined;
    attempts.push({
      provider: candidate.provider,
      model: candidate.model,
      error: error instanceof Error ? error.message : String(error),
      reason: "gateway_restarting",
      nothingRan,
      ...(drainCause ? { drainCause } : {}),
      ...(messageHeld !== undefined ? { messageHeld } : {}),
    });
  };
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
  // Whose words a refusal uses: a sandboxed session reads an outsider's, which name no account. Wording only: which
  // accounts may serve is still decided from `params.turnContext`.
  const refusalReader = params.sandboxed ? { ...params.turnContext, outside: true } : params.turnContext;
  let pinnedExtensionUnknown = false;
  // Once the account the route names is removed in Arc, only the chat's own may answer: every other candidate leaves
  // the walk, and this entry behind the current one ends it. A failure that ends the walk by itself never gets here.
  const routeStop: { candidate?: ModelCandidate; record?: RemovedAccount; own?: string } = {};
  const holdToOwnAccount = (current: ModelCandidate, record: RemovedAccount, own: string | undefined): void => {
    if (routeStop.candidate) {
      return;
    }
    routeStop.candidate = { provider: current.provider, model: current.model };
    routeStop.record = record;
    routeStop.own = own;
    candidates.splice(sourceCandidateIndex, candidates.length, routeStop.candidate);
    deferredUndersizedCandidates.splice(deferredCandidateIndex);
  };
  /**
   * An entry a switch adds. On the model the walk is held on, it stays on the chat's own account too. Asked again for a
   * model this turn already has an entry for (`known`), it keeps that entry's accounts and their order.
   */
  const switchEntry = (provider: string, model: string, known: readonly ModelCandidate[]): ModelCandidate => {
    const { candidate: held, record, own } = routeStop;
    if (held && record && own && sameModelCandidate({ provider, model }, held)) {
      return { provider, model, allowedProfileIds: [own], routeProfileId: record.profileId };
    }
    const same = known.find((entry) => sameModelCandidate({ provider, model }, entry));
    return {
      provider,
      model,
      ...(same?.allowedProfileIds ? { allowedProfileIds: [...same.allowedProfileIds] } : {}),
      ...(same?.allowedInOrder ? { allowedInOrder: true as const } : {}),
      ...(same?.routeProfileId ? { routeProfileId: same.routeProfileId } : {}),
    };
  };
  while (sourceCandidateIndex < candidates.length || deferredCandidateIndex < deferredUndersizedCandidates.length) {
    const stopIsNext = routeStop.candidate !== undefined && candidates[sourceCandidateIndex] === routeStop.candidate;
    const fromDeferredQueue =
      sourceCandidateIndex >= candidates.length ||
      (stopIsNext && deferredCandidateIndex < deferredUndersizedCandidates.length);
    const deferred = fromDeferredQueue ? deferredUndersizedCandidates[deferredCandidateIndex++] : undefined;
    const originalIndex = deferred?.originalIndex ?? sourceCandidateIndex;
    const candidate = deferred?.candidate ?? candidates[sourceCandidateIndex++];
    if (!candidate) {
      continue;
    }
    const i = originalIndex;
    const isPrimary = originalIndex === 0;
    const isSwitchCandidate = switchQueued.has(candidate);
    if (pinnedExtensionUnknown && !isPrimary && !isSwitchCandidate) {
      // Hold this turn strictly to the picked account's primary candidate (and any mid-turn
      // model switch): skip all fallbacks while still allowing a deferred primary fit pass.
      sourceCandidateIndex = candidates.length;
      continue;
    }
    const requestedModel = params.provider === candidate.provider && params.model === candidate.model;

    // The requested model itself (by its normalised ref too), never another candidate in its place.
    const isRequestedCandidate =
      requestedModel ||
      (requestedRef !== undefined &&
        requestedRef.provider === candidate.provider &&
        requestedRef.model === candidate.model);
    const isRequestedPrimary = isPrimary;
    const recordTerminalCandidateFailure = (terminalError: FailoverError): void => {
      lastError = terminalError;
      attempts.push({
        provider: candidate.provider,
        model: candidate.model,
        error: terminalError.message,
        reason: terminalError.reason,
        code: terminalError.code,
      });
      logModelFallbackDecision({
        decision: "candidate_failed",
        runId: params.runId,
        requestedProvider: params.provider,
        requestedModel: params.model,
        candidate,
        attempt: i + 1,
        total: candidates.length,
        reason: terminalError.reason,
        code: terminalError.code,
        error: terminalError.message,
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
    };

    // Its provider is switched off, or the router every account this turn may use is behind: it is passed over, the
    // model asked for too, and the chat's own order goes on. The chat keeps its pick.
    const providerOff = chatProviderOffFailure({
      cfg: params.cfg,
      store: authStore,
      provider: candidate.provider,
      model: candidate.model,
      ...(activePoolId ? { poolId: activePoolId } : {}),
      ...(candidate.allowedProfileIds ? { allowedProfileIds: candidate.allowedProfileIds } : {}),
      ...(isPrimary && activeNamedProfileId ? { named: activeNamedProfileId } : {}),
      ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    });
    if (providerOff) {
      recordTerminalCandidateFailure(providerOff);
      continue;
    }

    // A chat pinned to a removed account stops here before any tool, image,
    // context-window fit deferral, pool fence, or cooldown check can skip to a fallback.
    if (authStore && isPrimary && activeNamedProfileId && !authStore.profiles?.[activeNamedProfileId]) {
      const removedRecord = removedDirectAccountRecordIfSingleStore(activeNamedProfileId, (id) =>
        Boolean(authStore.profiles?.[id]),
      );
      if (removedRecord) {
        recordTerminalCandidateFailure(
          new FailoverError(formatRemovedPinnedAccountRefusal(removedRecord), {
            reason: "no_usable_account",
            code: REMOVED_ACCOUNT_ERROR_CODE,
            provider: candidate.provider,
            model: candidate.model,
            profileId: activeNamedProfileId,
          }),
        );
        break;
      }
    }

    const stopForRouteAccount = (record: RemovedAccount): void =>
      recordTerminalCandidateFailure(
        new FailoverError(formatRemovedRouteAccountRefusal(record), {
          reason: "no_usable_account",
          code: REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
          provider: candidate.provider,
          model: candidate.model,
          profileId: record.profileId,
        }),
      );
    if (routeStop.record && candidate === routeStop.candidate) {
      stopForRouteAccount(routeStop.record);
      break;
    }
    // The same for the account its route names, which can go between reading the route and this walk.
    const routeRecord =
      authStore && candidate.routeProfileId
        ? candidate.routeProfileId === routeStop.record?.profileId
          ? routeStop.record
          : removedRouteAccountRecord(candidate.routeProfileId, (id) => Boolean(authStore.profiles?.[id]))
        : undefined;
    if (routeRecord) {
      const own = candidate.allowedProfileIds?.[0];
      if (!own || !authStore?.profiles?.[own]) {
        stopForRouteAccount(routeRecord);
        break;
      }
      candidate.allowedProfileIds = [own];
      holdToOwnAccount(candidate, routeRecord, own);
    }
    const routeAccount: RouteNamedAccount | undefined = candidate.routeProfileId
      ? {
          profileId: candidate.routeProfileId,
          onRemoved: (record, own) => holdToOwnAccount(candidate, record, own),
        }
      : undefined;

    // The turn's own model, its stand-in and an agent's switch are held to the picked account while it can't run; a
    // fallback the walk came to for another reason is not.
    const pickedAccountId =
      activePickedProfileId &&
      (isPrimary || isSwitchCandidate || mayMove.has(candidate)) &&
      isProfileIdForProvider(activePickedProfileId, candidate.provider)
        ? activePickedProfileId
        : undefined;
    const pickUnable = authStore
      ? pickedAccountUnableToServe({
          store: authStore,
          pickedAccountId,
          provider: candidate.provider,
          model: candidate.model,
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(params.cfg ? { config: params.cfg } : {}),
        })
      : undefined;
    if (pickUnable) {
      recordTerminalCandidateFailure(pickUnable);
      break;
    }

    // A chat pinned to an account whose provider or adapter extension is not installed, or can't be
    // checked because the extension list can't be read, stops here before any tool, image,
    // context-window fit deferral, pool fence, or cooldown check, regardless of whether the route
    // dropped that provider onto another model. A router adapter that isn't registered yet at startup
    // is loaded on demand; while it stays unregistered, the turn is held strictly to the picked
    // account with no fallback.
    if (authStore && isPrimary && activeNamedProfileId) {
      const pinnedCred = authStore.profiles?.[activeNamedProfileId];
      if (pinnedCred) {
        if (isVirtualAccountCredential(pinnedCred) && !getVirtualAccountAdapter(pinnedCred.via.adapter)) {
          ensureVirtualAccountAdapterLoaded(pinnedCred.via.adapter, params.cfg);
        }
        if (!mayCredentialExtensionServe(pinnedCred)) {
          recordTerminalCandidateFailure(
            pickedAccountExtensionFailure(pinnedCred, {
              provider: candidate.provider,
              model: candidate.model,
              profileId: activeNamedProfileId,
            }),
          );
          break;
        }
        if (credentialExtensionState(pinnedCred) === "unknown") {
          pinnedExtensionUnknown = true;
        }
      }
    }

    // A command-line model that its program's own sign-in would pay for, on an install with a named pool. Asked for
    // itself, it ends the walk; as a fallback, or an agent's own switch, it is passed over.
    if (cliBackendRefusedInPool(candidate.provider, activePoolId)) {
      const turn = effectiveTurnUseContext(params.turnContext);
      const { provider: refusedProvider, model: refusedModel } = candidate;
      const error = describeCliBackendRefusal({
        provider: refusedProvider,
        model: refusedModel,
        outside: turn.outside,
      });
      attempts.push({
        provider: refusedProvider,
        model: refusedModel,
        error,
        reason: "no_usable_account",
        code: CLI_BACKEND_WITH_POOLS_CODE,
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
        code: CLI_BACKEND_WITH_POOLS_CODE,
        error,
        ...(isRequestedCandidate ? {} : { nextCandidate: candidates[i + 1] }),
        isPrimary,
        requestedModelMatched: requestedModel,
        fallbackConfigured: hasFallbackCandidates,
      });
      if (turn.unattended || turn.outside) {
        reportCliBackendRefusal({
          provider: refusedProvider,
          model: refusedModel,
          outside: turn.outside,
          ...(params.agentId ? { agentId: params.agentId } : {}),
        });
      }
      if (isRequestedCandidate) {
        break;
      }
      continue;
    }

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
    /** The operator's `<router>/<model>`, served by synced accounts, with none named: the chat's own is kept. */
    let keepsChatAccount = false;
    let attemptedDuringCooldown = false;
    let transientProbeProviderForAttempt: string | null = null;
    let activeTrialProbe:
      | {
          key: string;
          profileId: string;
          prevFailures: number;
          previousCooldown: ProfileModelCooldown | undefined;
        }
      | undefined;
    let activeCandidateProfileIds: string[] = [];
    const explicitModelUse =
      isRequestedCandidate && params.pickedModel === true && params.operatorPickedModel === true
        ? ("on-purpose" as const)
        : undefined;
    const holdToPinnedUnknownAccount =
      pinnedExtensionUnknown &&
      Boolean(activeNamedProfileId) &&
      (isPrimary || (isSwitchCandidate && isProfileIdForProvider(activeNamedProfileId!, candidate.provider)));
    const baseAllowedProfiles = holdToPinnedUnknownAccount ? [activeNamedProfileId!] : candidate.allowedProfileIds;
    const candidateAllowedProfiles =
      baseAllowedProfiles && baseAllowedProfiles.length > 0
        ? authStore
          ? resolvePayerAffinityProfilesForSet({
              store: authStore,
              profileIds: baseAllowedProfiles,
              provider: candidate.provider,
              modelId: candidate.model,
              ...(activePoolId ? { poolId: activePoolId } : {}),
              // A `:via:` account's limit cools only that account; failover still walks healthy
              // same-router siblings serving this model inside the active pool (plans/router-accounts/plan.md, D-1201).
              // `resolvePayerAffinityProfiles` keeps direct accounts, other routers, disabled/off
              // accounts, accounts outside the active pool, and `noAccountRotation` vendors (D-1126) strictly excluded.
              includeSameConnectionSiblings: !params.onlyAccount && !holdToPinnedUnknownAccount && !routeRecord,
            })
          : [...baseAllowedProfiles]
        : undefined;
    if (params.nextRecommendedModel && candidate.provider === candidates[0]?.provider) {
      runOptions = { onModelRefusal: isPrimary ? "leave" : "leave-after-accounts" };
    }
    if (candidateAllowedProfiles && candidateAllowedProfiles.length > 0) {
      runOptions = {
        ...runOptions,
        allowedProfileIds: candidateAllowedProfiles,
        ...(candidate.allowedInOrder ? { allowedInOrder: true as const } : {}),
        ...(routeAccount ? { routeAccount } : {}),
      };
    }
    if (pickedAccountId) {
      runOptions = { ...runOptions, pickedAccountId };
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
      // The account named for the chat, or by the job or rule, can't be used and no other may answer: its own reason,
      // before any other word on why the provider has no account.
      const namedOff =
        profileIds.length === 0
          ? namedAccountOff({
              store: authStore,
              profileId: namedProfile?.[0] ?? candidateAllowedProfiles?.[0],
              provider: candidate.provider,
              modelId: candidate.model,
              ...(activePoolId ? { poolId: activePoolId } : {}),
              ...(params.turnContext ? { turnContext: params.turnContext } : {}),
            })
          : undefined;
      if (namedOff) {
        const error = accountOffMessage(authStore, namedOff, refusalReader);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: "no_usable_account",
          code: namedOff.code,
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
      // "Only when you pick it" is never a fallback (T-1207): the account placed for chat can't serve, and the ones left
      // serve only their own pick. Passed over before any attempt and before any key is resolved, saying why.
      if (profileIds.length === 0 && onlyWhenPicked) {
        const error = onlyWhenPickedMessage(authStore, onlyWhenPicked, refusalReader);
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
        const error = accountUseRefusalMessage(authStore, offAccount, "not_used_in_arc", refusalReader);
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
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: "no_usable_account",
          code: ROUTER_MODEL_NOT_PICKED_CODE,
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
          code: ROUTER_MODEL_NOT_PICKED_CODE,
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
        // The pool's accounts for this model are all off in Arc: told by the switch, as when every account of the
        // provider is. The attempt's reason stays, since it decides whether the model that answers stays the chat's.
        const poolAccounts = listProfilesForProvider(authStore, candidate.provider).filter(
          (id) =>
            isOverrideInActivePool(id, activePoolId) &&
            (candidateAllowedProfiles === undefined || candidateAllowedProfiles.includes(id)) &&
            !isRouterConnectionAccount(authStore, id) &&
            virtualAccountServesModel(authStore.profiles[id], candidate.model),
        );
        const offInPool =
          !turnRefusal && activePoolId !== UNREADABLE_ACCOUNT_POOL_ID && everyAccountOffInArc(authStore, poolAccounts)
            ? poolAccounts[0]
            : undefined;
        const refused =
          turnRefusal ?? (offInPool ? { profileId: offInPool, refusal: "not_used_in_arc" as const } : undefined);
        const error = refused
          ? accountUseRefusalMessage(authStore, refused.profileId, refused.refusal, refusalReader)
          : activePoolId === UNREADABLE_ACCOUNT_POOL_ID
            ? ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL
            : hasHardPoolFence || poolFenced
              ? describeProviderNotInPool({
                  provider: candidate.provider,
                  poolId: activePoolId,
                  routableFor: "chat",
                  outside: !refusalMayNameAccounts(refusalReader),
                })
              : `No eligible account in the allowed payer set for ${candidate.provider}/${candidate.model}`;
        const skipReason = turnRefusal ? ("no_usable_account" as const) : ("auth" as const);
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          error,
          reason: skipReason,
          ...(refused ? { code: refused.refusal } : {}),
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
      // An account named for the chat or by the entry is a choice of its own.
      const firstAccount = authStore.profiles?.[profileIds[0] ?? ""];
      keepsChatAccount =
        explicitModelUse !== undefined &&
        !activeNamedProfileId &&
        !candidateAllowedProfiles &&
        firstAccount !== undefined &&
        isVirtualAccountCredential(firstAccount) &&
        normalizeProviderIdForAuth(firstAccount.provider) !== normalizeProviderIdForAuth(candidate.provider);
      if (keepsChatAccount && params.chatAccountOf) {
        profileIds = keepChatOnItsAccount({
          store: authStore,
          profileIds,
          modelId: candidate.model,
          chatAccountOf: params.chatAccountOf,
        });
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
        // A chain can hold one model twice: with the account a job or chat names, and without. The second has nobody
        // new to ask while the same accounts rest, and would use the provider's one try the next model needs. With
        // nothing queued behind it, it is still asked. A model the agent switched to is its own choice.
        const repeatsSpentEntry =
          !switchQueued.has(candidate) &&
          (sourceCandidateIndex < candidates.length || deferredCandidateIndex < deferredUndersizedCandidates.length) &&
          spentEntries.some(
            (spent) =>
              sameModelCandidate(spent.candidate, candidate) && profileIds.every((id) => spent.profileIds.includes(id)),
          );
        if (repeatsSpentEntry) {
          logModelFallbackDecision({
            decision: "skip_candidate",
            runId: params.runId,
            requestedProvider: params.provider,
            requestedModel: params.model,
            candidate,
            attempt: i + 1,
            total: candidates.length,
            reason:
              resolveProfilesUnavailableReason({ store: authStore, profileIds, modelId: candidate.model, now }) ??
              "unknown",
            error: "the same accounts were already tried for this model in this turn",
            nextCandidate: candidates[i + 1],
            isPrimary,
            requestedModelMatched: requestedModel,
            fallbackConfigured: hasFallbackCandidates,
            profileCount: profileIds.length,
          });
          continue;
        }
        const probeThrottleKey = resolveProbeThrottleKey(candidate.provider, params.agentDir);
        const asksAtRest = asksHeldAccountAtRest(params.onlyAccount, {
          store: authStore,
          modelId: candidate.model,
          now,
          unreachable: (id) => isVirtualConnectionUnreachable(authStore, id, now).unreachable,
        });
        const cooldownDecision = resolveCooldownDecision({
          candidate,
          isPrimary,
          requestedModel,
          hasFallbackCandidates,
          now,
          probeThrottleKey,
          authStore,
          profileIds,
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
          ...(params.sandboxed ? { sandboxed: true } : {}),
        });

        const decision: CooldownDecision =
          asksAtRest && cooldownDecision.type === "skip"
            ? { type: "attempt", reason: cooldownDecision.reason, markProbe: false }
            : cooldownDecision;

        if (decision.type === "skip") {
          spentEntries.push({ candidate, profileIds: [...profileIds] });
          const soonest = getSoonestCooldownExpiry(authStore, profileIds, candidate.model, now);
          // A Player One AI plan resting on its used-up window: the walk ends with the used-up card (A3). It keeps what
          // the model before it ended on: a scheduled job looks there for a refusal to try again (`arcRefusalOf`).
          const planUsedUp = playerOnePlanUsedUpWhileResting({
            store: authStore,
            profileIds,
            model: candidate.model,
            now,
            cause: lastError,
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
                  ...(params.sandboxed ? { sandboxed: true } : {}),
                })
              : {};
          const hideRouterKeyRejection =
            params.sandboxed === true ||
            params.turnContext?.outside === true ||
            currentTurnUseScope()?.outside === true;
          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            error: planUsedUp ? planUsedUp.message : decision.error,
            reason: decision.reason,
            ...(planUsedUp?.code ? { code: planUsedUp.code } : {}),
            ...(attemptUntil !== undefined ? { until: attemptUntil } : {}),
            ...(!hideRouterKeyRejection && decision.keyRejectedBy ? { keyRejectedBy: decision.keyRejectedBy } : {}),
            ...limitMeta,
            ...namedAccountMeta({
              authStore,
              profileId: namedProfile?.[0],
              candidate,
              reason: decision.reason,
              turnContext: params.turnContext,
              ...(params.sandboxed ? { sandboxed: true } : {}),
            }),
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
        if (decision.trialModelCooldownProbeProfileId) {
          const probeProfileId = decision.trialModelCooldownProbeProfileId;
          const trialProbeKey = resolveTrialProbeKey(probeProfileId, candidate.model);
          const prevFailures = trialModelCooldownProbes.get(trialProbeKey)?.failures ?? 0;
          const previousCooldown = getActiveModelCooldown(authStore, probeProfileId, candidate.model, now);
          // Arm the current floor immediately before dispatch so concurrent turns cannot launch a second probe.
          trialModelCooldownProbes.set(trialProbeKey, {
            failures: prevFailures,
            nextProbeAt: now + computeUsageRateLimitBackoffMs(TRIAL_USAGE_POLICY, prevFailures + 1),
            updatedAt: now,
          });
          activeTrialProbe = { key: trialProbeKey, profileId: probeProfileId, prevFailures, previousCooldown };
          runOptions = {
            ...runOptions,
            allowTransientCooldownProbe: true,
            allowedProfileIds: [probeProfileId],
          };
        } else if (asksAtRest || shouldAllowCooldownProbeForReason(decision.reason)) {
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
                    ...(params.sandboxed ? { sandboxed: true } : {}),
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
      const beforeUndersized = params.beforeUndersizedCandidate;
      if (!fits && beforeUndersized && candidateContextWindow) {
        await params.beforeCandidateDispatch?.(candidate);
        try {
          // A router model its synced accounts serve is compacted on those, as its turn is.
          const turnAccounts = runOptions?.allowedProfileIds;
          // Where the provider allows no move, it is the account the turn starts on, and no other.
          const onTurnAccount =
            keepsChatAccount && turnAccounts?.length && providerKeepsOneAccount(dispatchProvider)
              ? turnAccounts.slice(0, 1)
              : undefined;
          const allowedProfileIds =
            onTurnAccount ?? (dispatchProvider === candidate.provider ? candidate.allowedProfileIds : turnAccounts);
          const operatorPickedModel = runOptions?.operatorPickedModel === true;
          const runBeforeUndersized = () =>
            beforeUndersized({
              provider: dispatchProvider,
              model: candidate.model,
              ...(allowedProfileIds ? { allowedProfileIds } : {}),
              ...(routeAccount ? { routeAccount } : {}),
              ...(operatorPickedModel ? { operatorPickedModel: true } : {}),
              ...(pickedAccountId ? { pickedAccountId } : {}),
              projectedInputTokens: requiredTokens,
              contextWindowTokens: candidateContextWindow,
            });
          const compaction = params.sandboxed
            ? await runForSandboxedReader(
                () => withStandInsInErrors(runBeforeUndersized, { store: authStore, agentDir: params.agentDir }),
                sandboxedAccountRef,
              )
            : await runBeforeUndersized();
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
          // The compaction waits in the same lanes as a turn, so the drain can refuse it before the model is started.
          if (isGatewayDrainingError(error)) {
            recordDrainRefusal(candidate, error, lastDispatchedCandidate !== undefined);
            break;
          }
          if (isFailoverError(error) && endsOnPickedAccount(error, pickedAccountId)) {
            recordTerminalCandidateFailure(error);
            break;
          }
          compactionError = error;
          lastError = error;
        }
      }
      if (!fits) {
        const fitText = formatContextFit(requiredTokens, candidateContextWindow ?? 0);
        const error = compactionError
          ? params.sandboxed
            ? `Skipped: ${fitText}; compaction failed.`
            : `Skipped: ${fitText}; compaction failed: ${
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
    // The model asked for was passed over because its provider is off, and nothing else was asked since.
    const offAttempt =
      lastDispatchedCandidate === undefined
        ? attempts.find(
            (attempt) =>
              attempt.code === PROVIDER_SWITCHED_OFF_CODE &&
              sameModelCandidate(attempt, requestedRef ?? { provider: params.provider, model: params.model }),
          )
        : undefined;
    const autoToldAlready =
      offAttempt !== undefined &&
      params.autoPick?.told?.from === `${params.provider}/${params.model}` &&
      params.autoPick.told.to === `${candidate.provider}/${candidate.model}`;
    if (
      params.includeFallbackTransition &&
      (!isPrimary || lastDispatchedCandidate !== undefined) &&
      candidate !== switchTarget &&
      !autoToldAlready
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
        selection: offAttempt && params.pickedModel && !params.autoPick ? "pinned" : "runtime",
        chosenRef,
        steps: trace,
        now,
      });
      // The operator's own switch: a calm line that names it, on every turn while the pick is passed over.
      // A sandboxed chat isn't told which router is off.
      const offShown =
        offAttempt && params.sandboxed ? sanitizeAttemptsForSandboxedDetails([offAttempt])[0] : offAttempt;
      const offDetail = !offShown
        ? undefined
        : switchedOffProviderOf({ provider: offShown.provider })
          ? formatDisplacementDetail({ reason: "provider_switched_off", from: chosenRef })
          : offShown.error.replace(/\.$/u, "");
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
          ...(offDetail ? { cause: "operator_intent" as const, detail: offDetail } : {}),
          trace,
          why: explained.why,
          errors: explained.errors,
          remedy: explained.remedy,
          attempt: fallbackTransitionAttempt,
        },
      };
    }
    if (standIns.has(candidate) || autoToldAlready) {
      runOptions = { ...runOptions, standIn: true };
    }
    // A turn held to its picked account walks to no other model, whatever is queued. The entry that ends a turn held to
    // the chat's own account asks no model. Behind the model an agent switched to there is always the one it left.
    const nextQueued = candidates[sourceCandidateIndex];
    const hasNextCandidate =
      candidate === switchTarget ||
      (!pinnedExtensionUnknown &&
        ((nextQueued !== undefined && nextQueued !== routeStop.candidate) ||
          deferredCandidateIndex < deferredUndersizedCandidates.length));
    if (params.includeFallbackTransition && hasNextCandidate) {
      runOptions = { ...runOptions, hasNextCandidate: true };
    }
    const switchThinkLevel = switchThinkLevels.get(candidate);
    if (switchThinkLevel) {
      runOptions = { ...runOptions, thinkLevel: switchThinkLevel };
    }
    if (poolRefreshedOnSwitch) {
      runOptions = { ...runOptions, poolId: activePoolId };
    }
    const startedAModelBefore = lastDispatchedCandidate !== undefined;
    lastDispatchedCandidate = candidate;
    const attemptRun = await runFallbackAttempt({
      run: params.sandboxed
        ? (provider, model, options) =>
            runForSandboxedReader(
              () =>
                withStandInsInErrors(() => params.run(provider, model, options), {
                  store: authStore,
                  agentDir: params.agentDir,
                }),
              sandboxedAccountRef,
            )
        : params.run,
      provider: dispatchProvider,
      model: candidate.model,
      attempts,
      options: runOptions,
    });
    if (candidateTimer) {
      clearTimeout(candidateTimer);
    }
    if (candidateTimedOut) {
      if (activeTrialProbe) {
        const failNow = Date.now();
        const nextFailures = activeTrialProbe.prevFailures + 1;
        trialModelCooldownProbes.set(activeTrialProbe.key, {
          failures: nextFailures,
          nextProbeAt: failNow + computeUsageRateLimitBackoffMs(TRIAL_USAGE_POLICY, nextFailures + 1),
          updatedAt: failNow,
        });
        if (activeTrialProbe.previousCooldown && authStore) {
          await restoreProfileModelCooldown({
            store: authStore,
            profileId: activeTrialProbe.profileId,
            modelId: candidate.model,
            cooldown: activeTrialProbe.previousCooldown,
            now: failNow,
            agentDir: params.agentDir,
          }).catch(() => {});
        }
      }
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
      if (activeTrialProbe && authStore) {
        if (isTrialProbeSuccessfulResult(attemptRun.success.result)) {
          trialModelCooldownProbes.delete(activeTrialProbe.key);
          await clearProfileModelCooldown({
            store: authStore,
            profileId: activeTrialProbe.profileId,
            modelId: candidate.model,
            agentDir: params.agentDir,
          }).catch(() => {});
        } else {
          // A single-model run resolves with an error reply rather than throwing; treat it as a failed re-check.
          const failNow = Date.now();
          const nextFailures = activeTrialProbe.prevFailures + 1;
          trialModelCooldownProbes.set(activeTrialProbe.key, {
            failures: nextFailures,
            nextProbeAt: failNow + computeUsageRateLimitBackoffMs(TRIAL_USAGE_POLICY, nextFailures + 1),
            updatedAt: failNow,
          });
          let disabledReason = authStore.usageStats?.[activeTrialProbe.profileId]?.disabledReason;
          try {
            // whole-scan: allowed because this refresh runs at most once on a failed trial probe before returning
            const latestStore = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
            disabledReason = latestStore.usageStats?.[activeTrialProbe.profileId]?.disabledReason ?? disabledReason;
          } catch {
            // Fall back to the in-hand store's disabledReason.
          }
          const isAuthFail =
            disabledReason === "auth" || disabledReason === "auth_permanent" || disabledReason === "session_expired";
          if (!isAuthFail && activeTrialProbe.previousCooldown) {
            await restoreProfileModelCooldown({
              store: authStore,
              profileId: activeTrialProbe.profileId,
              modelId: candidate.model,
              cooldown: activeTrialProbe.previousCooldown,
              now: failNow,
              agentDir: params.agentDir,
            }).catch(() => {});
          }
        }
      }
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
      const waysBack = candidates.slice(sourceCandidateIndex).filter((entry) => switchQueued.has(entry));
      let known: ModelCandidate[] = [candidate, ...waysBack];
      if (params.resolvePoolId) {
        const refreshedPoolId = params.resolvePoolId();
        const prevNorm = activePoolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
        const nextNorm = refreshedPoolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
        if (nextNorm !== prevNorm) {
          activePoolId = refreshedPoolId;
          activeNamedProfileId = undefined;
          activePickedProfileId = undefined;
          poolRefreshedOnSwitch = true;
          // The accounts were the old pool's: the new one chooses, on the ways back still queued too. An entry held to
          // the chat's own account stays on it.
          known = [];
          for (const entry of waysBack) {
            if (!routeStop.record || entry.routeProfileId !== routeStop.record.profileId) {
              delete entry.allowedProfileIds;
              delete entry.allowedInOrder;
              delete entry.routeProfileId;
            }
          }
        }
      }
      const target = switchEntry(err.target.provider, err.target.model, known);
      if (err.target.thinkLevel) {
        switchThinkLevels.set(target, err.target.thinkLevel);
      }
      const back = switchEntry(candidate.provider, candidate.model, known);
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
    const wasSwitchTarget = candidate === switchTarget;
    if (wasSwitchTarget) {
      switchTarget = undefined;
    }
    if (activeTrialProbe) {
      const failNow = Date.now();
      const nextFailures = activeTrialProbe.prevFailures + 1;
      // Original refusal was failure 1 (5m); failed probe 1 is failure 2 (10m), then 20m, 40m, 60m cap.
      trialModelCooldownProbes.set(activeTrialProbe.key, {
        failures: nextFailures,
        nextProbeAt: failNow + computeUsageRateLimitBackoffMs(TRIAL_USAGE_POLICY, nextFailures + 1),
        updatedAt: failNow,
      });
      const failReason = describeFailoverError(err).reason;
      const isAuthFail = failReason === "auth" || failReason === "auth_permanent" || failReason === "session_expired";
      if (!isAuthFail && activeTrialProbe.previousCooldown && authStore) {
        await restoreProfileModelCooldown({
          store: authStore,
          profileId: activeTrialProbe.profileId,
          modelId: candidate.model,
          cooldown: activeTrialProbe.previousCooldown,
          now: failNow,
          agentDir: params.agentDir,
        }).catch(() => {});
      }
    }
    spentEntries.push({ candidate, profileIds: activeCandidateProfileIds });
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
        recordDrainRefusal(candidate, err, startedAModelBefore);
        break;
      }
      // A turn stopped on a removed account, picked or named by its route, never walks the fallback chain.
      if (isFailoverError(err) && isRemovedAccountErrorCode(err.code)) {
        recordTerminalCandidateFailure(err);
        break;
      }
      // Switched off since the walk asked: passed over all the same.
      if (isProviderOffFailure(err)) {
        recordTerminalCandidateFailure(err);
        continue;
      }
      // The run found that the picked account can't run: the turn ends there, whether it can again by now or not.
      if (isFailoverError(err) && endsOnPickedAccount(err, pickedAccountId)) {
        recordTerminalCandidateFailure(err);
        break;
      }
      // A chat with an operator-picked account whose extension is not installed, or can't be checked,
      // stops outright and never walks the fallback chain; another account's missing extension, or an
      // auto-placed/unpinned chat, continues normally.
      if (
        isFailoverError(err) &&
        err.code === EXTENSION_NOT_INSTALLED_ERROR_CODE &&
        activeNamedProfileId &&
        err.profileId === activeNamedProfileId
      ) {
        const pinnedCred = authStore?.profiles?.[activeNamedProfileId];
        if (!pinnedCred || !mayCredentialExtensionServe(pinnedCred)) {
          const failed = {
            provider: err.provider ?? candidate.provider,
            model: err.model ?? candidate.model,
            profileId: activeNamedProfileId,
          };
          recordTerminalCandidateFailure(
            pinnedCred
              ? pickedAccountExtensionFailure(pinnedCred, failed)
              : new FailoverError(formatMissingExtensionFallbackRefusal(candidate.provider), {
                  reason: err.reason,
                  code: err.code,
                  ...failed,
                }),
          );
          break;
        }
      }
      // When Arc does not yet know whether the picked account's extension is installed,
      // hold this turn strictly to that picked account: never walk to a fallback model.
      if (pinnedExtensionUnknown && !wasSwitchTarget) {
        const unknownErr = isFailoverError(err)
          ? err
          : new FailoverError(errMessage, {
              reason: "unknown",
              code: describeFailoverError(err).code,
              provider: candidate.provider,
              model: candidate.model,
              profileId: activeNamedProfileId,
              // A scheduled job reads from it whether the runner refused before anything started (`arcRefusalOf`).
              cause: err,
            });
        recordTerminalCandidateFailure(unknownErr);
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
      // It belongs to the model the turn started on, and to what stood in for that: another entry of the same provider,
      // further down the chain, is refused for itself.
      const nextRecommended =
        isModelRefusalReason(described.reason) && mayMove.has(candidate) && !routeStop.candidate
          ? params.nextRecommendedModel?.()
          : undefined;
      const recommendationMoved =
        nextRecommended !== undefined &&
        nextRecommended.provider === candidate.provider &&
        !candidates.slice(0, sourceCandidateIndex).some((entry) => sameModelCandidate(entry, nextRecommended));
      if (recommendationMoved) {
        // A chain may name it further down, behind another provider: it is asked now, and only once. An account the
        // refused entry was held to holds this one too, and an entry held to another account keeps its place.
        const heldTo = (entry: ModelCandidate) => [...(entry.allowedProfileIds ?? [])].toSorted().join("\0");
        const later = candidates.findIndex(
          (entry) => sameModelCandidate(entry, nextRecommended) && heldTo(entry) === heldTo(candidate),
        );
        if (later >= 0) {
          candidates.splice(later, 1);
        }
        const standIn: ModelCandidate = {
          provider: nextRecommended.provider,
          model: nextRecommended.model,
          ...(candidate.allowedProfileIds ? { allowedProfileIds: candidate.allowedProfileIds } : {}),
          ...(candidate.allowedInOrder ? { allowedInOrder: true as const } : {}),
          ...(candidate.routeProfileId ? { routeProfileId: candidate.routeProfileId } : {}),
        };
        mayMove.add(standIn);
        standIns.add(standIn);
        candidates.splice(sourceCandidateIndex, 0, standIn);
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
              ...(params.sandboxed ? { sandboxed: true } : {}),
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
        ...namedAccountMeta({
          authStore,
          profileId: activeNamedProfileId,
          candidate,
          reason: described.reason,
          error: normalized,
          turnContext: params.turnContext,
          ...(params.sandboxed ? { sandboxed: true } : {}),
        }),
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
  const isExplicitlyOutside = params.turnContext?.outside === true || currentTurnUseScope()?.outside === true;
  const hideOperatorPoolContext = isExplicitlyOutside || params.sandboxed === true;
  const turnUse = effectiveTurnUseContext(params.turnContext);
  const chatAccount = activeNamedProfileId ?? activePickedProfileId;
  // In a sandboxed turn, raw provider error strings can name accounts or emails,
  // so Details and stored rawError keep generic provider-level text only.
  const sanitizeSandboxedAttemptErrors = params.sandboxed === true;
  // Said to the owner alone. On a turn from outside, for the card only the owner sees; its error keeps the neutral words.
  const described = describeNoAnswer({
    cfg: params.cfg,
    store: authStore,
    ...(activePoolId ? { poolId: activePoolId } : {}),
    asked: { provider: params.provider, model: params.model },
    attempts,
    ...(isFailoverError(lastError) &&
    lastError.profileId &&
    lastError.provider === params.provider &&
    lastError.model === params.model
      ? { failedProfileId: lastError.profileId }
      : {}),
    ...(chatAccount ? { chatProfileId: chatAccount } : {}),
    carries: (ref) =>
      modelCarriesTurn(ref, { requiresImageInput, requiresTools }) &&
      candidateModelFitsThread({
        requiredTokens: projectedInputTokens,
        candidateContextWindow: resolveCandidateContextWindow(ref),
        currentContextWindow,
      }),
    context: turnUse,
    ...(turnUse.outside ? { forOwnerOf: "outside_turn" as const } : {}),
    sandboxed: params.sandboxed === true,
    mayHaveActed: turnMayHaveActed(
      params.runId,
      attempts.some((attempt) => attempt.dispatched === true),
    ),
    ownMessage: params.ownMessage === true && !turnUse.outside,
  });
  const notOfferedWords = notOfferedCardWords(described?.card);
  const formatModelAttempt = (attempt: FallbackAttempt) =>
    notOfferedWords && attempt.provider === params.provider && attempt.model === params.model
      ? `${attempt.provider}/${attempt.model}: ${notOfferedWords.sentence}`
      : `${attempt.provider}/${attempt.model}: ${attempt.error}${attempt.reason ? ` (${attempt.reason})` : ""}`;
  const rawError = buildFallbackFailureSummaryText({
    attempts: sanitizeSandboxedAttemptErrors ? sanitizeAttemptsForSandboxedDetails(attempts) : attempts,
    candidates,
    label: "models",
    formatAttempt: formatModelAttempt,
  });
  // Nobody watches a scheduled job or a heartbeat, and its words can be delivered to a contact: names stay in the card.
  // Trial busy/unknown words already omit account names, route names, and Accounts links when unattended.
  const isTrialCard = isTrialNoAnswerCause(described?.card.cause);
  const noAnswer =
    described && turnUse.unattended && !isTrialCard
      ? { card: described.card, ...(notOfferedWords ? { words: notOfferedWords.words } : {}) }
      : described;
  const terminalFailure = createModelFallbackFailureError({
    message: rawError,
    ...(noAnswer ? (turnUse.outside ? { ownersNoAnswer: noAnswer } : { noAnswer }) : {}),
    attempts,
    ...(sanitizeSandboxedAttemptErrors ? { sanitizeAttemptErrors: true } : {}),
    // A fallback that was configured but is kept out of automatic use is still configured.
    fallbackConfigured: hasFallbackCandidates || notRoutableCandidates.length > 0,
    requestedRef: `${params.provider}/${params.model}`,
    priorTrace: [...priorTrace, ...deferredTraceRows()],
    // A provider passed over as not routable isn't offered as "outside the chain".
    availableProviderIds: hideOperatorPoolContext
      ? []
      : resolveAvailableProvidersOutsideChain({
          cfg: params.cfg,
          authStore,
          candidates: [...candidates, ...notRoutableCandidates],
          ...(activePoolId ? { poolId: activePoolId } : {}),
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        }),
    ...(hideOperatorPoolContext ? { poolHint: { outside: true } } : {}),
    unattended: effectiveTurnUseContext(params.turnContext).unattended,
    modelPicked: params.pickedModel === true,
    ...(params.ruleId ? { ruleId: params.ruleId } : {}),
    retryAfterMs: resolveTerminalRetryAfterMs({
      authStore,
      candidates: consideredCandidates,
    }),
    ...(params.sandboxed
      ? {
          shownAccountIds: [...new Set(consideredCandidates.flatMap(({ profileIds }) => profileIds))].map((id) =>
            sandboxedAccountRef(id),
          ),
        }
      : {}),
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
  sandboxed?: boolean;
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
    ...(params.sandboxed ? { standIn: sandboxedAccountRef } : {}),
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
  /**
   * The call is a sandboxed session's: the sentences that name resting accounts name their stand-ins, and a refusal
   * from the call's own key pick gives its reason without the account.
   */
  sandboxed?: boolean;
  /**
   * The kind's list read again, as `provider/model`: after a refusal the refused model's provider leads with its next
   * one there, which is asked before any other provider. Never read for a model the call names.
   */
  listNow?: () => readonly string[];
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
    const providerOff = providerOffFailure({ ...candidate, store: authStore });
    if (providerOff) {
      attempts.push({ provider: candidate.provider, model: candidate.model, error: providerOff.message });
      lastError = providerOff;
      if (i === 0 && params.modelOverride?.trim()) {
        break;
      }
      continue;
    }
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
        ...(params.sandboxed ? { sandboxed: true } : {}),
      });
      attempts.push({ provider: candidate.provider, model: candidate.model, ...unavailable });
      continue;
    }
    const runCandidate = (provider: string, model: string) =>
      params.run(provider, model, { onPurpose, ...(allowed ? { allowed: true } : {}) });
    const attemptRun = await runFallbackAttempt({
      run: params.sandboxed
        ? (provider, model) =>
            runForSandboxedReader(
              () =>
                withStandInsInErrors(() => runCandidate(provider, model), {
                  store: authStore,
                  agentDir: params.agentDir,
                }),
              sandboxedAccountRef,
            )
        : runCandidate,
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
      // A model the call names is the call's own choice: its refusal is no news for the list.
      if (
        !onPurpose &&
        recordModelRefusal({ provider: candidate.provider, model: candidate.model, error: err, kind: params.kind })
      ) {
        const listed = (params.listNow?.() ?? []).flatMap((raw) => resolveModelRefFromString({ raw })?.ref ?? []);
        // The list as it reads now, so an order the operator wrote is kept.
        const next = listed.find(
          (entry) => !candidates.slice(0, i + 1).some((tried) => sameModelCandidate(tried, entry)),
        );
        if (next?.provider === candidate.provider) {
          const later = candidates.findIndex((entry, at) => at > i && sameModelCandidate(entry, next));
          if (later >= 0) {
            candidates.splice(later, 1);
          }
          candidates.splice(i + 1, 0, next);
        }
      }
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
