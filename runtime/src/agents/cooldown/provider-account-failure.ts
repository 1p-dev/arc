// Canon fact 2: the rotation whitelist is a derived view of the canon reason
// policy; the rationale lives on the table's rotationWorthy column.
import { noteModelRefusedByAccount } from "../../canon/model-account-refusal.js";
import { ROTATE_WORTHY_REASONS, rotatesWithoutBenching } from "../../canon/reason-policy.js";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  type AuthProfileFailureReason,
  type AuthProfileStore,
  ensureAuthProfileStore,
  markAuthProfileFailure,
  markProfileProbeFloor,
} from "../auth-profiles.js";
import { describeFailoverError, providerRefusalCode } from "../failover-error.js";
import { classifyFailoverReason, type FailoverReason } from "../pi-embedded-helpers.js";
import { isCooldownWorthyRateLimitClassification, resolveAuthProfileFailureReason } from "./failure-signal.js";
import { noteGenuineProviderRateLimitAsync } from "./on-failure.js";

export type ProviderAccountFailureVerdict = {
  /** Canonical failover classification used by presentation and model fallback. */
  failoverReason: FailoverReason | null;
  /** Short auth-profile backoff reason, or null when the account is healthy. */
  profileFailureReason: AuthProfileFailureReason | null;
  /** True only when another account of this provider is worth trying. */
  shouldRotate: boolean;
  /** True only for a genuine account limit, never a transient throttle. */
  genuineRateLimit: boolean;
  message: string;
};

export type ProviderAccountFailureReporterParams = {
  provider: string;
  profileId?: string;
  /** The model this attempt was for. Needed only by the per-account,
   * per-model refusal memo (#732); every other write is model-agnostic. */
  modelId?: string;
  store: AuthProfileStore;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  runId?: string;
  now?: () => number;
  /**
   * Optional allowlist of profile failure reasons permitted to bench the
   * profile via `markAuthProfileFailure`. Direct/background callers pass
   * {@link DIRECT_CALLER_BENCH_REASONS} so a request-shape `format` 400 or
   * `unknown` failure from a side call cannot bench or escalate the shared
   * cooldown counter of the operator's main account.
   */
  allowedBenchReasons?: ReadonlySet<AuthProfileFailureReason>;
};

export type ProviderAccountFailureReportOptions = {
  /** A verdict already computed at the dispatch seam — recorded verbatim so
   * one attempt is never classified twice (cooldown/failure-signal.ts rule). */
  verdict?: ProviderAccountFailureVerdict;
  /**
   * The verdict came from an INJECTED fault (canon provider-result
   * provenance). The reporter returns it for routing decisions but performs
   * NO durable writes -- a drill must never bench a real account on disk
   * (fault-injection spec section 7).
   */
  injected?: boolean;
};

export type ProviderAccountFailureReporter = {
  /**
   * Report the first failure from this provider attempt. Later calls return the
   * same verdict and perform no further writes or burst accounting.
   */
  report(error: unknown, options?: ProviderAccountFailureReportOptions): Promise<ProviderAccountFailureVerdict>;
};

const reporterDeps = {
  ensureAuthProfileStore,
  markAuthProfileFailure,
  markProfileProbeFloor,
  noteGenuineProviderRateLimitAsync,
};

/**
 * The shortest probe floor we will record, so a provider answering
 * `Retry-After: 0` (or a second) cannot re-authorise the every-request probing
 * this floor exists to stop. Deliberately the same 30 s as the in-memory
 * per-provider throttle (`_probeThrottleInternals.MIN_PROBE_INTERVAL_MS`);
 * `agents/model-fallback.probe-floor.test.ts` pins the two equal.
 */
export const MIN_PROBE_FLOOR_MS = 30_000;

export const providerAccountFailureTesting = {
  setDepsForTest(overrides: Partial<typeof reporterDeps> | null) {
    reporterDeps.ensureAuthProfileStore = overrides?.ensureAuthProfileStore ?? ensureAuthProfileStore;
    reporterDeps.markAuthProfileFailure = overrides?.markAuthProfileFailure ?? markAuthProfileFailure;
    reporterDeps.markProfileProbeFloor = overrides?.markProfileProbeFloor ?? markProfileProbeFloor;
    reporterDeps.noteGenuineProviderRateLimitAsync =
      overrides?.noteGenuineProviderRateLimitAsync ?? noteGenuineProviderRateLimitAsync;
  },
};

