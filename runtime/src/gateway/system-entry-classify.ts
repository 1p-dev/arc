import type { TerminalModelFailurePresentation } from "../agents/model-fallback-failure.js";
import { formatRevokedAuthTokenErrorMessage } from "../agents/pi-embedded-helpers/errors.js";
import {
  isAuthErrorMessage,
  isBillingErrorMessage,
  isOverloadedErrorMessage,
  isPeriodicUsageLimitErrorMessage,
  isRateLimitErrorMessage,
  isRevokedAuthTokenErrorMessage,
  isTimeoutErrorMessage,
  isTransientProviderLimitMessage,
} from "../agents/pi-embedded-helpers/failover-matches.js";
import type { FailoverReason } from "../agents/pi-embedded-helpers/types.js";
import { isRouterUpstreamOverload } from "../agents/providers/router-upstream-overload.js";
import type { SystemEntryType, SystemSeverity } from "../sessions/system-entry.js";
import {
  extractLeadingHttpStatus,
  formatRawAssistantErrorForUi,
  isCloudflareOrHtmlErrorPage,
} from "../shared/assistant-error-format.js";

export type ClassifiedSystemError = {
  type: SystemEntryType;
  severity: SystemSeverity;
  /** Human-facing text for the system notice (the raw error is kept in data.rawError). */
  text: string;
  /** Grouping key, "provider:type" when the provider is known. */
  rollupKey: string;
  data: Record<string, unknown>;
};

type RunErrorContext = {
  provider?: string;
  model?: string;
  rawError?: string;
  modelFailure?: TerminalModelFailurePresentation;
};

function systemEntryTypeForModelFailure(reason: FailoverReason): SystemEntryType {
  switch (reason) {
    case "auth":
    case "auth_permanent":
    case "session_expired":
    case "no_usable_account":
      return "auth";
    case "billing":
      return "billing";
    case "rate_limit":
      return "rate-limit";
    case "overloaded":
      return "overloaded";
    case "timeout":
      return "timeout";
    case "context_too_small":
      return "context-overflow";
    // #542: a drain is an instance-availability condition, not an API error.
    // The type already exists; the reason simply never reached it before.
    case "gateway_restarting":
      return "gateway-restart";
    default:
      return "api-error";
  }
}

function severityForSystemError(type: SystemEntryType): SystemSeverity {
  return type === "rate-limit" ||
    type === "overloaded" ||
    type === "timeout" ||
    type === "transport" ||
    // A restart is transient and self-clearing: warn, not error (#542).
    type === "gateway-restart"
    ? "warn"
    : "error";
}

/**
 * Map a raw provider/run error string to a typed system entry. The single place
 * that turns the existing error-matching heuristics (failover-matches.ts) into
 * a system-entry classification, so every error surface tags consistently.
 *
 * Order matters: more specific / blocking classes are checked first (billing
 * and usage limits before generic rate limiting; transport HTML pages before
 * timeout patterns).
 */
