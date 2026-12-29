import {
  isModelServedByAccount,
  noteModelRefusedByAccount,
  recordModelRefusedByAccount,
} from "../../canon/model-account-refusal.js";
import { ROTATE_WORTHY_REASONS, rotatesWithoutBenching } from "../../canon/reason-policy.js";
import type { PlayerOneConfig } from "../../config/config.js";
// Canon fact 2: the rotation whitelist is a derived view of the canon reason
// policy; the rationale lives on the table's rotationWorthy column.
import { isCommandLaneCancelled } from "../../process/command-queue.js";
import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import {
  type AuthProfileFailureReason,
  type AuthProfileStore,
  ensureAuthProfileStore,
  markAuthProfileFailure,
  markProfileProbeFloor,
  recordProfileModelCooldown,
} from "../auth-profiles.js";
import { noteAccountResting } from "../auth-profiles/account-rest.js";
import { isNoLimitReason } from "../auth-profiles/model-cooldowns.js";
import { markProfileUsageCooldown } from "../auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../auth-profiles/virtual-account-fields.js";
import { describeFailoverError, providerRefusalCode } from "../failover-error.js";
import { classifyFailoverReason, type FailoverReason } from "../pi-embedded-helpers.js";
import {
  isConcurrencyLimitMessage,
  isModelUnavailableOnAccountErrorMessage,
  isTransientNetworkOrStreamDropMessage,
  isVendorSuspensionErrorMessage,
} from "../pi-embedded-helpers/failover-matches.js";
import { OutboundTransportError, type OutboundTransportFailureReason } from "../providers/outbound-transport.js";
import { isRouterModelNotFound } from "../providers/router-upstream-overload.js";
import {
  getVirtualAccountAdapter,
  type ProviderWireError,
  type ResponseHeaderInput,
  type VirtualAccountFailureTrace,
} from "../providers/virtual-account-adapter.js";
import { isCooldownWorthyRateLimitClassification, resolveAuthProfileFailureReason } from "./failure-signal.js";
import { noteGenuineProviderRateLimitAsync, restAccountIfFullAsync } from "./on-failure.js";
import { classifyClientKeyRouterFailure, isClientKeyRouterProvider } from "./router-model-cooldown.js";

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
  /**
   * Arc refused the request before sending it, and why. No provider answered, so a log names this and not the
   * failover reason, which only says how the walk goes on.
   */
  localRefusal?: OutboundTransportFailureReason;
  /** Set when a `via` router connection became unreachable (20 s hold); caller skips sibling accounts on that router without cooling them. */
  connectionUnreachable?: { connectionProfileId: string; holdUntil: number };
  /** True when the failure is a transient 5xx glitch eligible for 1 bounded in-place retry to preserve prompt cache. */
  transientRetryable?: boolean;
  /** Epoch ms when a recorded per-model or provider-stated cooldown expires, when known. */
  cooldownUntil?: number;
  /**
   * Epoch ms until which the router rests this account after a provider overload. Nothing is recorded on the account:
   * this run leaves it for another one, a user's pin included, and the next turn starts from it again.
   */
  routerPausedUntil?: number;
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
  /** Optional sanitized wire failure trace captured at the outbound transport seam (carries HTTP status / Retry-After / traceId when stream errors drop them). */
  failureTrace?: VirtualAccountFailureTrace;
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
  markProfileUsageCooldown,
  recordProfileModelCooldown,
  noteGenuineProviderRateLimitAsync,
  restAccountIfFullAsync,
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
    reporterDeps.markProfileUsageCooldown = overrides?.markProfileUsageCooldown ?? markProfileUsageCooldown;
    reporterDeps.recordProfileModelCooldown = overrides?.recordProfileModelCooldown ?? recordProfileModelCooldown;
    reporterDeps.noteGenuineProviderRateLimitAsync =
      overrides?.noteGenuineProviderRateLimitAsync ?? noteGenuineProviderRateLimitAsync;
    reporterDeps.restAccountIfFullAsync = overrides?.restAccountIfFullAsync ?? restAccountIfFullAsync;
  },
};

/**
 * The account refused because it has too many requests open. It is busy, not used up: nothing is recorded against it, and
 * another account can serve the request now.
 */