/** Classify a provider failure without mutating account state. */
export function classifyProviderAccountFailure(error: unknown): ProviderAccountFailureVerdict {
  const { reason, message, code } = describeFailoverError(error);
  const failoverReason = reason ?? classifyFailoverReason(message) ?? null;
  const profileFailureReason = resolveAuthProfileFailureReason(failoverReason, message);
  const genuineRateLimit = isCooldownWorthyRateLimitClassification(failoverReason, message);
  // A deferred OAuth refresh is account-scoped by construction — the error
  // names its profileId — even though it presents as "overloaded". Rotating
  // to a sibling account is therefore always worth trying; without this, one
  // profile in transient refresh backoff blocked its whole provider group
  // while healthy siblings sat untried (#483).
  const accountScopedRefreshDeferral = code === "oauth_refresh_retry_deferred";
  return {
    failoverReason,
    profileFailureReason,
    shouldRotate:
      accountScopedRefreshDeferral ||
      (profileFailureReason !== null && ROTATE_WORTHY_REASONS.has(profileFailureReason)) ||
      // A reason can be rotation-worthy WITHOUT benching the account: this
      // account's plan does not carry the model, which is no fault of the
      // credential (#732). Reading rotation off the BENCH reason alone made
      // that case unrotatable -- `resolveAuthProfileFailureReason` returns null
      // for anything that does not bench -- so the tenant's other accounts were
      // never asked. Deliberately keyed on the canon column pair and not on the
      // failover reason outright, so the transient-throttle exception (a
      // `rate_limit` whose message is a provider throttle) keeps its answer.
      rotatesWithoutBenching(failoverReason),
    genuineRateLimit,
    message,
  };
}

async function recordProviderAccountFailure(
  params: ProviderAccountFailureReporterParams,
  error: unknown,
  options?: ProviderAccountFailureReportOptions,
): Promise<ProviderAccountFailureVerdict> {
  const rawVerdict = options?.verdict ?? classifyProviderAccountFailure(error);
  const profileFailureReason =
    rawVerdict.profileFailureReason &&
    (!params.allowedBenchReasons || params.allowedBenchReasons.has(rawVerdict.profileFailureReason))
      ? rawVerdict.profileFailureReason
      : null;
  const verdict: ProviderAccountFailureVerdict =
    profileFailureReason === rawVerdict.profileFailureReason ? rawVerdict : { ...rawVerdict, profileFailureReason };
  if (options?.injected) {
    // The durable-write refusal: an injected verdict routes but never records.
    return verdict;
  }
  const profileId = params.profileId;
  if (!profileId) {
    return verdict;
  }

  // The plan boundary, remembered per account and per model so the walk stops
  // knocking on the same door every turn (#732). Not a bench: nothing else
  // about this account changes.
  if (verdict.failoverReason === "model_unavailable_on_account" && params.modelId) {
    noteModelRefusedByAccount({
      provider: params.provider,
      modelId: params.modelId,
      profileId,
      ...(params.now ? { now: params.now() } : {}),
    });
  }

  if (verdict.profileFailureReason) {
    const code = providerRefusalCode(error);
    await reporterDeps
      .markAuthProfileFailure({
        store: params.store,
        profileId,
        reason: verdict.profileFailureReason,
        cfg: params.cfg,
        agentDir: params.agentDir,
        runId: params.runId,
        ...(code ? { code } : {}),
      })
      .catch(() => {
        // Failure bookkeeping is best-effort and must not mask the provider error.
      });
  }

  // The provider told us when to come back; record it against THIS account so
  // the probe path honours it however many callers retry the walk above us.
  // Only on a genuine account limit -- a transient throttle keeps today's
  // probing, and an injected fault has already returned without writing.
  const retryAfterMs = describeFailoverError(error).retryAfterMs;
  if (
    verdict.genuineRateLimit &&
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs > 0
  ) {
    const now = params.now?.() ?? Date.now();
    await reporterDeps
      .markProfileProbeFloor({
        store: params.store,
        profileId,
        until: now + Math.max(retryAfterMs, MIN_PROBE_FLOOR_MS),
        agentDir: params.agentDir,
      })
      .catch(() => {
        // Fail open: an unrecorded floor costs a probe, never a request.
      });
  }

  if (verdict.genuineRateLimit) {
    await reporterDeps
      .noteGenuineProviderRateLimitAsync({
        provider: params.provider,
        profileId,
        store: params.store,
        now: params.now?.() ?? Date.now(),
        agentDir: params.agentDir,
        cfg: params.cfg,
      })
      .catch(() => {
        // Deliberate cooldown evaluation is also fail-open bookkeeping.
      });
  }

  return verdict;
}

