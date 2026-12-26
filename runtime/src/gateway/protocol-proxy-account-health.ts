/**
 * Feed classified upstream failures on the translated protocol-proxy routes
 * (OpenAI Chat Completions, non-forwarded OpenAI Responses, translating Anthropic Messages)
 * into the runtime's existing account health and cooldown paths, matching the thresholds
 * of the forwarding account-attempts loop (`protocol-proxy-account-attempts.ts`).
 */

import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { ensureAuthProfileStore, type AuthProfileFailureReason } from "../agents/auth-profiles.js";
import { isVirtualAccountCredential } from "../agents/auth-profiles/virtual-account-fields.js";
import {
  classifyProviderAccountFailure,
  createProviderAccountFailureReporter,
  DIRECT_CALLER_BENCH_REASONS,
  isAbortLikeError,
} from "../agents/cooldown/provider-account-failure.js";
import { isClientKeyRouterProvider } from "../agents/cooldown/router-model-cooldown.js";
import { normalizeProviderId } from "../agents/provider-id.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readAccountLimit, type AccountLimit, type Refusal } from "./harness-pool/limit-signal.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { restAccountAtLimit } from "./harness-pool/resting.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import {
  extractFailureBody,
  extractFailureHeaders,
  extractUpstreamStatus,
  parseRealRetryAfterMsFromHeaders,
} from "./protocol-proxy-failure.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";

const log = createSubsystemLogger("gateway/protocol-proxy-account-health");

/** Maximum provider-stated reset/Retry-After ahead of now (matches `limit-signal.ts`). */
const MAX_STATED_RESET_AHEAD_MS = 32 * 24 * 60 * 60 * 1_000;

/**
 * Narrow allowlist of non-limit failure reasons allowed to bench an account from
 * a translated proxy route: excludes `format` (400), `unknown`, `timeout` (5xx),
 * `overloaded` (529), and `rate_limit` (handled through `readAccountLimit` +
 * `restAccountAtLimit` so thresholds match `protocol-proxy-account-attempts.ts`).
 */
export const TRANSLATED_PROXY_BENCH_REASONS: ReadonlySet<AuthProfileFailureReason> = new Set([
  "billing",
  "auth",
  "auth_permanent",
  "suspended",
  "session_expired",
]);

function isLocalRefusalError(error: unknown): boolean {
  const name = (error as { name?: unknown } | undefined)?.name;
  return (
    name === "OutboundTransportError" ||
    name === "BoundCredentialDestinationError" ||
    name === "ProtocolRequestError" ||
    (error as { cause?: { name?: unknown } } | undefined)?.cause?.name === "BoundCredentialDestinationError"
  );
}

/**
 * Report a translated-route upstream failure into account health / cooldown state.
 * Fail-open: bookkeeping faults are logged and never mask the upstream reply.
 */