export function isBusyAccountRefusal(failoverReason: FailoverReason | null, message: string): boolean {
  return failoverReason === "rate_limit" && isConcurrencyLimitMessage(message);
}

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
      rotatesWithoutBenching(failoverReason) ||
      // A compaction has no other way on from a busy account: it is cancelled
      // when its account refuses and no other is tried.
      isBusyAccountRefusal(failoverReason, message),
    genuineRateLimit,
    message,
  };
}

function extractWireError(
  error: unknown,
  modelId: string | undefined,
  profileId: string,
  now: number,
  failureTrace?: VirtualAccountFailureTrace,
): ProviderWireError {
  const described = describeFailoverError(error);
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const rawHeaders =
    record?.headers instanceof Headers || (record?.headers && typeof record.headers === "object")
      ? (record.headers as ResponseHeaderInput)
      : undefined;
  const msg = described.message || (error instanceof Error ? error.message : typeof error === "string" ? error : "");
  const status =
    typeof described.status === "number"
      ? described.status
      : typeof record?.status === "number"
        ? record.status
        : typeof record?.statusCode === "number"
          ? record.statusCode
          : typeof failureTrace?.status === "number"
            ? failureTrace.status
            : extractLeadingHttpStatus(msg)?.code;
  let headers: ResponseHeaderInput | undefined = rawHeaders;
  if (!headers && (failureTrace?.retryAfterSec || failureTrace?.traceId || described.retryAfterMs)) {
    const synthesized: Record<string, string> = {};
    const retryAfterSec =
      failureTrace?.retryAfterSec ??
      (typeof described.retryAfterMs === "number" &&
      Number.isFinite(described.retryAfterMs) &&
      described.retryAfterMs > 0
        ? Math.ceil(described.retryAfterMs / 1000)
        : undefined);
    if (retryAfterSec !== undefined) {
      synthesized["retry-after"] = String(retryAfterSec);
    }
    if (failureTrace?.traceId) {
      synthesized["x-cpa-trace-id"] = failureTrace.traceId;
    }
    if (Object.keys(synthesized).length > 0) {
      headers = synthesized;
    }
  }
  const networkError =
    status === undefined &&
    /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ESOCKETTIMEDOUT|ENOTFOUND|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ECONNABORTED|EPIPE|EAI_AGAIN|fetch failed|network error|network request failed|socket hang up|connection refused)\b/i.test(
      `${described.code ?? ""} ${msg}`,
    );
  return {
    ...(status !== undefined ? { status } : {}),
    ...(described.code ? { code: described.code } : {}),
    ...(msg ? { message: msg } : {}),
    ...(headers ? { headers } : {}),
    ...(modelId ? { modelId } : {}),
    profileId,
    networkError,
    now,
  };
}