/** Create one reporter for one request attempt on one provider account. */
export function createProviderAccountFailureReporter(
  params: ProviderAccountFailureReporterParams,
): ProviderAccountFailureReporter {
  let reported: Promise<ProviderAccountFailureVerdict> | undefined;
  return {
    report(error, options) {
      reported ??= recordProviderAccountFailure(params, error, options);
      return reported;
    },
  };
}

/**
 * Account-specific failure reasons that a direct/background provider call
 * (`/btw`, auto-title, topic-label, TTS summary) is allowed to bench on an
 * auth profile. Deliberately excludes `format` (a side call sending a
 * parameter a model refuses, such as thinking/temperature/maxTokens, must not
 * bench or escalate the shared counter on the operator's main account),
 * `unknown`, `timeout`, and provider-wide signals.
 */
export const DIRECT_CALLER_BENCH_REASONS: ReadonlySet<AuthProfileFailureReason> = new Set([
  "rate_limit",
  "billing",
  "auth",
  "auth_permanent",
  "session_expired",
]);

export type DirectProviderAccountFailureReporterParams = {
  provider: string;
  /**
   * The exact auth profile that supplied the request's credential. Left unset
   * for keyless/env calls (e.g. host AWS credentials or local Ollama), in
   * which case no reporter is returned so no unrelated account can be cooled.
   */
  profileId?: string;
  modelId?: string;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  runId?: string;
  now?: () => number;
  allowedBenchReasons?: ReadonlySet<AuthProfileFailureReason>;
};

/** True when an error is a local cancellation/abort rather than a provider account failure. */
export function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "APIUserAbortError";
}

/**
 * Preserve the original provider error object (so structured fields such as
 * `status`, `code`, and `retryAfterMs` survive into `describeFailoverError`)
 * while falling back to an Error carrying `assistantError` as `cause` only
 * when the object has no message or errorMessage of its own.
 */
export function toDirectProviderError(assistantError: unknown, fallbackMessage: string): unknown {
  if (assistantError && typeof assistantError === "object") {
    const record = assistantError as { message?: unknown; errorMessage?: unknown };
    if (
      (typeof record.message === "string" && record.message.trim().length > 0) ||
      (typeof record.errorMessage === "string" && record.errorMessage.trim().length > 0)
    ) {
      return assistantError;
    }
    return new Error(fallbackMessage, { cause: assistantError });
  }
  return new Error(fallbackMessage);
}

/**
 * Create a lazy, attempt-scoped account-failure reporter for a direct provider
 * call (`completeSimple` / `streamSimple`) outside the embedded runner loop.
 *
 * Returns `undefined` when no auth `profileId` was resolved for the call so
 * keyless calls never touch the auth-profile store. Loads the store lazily on
 * the first `report()` call so healthy calls pay no disk I/O, restricts
 * benching to {@link DIRECT_CALLER_BENCH_REASONS}, and memoizes the first
 * report so one failed attempt is recorded at most once.
 */
export function createDirectProviderAccountFailureReporter(
  params: DirectProviderAccountFailureReporterParams,
): ProviderAccountFailureReporter | undefined {
  const profileId = params.profileId?.trim();
  if (!profileId) {
    return undefined;
  }
  let inner: ProviderAccountFailureReporter | undefined;
  let reported: Promise<ProviderAccountFailureVerdict> | undefined;
  return {
    report(error, options) {
      reported ??= (async () => {
        if (!inner) {
          let store: AuthProfileStore;
          try {
            store = reporterDeps.ensureAuthProfileStore(params.agentDir);
          } catch {
            // Fail-open: store lookup errors must never mask the provider failure.
            return options?.verdict ?? classifyProviderAccountFailure(error);
          }
          inner = createProviderAccountFailureReporter({
            provider: params.provider,
            profileId,
            modelId: params.modelId,
            store,
            cfg: params.cfg,
            agentDir: params.agentDir,
            runId: params.runId,
            now: params.now,
            allowedBenchReasons: params.allowedBenchReasons ?? DIRECT_CALLER_BENCH_REASONS,
          });
        }
        return await inner.report(error, options);
      })();
      return reported;
    },
  };
}