export async function reportTranslatedProxyFailure(params: {
  error: unknown;
  resolved: ProtocolProxyModel | undefined;
  servingPool?: HarnessPool;
  aborted: boolean;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  now?: () => number;
}): Promise<void> {
  if (params.aborted) {
    return;
  }
  const profileId = params.resolved?.profileId?.trim();
  if (!profileId || !params.resolved) {
    return;
  }
  if (
    params.error instanceof ProtocolRequestError ||
    isAbortLikeError(params.error) ||
    isLocalRefusalError(params.error)
  ) {
    return;
  }

  try {
    const now = params.now?.() ?? Date.now();
    const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();
    const store = params.servingPool?.store ?? ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const cred = store.profiles[profileId];
    if (!cred) {
      return;
    }
    const provider = normalizeProviderId(cred.provider || params.resolved.model.provider);
    const isHarnessCaller = params.servingPool?.caller !== undefined;
    const status = extractUpstreamStatus(params.error);

    // Statusless rate-limit errors (mid-stream SSE `rate_limit_error`, Codex WS) carry no HTTP
    // status. Pre-classify up front so both router/`:via:` and direct accounts apply the caller
    // gate instead of falling through to the reporter's generic burst / whole-profile bench path.
    const preclassified = status === undefined ? classifyProviderAccountFailure(params.error) : undefined;
    const isStatuslessRateLimit =
      preclassified !== undefined && (preclassified.failoverReason === "rate_limit" || preclassified.genuineRateLimit);

    // Virtual (`:via:`) and client-key router accounts route through the reporter's
    // per-model cooldown / adapter classification, matching `protocol-proxy-account-attempts.ts`.
    if (isVirtualAccountCredential(cred) || isClientKeyRouterProvider(provider)) {
      if (isStatuslessRateLimit && !isHarnessCaller) {
        return;
      }
      const reporter = createProviderAccountFailureReporter({
        provider,
        profileId,
        modelId: params.resolved.model.id,
        store,
        cfg: params.cfg,
        agentDir,
        now: () => now,
        allowedBenchReasons: DIRECT_CALLER_BENCH_REASONS,
      });
      // For harness callers on statusless rate-limit errors, pass a 429 hint via `failureTrace` so
      // `classifyClientKeyRouterFailure` / `adapter.classifyError` applies per-model cooldown
      // instead of falling back to the generic whole-profile bench + burst path.
      const failureTrace = isStatuslessRateLimit
        ? {
            connectionProfileId: isVirtualAccountCredential(cred) ? cred.via.connectionProfileId : profileId,
            profileId,
            modelId: params.resolved.model.id,
            status: 429,
          }
        : undefined;
      const verdict = await reporter.report(params.error, failureTrace ? { failureTrace } : undefined);
      if (verdict.failoverReason === "rate_limit") {
        params.servingPool?.limitMet(
          profileId,
          verdict.cooldownUntil && verdict.cooldownUntil > now
            ? { until: verdict.cooldownUntil, modelId: params.resolved.model.id }
            : undefined,
        );
      } else if (
        verdict.shouldRotate &&
        // Rested by its router after a provider overload: a harness set to wait stays on it, as at a limit.
        !(verdict.routerPausedUntil !== undefined && params.servingPool?.limitMet(profileId, undefined, "paused"))
      ) {
        params.servingPool?.accountRefused(profileId);
      }
      return;
    }

    const body = extractFailureBody(params.error);
    const headers = extractFailureHeaders(params.error);
    const realRetryAfterMs = parseRealRetryAfterMsFromHeaders(headers, now);
    const limitStatus = status ?? (isStatuslessRateLimit ? 429 : undefined);

    if (limitStatus !== undefined) {
      const refusal: Refusal = { status: limitStatus, headers, body, profileId };
      const stated = readAccountLimit({ provider, refusal, cfg: params.cfg, now });
      if (stated.kind !== "none") {
        // Match `protocol-proxy-account-attempts.ts`:
        // - Outside client keys rest ONLY on a window the provider's own reader states (`stated.kind === "account"`).
        // - Harness callers may rest from a real HTTP `Retry-After` header (never guessed from message text),
        //   or count toward the runtime's burst rule.
        const rests = isHarnessCaller || stated.kind === "account";
        const limit: AccountLimit =
          isHarnessCaller &&
          stated.kind === "burst" &&
          realRetryAfterMs !== undefined &&
          realRetryAfterMs > 0 &&
          realRetryAfterMs <= MAX_STATED_RESET_AHEAD_MS
            ? { kind: "account", until: now + realRetryAfterMs, reason: "retry-after" }
            : stated;
        const rest = rests
          ? await restAccountAtLimit({
              limit,
              provider,
              profileId,
              store,
              agentDir,
              cfg: params.cfg,
              now,
            })
          : undefined;
        params.servingPool?.limitMet(profileId, rest);
        return;
      }
    }

    if (isStatuslessRateLimit) {
      return;
    }

    const reporter = createProviderAccountFailureReporter({
      provider,
      profileId,
      modelId: params.resolved.model.id,
      store,
      cfg: params.cfg,
      agentDir,
      now: () => now,
      allowedBenchReasons: TRANSLATED_PROXY_BENCH_REASONS,
    });
    const verdict = await reporter.report(params.error);
    if (verdict.shouldRotate) {
      params.servingPool?.accountRefused(profileId);
    }
  } catch (err) {
    log.warn(`evt=translated-proxy-health-report-failed profile=${profileId} error=${String(err)}`);
  }
}
