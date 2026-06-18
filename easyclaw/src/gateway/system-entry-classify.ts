import {
  isAuthErrorMessage,
  isBillingErrorMessage,
  isOverloadedErrorMessage,
  isPeriodicUsageLimitErrorMessage,
  isRateLimitErrorMessage,
  isTimeoutErrorMessage,
  isTransientProviderLimitMessage,
} from "../agents/pi-embedded-helpers/failover-matches.js";
import {
  extractLeadingHttpStatus,
  formatRawAssistantErrorForUi,
  isCloudflareOrHtmlErrorPage,
} from "../shared/assistant-error-format.js";
import type { SystemEntryType, SystemSeverity } from "../sessions/system-entry.js";

export type ClassifiedSystemError = {
  type: SystemEntryType;
  severity: SystemSeverity;
  /** Human-facing text for the system notice (the raw error is kept in data.rawError). */
  text: string;
  /** Grouping key, "provider:type" when the provider is known. */
  rollupKey: string;
  data: Record<string, unknown>;
};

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
  const severity: SystemSeverity =
    type === "rate-limit" || type === "overloaded" || type === "timeout" || type === "transport"
      ? "warn"
      : "error";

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
    text: formatRawAssistantErrorForUi(raw),
    rollupKey: provider ? `${provider}:${type}` : type,
    data,
  };
}
