// Canon fact 2: the rotation whitelist is a derived view of the canon reason
// policy; the rationale lives on the table's rotationWorthy column.
import { ROTATE_WORTHY_REASONS } from "../../canon/reason-policy.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  type AuthProfileFailureReason,
  type AuthProfileStore,
  markAuthProfileFailure,
} from "../auth-profiles.js";
import { describeFailoverError } from "../failover-error.js";
import { classifyFailoverReason, type FailoverReason } from "../pi-embedded-helpers.js";
import {
  isCooldownWorthyRateLimitClassification,
  resolveAuthProfileFailureReason,
} from "./failure-signal.js";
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
  store: AuthProfileStore;
  cfg?: OpenClawConfig;
  agentDir?: string;
  runId?: string;
  now?: () => number;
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
  markAuthProfileFailure,
  noteGenuineProviderRateLimitAsync,
};

export const providerAccountFailureTesting = {
  setDepsForTest(overrides: Partial<typeof reporterDeps> | null) {
    reporterDeps.markAuthProfileFailure =
      overrides?.markAuthProfileFailure ?? markAuthProfileFailure;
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
      (profileFailureReason !== null && ROTATE_WORTHY_REASONS.has(profileFailureReason)),
    genuineRateLimit,
    message,
  };
}

async function recordProviderAccountFailure(
  params: ProviderAccountFailureReporterParams,
  error: unknown,
  options?: ProviderAccountFailureReportOptions,
): Promise<ProviderAccountFailureVerdict> {
  const verdict = options?.verdict ?? classifyProviderAccountFailure(error);
  if (options?.injected) {
    // The durable-write refusal: an injected verdict routes but never records.
    return verdict;
  }
  const profileId = params.profileId;
  if (!profileId) {
    return verdict;
  }

  if (verdict.profileFailureReason) {
    await reporterDeps
      .markAuthProfileFailure({
        store: params.store,
        profileId,
        reason: verdict.profileFailureReason,
        cfg: params.cfg,
        agentDir: params.agentDir,
        runId: params.runId,
      })
      .catch(() => {
        // Failure bookkeeping is best-effort and must not mask the provider error.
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