const HTTP_408_RETRY_MARKER_RE = /\bhttp\s*408\b|\(408\)\s*:|["']?(?:status|statusCode|code)["']?\s*[:=]\s*408\b/i;

function isTransientRetryableWithoutLimit(error: unknown, verdict: ProviderAccountFailureVerdict): boolean {
  if (
    isAbortLikeError(error) ||
    verdict.genuineRateLimit ||
    verdict.profileFailureReason === "auth" ||
    verdict.profileFailureReason === "auth_permanent" ||
    verdict.profileFailureReason === "suspended" ||
    verdict.profileFailureReason === "billing"
  ) {
    return false;
  }
  const described = describeFailoverError(error);
  const status = described.status;
  if (
    typeof status === "number" &&
    status >= 500 &&
    status < 600 &&
    verdict.failoverReason !== "overloaded" &&
    verdict.failoverReason !== "rate_limit" &&
    verdict.failoverReason !== "model_not_found"
  ) {
    return true;
  }
  if (verdict.failoverReason !== "timeout") {
    return false;
  }
  const msg = (described.message || verdict.message || "").trim();
  // Never retry Arc's long stall guards (180s first-content / 5m mid-stream silence).
  if (/provider response stalled (?:before first content|mid-stream)/i.test(msg)) {
    return false;
  }
  if (status === 408 || extractLeadingHttpStatus(msg)?.code === 408 || HTTP_408_RETRY_MARKER_RE.test(msg)) {
    return true;
  }
  return isTransientNetworkOrStreamDropMessage(msg);
}

/**
 * Whether a router's answer refuses this one model on this one account. The router lists its project's models for every
 * account, whatever the account's plan, so a listed model is no proof: only one the account has served is. Then a 404 is
 * an odd moment of the provider's, and the adapter rests the model as before.
 */
function routerRefusesModel(
  err: ProviderWireError,
  ref: { provider: string; modelId: string; profileId: string },
): boolean {
  const message = err.message ?? "";
  if (err.status === 403) {
    return isModelUnavailableOnAccountErrorMessage(message) && !isVendorSuspensionErrorMessage(message);
  }
  return isRouterModelNotFound(err.status, message) && !isModelServedByAccount(ref);
}

async function recordProviderAccountFailure(
  params: ProviderAccountFailureReporterParams,
  error: unknown,
  options?: ProviderAccountFailureReportOptions,
): Promise<ProviderAccountFailureVerdict> {
  // A turn cancelled before it ran never reached the account: record nothing, cool nothing, rotate nowhere.
  if (isCommandLaneCancelled(error)) {
    return {
      failoverReason: null,
      profileFailureReason: null,
      shouldRotate: false,
      genuineRateLimit: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const now = params.now?.() ?? Date.now();
  const profileId = params.profileId;

  // Never feed a local OutboundTransportError (e.g. `connection_unhealthy`) back into
  // `adapter.classifyError`, which would re-arm or extend the router connection hold from its own refusal.
  if (error instanceof OutboundTransportError) {
    if (error.reason === "connection_unhealthy") {
      const adapter = getVirtualAccountAdapter(error.via.adapter);
      const health = adapter?.connectionHealth(error.connectionProfileId, now);
      return {
        failoverReason: "overloaded",
        profileFailureReason: null,
        shouldRotate: true,
        genuineRateLimit: false,
        message: error.message,
        ...(health && !health.healthy
          ? { connectionUnreachable: { connectionProfileId: error.connectionProfileId, holdUntil: health.until } }
          : {}),
      };
    }
    return {
      failoverReason: "overloaded",
      profileFailureReason: null,
      shouldRotate: true,
      genuineRateLimit: false,
      message: error.message,
      localRefusal: error.reason,
    };
  }

  // Virtual accounts route wire failures through `adapter.classifyError` first (D-1203; 02 §4):
  // `account_model_cooldown` records per-model Retry-After and rotates immediately;
  // `connection_unreachable` sets a 20 s router hold and skips sibling accounts on that router without cooling them;
  // transient 5xx gets 1 bounded in-place retry to preserve prompt cache.
  if (profileId && !options?.injected) {
    const cred = params.store.profiles?.[profileId];
    if (cred && isVirtualAccountCredential(cred)) {
      const adapter = getVirtualAccountAdapter(cred.via.adapter);
      if (adapter) {
        const wireErr = extractWireError(error, params.modelId, profileId, now, options?.failureTrace);
        const modelServed = params.modelId
          ? cred.servedModels.some((entry) => entry.trim().toLowerCase() === params.modelId!.trim().toLowerCase()) ||
            Boolean(
              cred.wireModelIds &&
              Object.keys(cred.wireModelIds).some(
                (k) => k.trim().toLowerCase() === params.modelId!.trim().toLowerCase(),
              ),
            )
          : false;
        // Another account of the pool is asked for the model first, as after a cooldown; with none, the walk goes on.
        if (
          params.modelId &&
          routerRefusesModel(wireErr, { provider: params.provider, modelId: params.modelId, profileId })
        ) {
          noteModelRefusedByAccount({ provider: params.provider, modelId: params.modelId, profileId, now });
          return {
            failoverReason: "model_unavailable_on_account",
            profileFailureReason: null,
            shouldRotate: true,
            genuineRateLimit: false,
            message: wireErr.message ?? "",
          };
        }
        const classified = adapter.classifyError(
          {
            connectionProfileId: cred.via.connectionProfileId,
            providerId: cred.via.adapter,
            baseUrl: "",
            now: () => now,
          },
          cred.via,
          { ...wireErr, modelServedByAccount: modelServed },
        );
        const message = wireErr.message ?? classified.reason;
        if (classified.kind === "upstream_error" && classified.pausedUntil !== undefined) {
          noteAccountResting({ profileId, modelId: params.modelId, until: classified.pausedUntil, now });
        }
        if (classified.kind === "account_model_cooldown") {
          if (params.modelId) {
            await reporterDeps
              .recordProfileModelCooldown({
                store: params.store,
                profileId,
                modelId: params.modelId,
                until: classified.retryAt,
                ...(classified.trace.retryAfterSec !== undefined ? { untilGiven: true } : {}),
                reason: classified.reason,
                traceId: classified.trace.traceId,
                upstreamError: classified.trace.upstreamError,
                agentDir: params.agentDir,
                now,
              })
              .catch(() => {
                // Fail-open bookkeeping; rotation still proceeds.
              });
          }
          if (
            !isNoLimitReason(classified.reason) &&
            (!params.allowedBenchReasons || params.allowedBenchReasons.has("rate_limit"))
          ) {
            const { provider, store, agentDir, cfg } = params;
            await reporterDeps.restAccountIfFullAsync({ provider, profileId, store, now, agentDir, cfg }).catch(() => {
              // Fail-open bookkeeping: the refused model rests either way.
            });
          }
          return {
            failoverReason: "rate_limit",
            profileFailureReason: null,
            shouldRotate: true,
            genuineRateLimit: false,
            message,
            cooldownUntil: classified.retryAt,
          };
        }
        if (classified.kind === "connection_unreachable") {
          return {
            failoverReason: "overloaded",
            profileFailureReason: null,
            shouldRotate: true,
            genuineRateLimit: false,
            message,
            connectionUnreachable: {
              connectionProfileId: cred.via.connectionProfileId,
              holdUntil: classified.holdUntil,
            },
          };
        }
        if (classified.kind === "auth_expired") {
          await reporterDeps
            .markAuthProfileFailure({
              store: params.store,
              profileId,
              reason: "auth_permanent",
              cfg: params.cfg,
              agentDir: params.agentDir,
              runId: params.runId,
            })
            .catch(() => {});
          return {
            failoverReason: "auth_permanent",
            profileFailureReason: "auth_permanent",
            shouldRotate: true,
            genuineRateLimit: false,
            message,
          };
        }
        // The vendor suspended the account: bench it as long as a dead sign-in, but under its own
        // reason, so every surface says "suspended, appeal" and none says "reconnect".
        if (classified.kind === "account_suspended") {
          await reporterDeps
            .markAuthProfileFailure({
              store: params.store,
              profileId,
              reason: "suspended",
              cfg: params.cfg,
              agentDir: params.agentDir,
              runId: params.runId,
            })
            .catch(() => {});
          return {
            failoverReason: "suspended",
            profileFailureReason: "suspended",
            shouldRotate: true,
            genuineRateLimit: false,
            message,
          };
        }
        if (classified.kind === "model_not_found") {
          if (params.modelId) {
            noteModelRefusedByAccount({
              provider: params.provider,
              modelId: params.modelId,
              profileId,
              now,
            });
          }
          return {
            failoverReason: "model_not_found",
            profileFailureReason: null,
            shouldRotate: false,
            genuineRateLimit: false,
            message,
          };
        }
        if (classified.kind === "upstream_error" && classified.retryable) {
          return {
            failoverReason: "overloaded",
            profileFailureReason: null,
            shouldRotate: true,
            genuineRateLimit: false,
            message,
            // An account the router is resting would only refuse again, so it gets no second try in place.
            ...(classified.pausedUntil === undefined
              ? { transientRetryable: true }
              : { routerPausedUntil: classified.pausedUntil }),
          };
        }
      }
    } else if (cred && isClientKeyRouterProvider(cred.provider || params.provider)) {
      // Client-key-only router connections (`cliproxy:default`, `player-one-provider:default`,
      // `player-one-provider:plan-*`, Player One Trial plan accounts, or custom CLIProxyAPI router rows)
      // front many upstream accounts behind one profile: cool only the affected model on per-model
      // quota 429s or router `model_cooldown`, never the whole router connection. Key-wide quotas
      // and auth refusals (401/403) still bench the profile as before.
      const wireErr = extractWireError(error, params.modelId, profileId, now, options?.failureTrace);
      const routerClass = classifyClientKeyRouterFailure({
        status: wireErr.status,
        code: wireErr.code,
        message: wireErr.message,
        headers: wireErr.headers,
        modelId: params.modelId,
        now,
      });
      const message = wireErr.message ?? routerClass?.reason ?? "";
      if (routerClass?.kind === "model_cooldown") {
        if (!params.allowedBenchReasons || params.allowedBenchReasons.has("rate_limit")) {
          await reporterDeps
            .recordProfileModelCooldown({
              store: params.store,
              profileId,
              modelId: routerClass.modelId,
              until: routerClass.retryAt,
              ...(routerClass.untilGiven ? { untilGiven: true } : {}),
              reason: routerClass.reason,
              traceId: options?.failureTrace?.traceId,
              upstreamError: routerClass.upstreamError,
              agentDir: params.agentDir,
              now,
            })
            .catch(() => {
              // Fail-open bookkeeping; fallback to another model on the same router still proceeds.
            });
        }
        return {
          failoverReason: "rate_limit",
          profileFailureReason: null,
          shouldRotate: true,
          genuineRateLimit: false,
          message,
          cooldownUntil: routerClass.retryAt,
        };
      }
      if (routerClass?.kind === "upstream_overloaded") {
        noteAccountResting({ profileId, modelId: params.modelId, until: routerClass.pausedUntil, now });
        return {
          failoverReason: "overloaded",
          profileFailureReason: null,
          shouldRotate: true,
          genuineRateLimit: false,
          message,
          routerPausedUntil: routerClass.pausedUntil,
        };
      }
      if (routerClass?.kind === "key_concurrency_throttle") {
        return {
          failoverReason: "overloaded",
          profileFailureReason: null,
          shouldRotate: true,
          genuineRateLimit: false,
          message,
          transientRetryable: true,
        };
      }
      if (routerClass?.kind === "model_not_allowed_for_key") {
        noteModelRefusedByAccount({
          provider: params.provider,
          modelId: routerClass.modelId,
          profileId,
          now,
        });
        return {
          failoverReason: "model_unavailable_on_account",
          profileFailureReason: null,
          shouldRotate: true,
          genuineRateLimit: false,
          message,
        };
      }
      if (routerClass?.kind === "key_quota_exhausted") {
        if (!params.allowedBenchReasons || params.allowedBenchReasons.has("rate_limit")) {
          if (routerClass.retryAt !== undefined && routerClass.retryAt > now) {
            await reporterDeps
              .markProfileUsageCooldown({
                store: params.store,
                profileId,
                until: routerClass.retryAt,
                reason: "plan-limit",
                now,
                recordFailureAt: true,
                agentDir: params.agentDir,
              })
              .catch(() => {});
          } else {
            await reporterDeps
              .markAuthProfileFailure({
                store: params.store,
                profileId,
                reason: "rate_limit",
                cfg: params.cfg,
                agentDir: params.agentDir,
                runId: params.runId,
              })
              .catch(() => {});
          }
        }
        return {
          failoverReason: "rate_limit",
          profileFailureReason: "rate_limit",
          shouldRotate: true,
          genuineRateLimit: true,
          message,
          ...(routerClass.retryAt !== undefined ? { cooldownUntil: routerClass.retryAt } : {}),
        };
      }
    }
  }

  const rawVerdict = options?.verdict ?? classifyProviderAccountFailure(error);
  const profileFailureReason =
    rawVerdict.profileFailureReason &&
    (!params.allowedBenchReasons || params.allowedBenchReasons.has(rawVerdict.profileFailureReason))
      ? rawVerdict.profileFailureReason
      : null;
  const baseVerdict: ProviderAccountFailureVerdict =
    profileFailureReason === rawVerdict.profileFailureReason ? rawVerdict : { ...rawVerdict, profileFailureReason };
  const verdict: ProviderAccountFailureVerdict = isTransientRetryableWithoutLimit(error, baseVerdict)
    ? { ...baseVerdict, transientRetryable: true }
    : baseVerdict;
  if (options?.injected) {
    // The durable-write refusal: an injected verdict routes but never records.
    return verdict;
  }
  if (!profileId) {
    return verdict;
  }

  // The plan boundary, remembered per account and per model so the walk stops
  // knocking on the same door every turn (#732). Not a bench: nothing else
  // about this account changes.
  // A model-not-found ends what the account is known to serve (a harness's start, `gateway/harness-pool/served-models.ts`)
  // and leaves chat's routing as it was; the plan boundary is also remembered so the walk stops knocking (#732).
  const refusedKind =
    verdict.failoverReason === "model_not_found"
      ? "not_found"
      : verdict.failoverReason === "model_unavailable_on_account"
        ? "not_on_plan"
        : undefined;
  if (refusedKind && params.modelId) {
    recordModelRefusedByAccount({
      provider: params.provider,
      modelId: params.modelId,
      profileId,
      kind: refusedKind,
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
  "suspended",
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
  if (isCommandLaneCancelled(error)) {
    return true;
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