export function classifyErrorToSystemEntry(
  rawError: string,
  ctx?: { provider?: string; model?: string },
): ClassifiedSystemError {
  const raw = (rawError ?? "").trim();

  let type: SystemEntryType;
  if (isBillingErrorMessage(raw)) {
    type = "billing";
  } else if (isPeriodicUsageLimitErrorMessage(raw)) {
    type = "usage-limit";
  } else if (isAuthErrorMessage(raw)) {
    type = "auth";
  } else if (isRouterUpstreamOverload(raw)) {
    // Before transport: the quoted error may hold a 503 and "UNAVAILABLE" (Google's status word).
    type = "overloaded";
  } else if (isCloudflareOrHtmlErrorPage(raw) || (/\bunavailable\b/i.test(raw) && /\b50[234]\b/.test(raw))) {
    // Cloudflare/HTML 5xx pages, and the formatted "service temporarily
    // unavailable (HTTP 50x)" message (the upstream formatter strips the raw
    // HTML signature before we see it) -- both are infrastructure/transport.
    type = "transport";
  } else if (isOverloadedErrorMessage(raw) || isTransientProviderLimitMessage(raw)) {
    // A genuine provider overload, or a transient "rate limited" throttle that is
    // really a server-side capacity limit (not the caller's usage limit) — both
    // are retryable provider-side conditions, checked before rate-limit so the
    // bare "rate limited" throttle isn't mislabelled as the user hitting a limit.
    type = "overloaded";
  } else if (isRateLimitErrorMessage(raw)) {
    type = "rate-limit";
  } else if (isTimeoutErrorMessage(raw)) {
    type = "timeout";
  } else {
    type = "api-error";
  }

  // Transient/retryable classes are warnings; blocking classes are errors.
  const severity = severityForSystemError(type);

  const provider = ctx?.provider?.trim();
  const model = ctx?.model?.trim();
  const httpStatus = extractLeadingHttpStatus(raw)?.code;

  const data: Record<string, unknown> = { rawError: raw };
  if (provider) {
    data.provider = provider;
  }
  if (model) {
    data.model = model;
  }
  if (typeof httpStatus === "number") {
    data.httpStatus = httpStatus;
  }

  return {
    type,
    severity,
    text: isRevokedAuthTokenErrorMessage(raw)
      ? formatRevokedAuthTokenErrorMessage(provider)
      : formatRawAssistantErrorForUi(raw),
    rollupKey: provider ? `${provider}:${type}` : type,
    data,
  };
}

/**
 * Canonical copy for a run that failed without any detailed error reaching us.
 * Phrased so the web UI's classifier maps it to its `run_incomplete` category
 * ("agent run failed" + "no detailed"), rendering the calm "That response didn't
 * finish / continue" card rather than a raw error.
 */
const RUN_INCOMPLETE_TEXT = "The agent run failed. No detailed error was captured.";

/**
 * Classify a *run failure* into a system entry, tolerating the detail-less case.
 *
 * When a run resolves as failed but no error detail reached us (the "no detailed
 * lifecycle error" path the UI used to only float a client-side placeholder for),
 * produce a `run-incomplete` entry so the failure is still persisted in
 * transcript order and survives reload. Otherwise defers to
 * classifyErrorToSystemEntry. The single place every run-error emitter funnels
 * through, so a failure always becomes a durable entry, with or without detail.
 */
export function classifyRunErrorToSystemEntry(
  errorMessage: string | undefined,
  ctx?: RunErrorContext,
): ClassifiedSystemError {
  if (ctx?.modelFailure) {
    const failure = ctx.modelFailure;
    const type = systemEntryTypeForModelFailure(failure.reason);
    const provider = failure.provider?.trim() || ctx.provider?.trim();
    const model = ctx.model?.trim();
    const rawError = ctx.rawError?.trim() || (errorMessage ?? "").trim();
    if (failure.sentenceOnly) {
      // The card draws a provider header for `modelFailure` and a line for a model, so the entry carries neither.
      return {
        type,
        severity: severityForSystemError(type),
        text: `⚠️ ${failure.title}. ${failure.message}`,
        rollupKey: type,
        data: { rawError, startRefused: true },
      };
    }
    const data: Record<string, unknown> = {
      modelFailure: failure,
      rawError,
    };
    if (provider) {
      data.provider = provider;
    }
    if (model) {
      data.model = model;
    }
    return {
      type,
      severity: severityForSystemError(type),
      text: `⚠️ ${failure.title}. ${failure.message}`,
      rollupKey: provider ? `${provider}:${type}` : type,
      data,
    };
  }
  const raw = (errorMessage ?? "").trim();
  if (raw) {
    return classifyErrorToSystemEntry(raw, ctx);
  }
  const provider = ctx?.provider?.trim();
  const data: Record<string, unknown> = {};
  if (provider) {
    data.provider = provider;
  }
  if (ctx?.model?.trim()) {
    data.model = ctx.model.trim();
  }
  return {
    type: "run-incomplete",
    severity: "warn",
    text: RUN_INCOMPLETE_TEXT,
    rollupKey: provider ? `${provider}:run-incomplete` : "run-incomplete",
    data,
  };
}
