import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CONTEXT_OVERFLOW_NOTICE } from "../../canon/displacement.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isCallStackFault } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  extractLeadingHttpStatus,
  formatRawAssistantErrorForUi,
  isCloudflareOrHtmlErrorPage,
  parseApiErrorPayload,
} from "../../shared/assistant-error-format.js";
export {
  extractLeadingHttpStatus,
  formatRawAssistantErrorForUi,
  isCloudflareOrHtmlErrorPage,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { describeAbortReason, readAbortReason } from "../abort-reason.js";
import { currentModelNotOfferedText } from "../model-not-offered.js";
import { parseVendorSuspension } from "../providers/virtual-account-adapter.js";
import { formatSandboxToolPolicyBlockedMessage } from "../sandbox/runtime-status.js";
import { stableStringify } from "../stable-stringify.js";
import {
  BARE_TERMINATED_RE,
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isClientVersionRefusalMessage,
  isModelUnavailableOnAccountErrorMessage,
  isOverloadedErrorMessage,
  isPeriodicUsageLimitErrorMessage,
  isRateLimitErrorMessage,
  isRevokedAuthTokenErrorMessage,
  isTimeoutErrorMessage,
  isTransientProviderLimitMessage,
  isVendorSuspensionErrorMessage,
  matchesFormatErrorPattern,
} from "./failover-matches.js";
import type { FailoverReason } from "./types.js";

export {
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isModelUnavailableOnAccountErrorMessage,
  isOverloadedErrorMessage,
  isRateLimitErrorMessage,
  isRevokedAuthTokenErrorMessage,
  isTimeoutErrorMessage,
  isTransientProviderLimitMessage,
  isVendorSuspensionErrorMessage,
} from "./failover-matches.js";

const log = createSubsystemLogger("errors");

/** A remedy the reader can act on: somewhere to go, or something to do. */
const PROVIDER_STATED_REMEDY_RE =
  /\bhttps?:\/\/|\b(?:add|buy|purchase|top ?up|upgrade|subscribe|renew|recharge|enable|visit|go to|contact|switch to)\b/i;
/** Short enough to be a code or a fragment rather than a stated remedy. */
const PROVIDER_STATED_MIN_LENGTH = 40;
const PROVIDER_STATED_MAX_LENGTH = 300;

/**
 * The provider's OWN sentence out of a 4xx refusal, when it carries a remedy
 * ours cannot. x.ai's entitlement refusal is "You have run out of credits or
 * need a Grok subscription. Add credits at <url> or upgrade at <url>." -- it
 * names where to go, which no generic copy of ours can, and the platform threw
 * it away in favour of "reconnect this provider" (mai, 2026-08-31).
 *
 * ACTIONABLE is the whole test, and it is why this returns undefined far more
 * often than it answers. A bare "insufficient credits" or "Payment Required"
 * states the problem and no remedy, so the generic billing copy -- which does
 * carry one ("top up or switch to a different API key") -- stays the better
 * sentence and keeps its bytes. Anything payload-shaped is refused outright so
 * no blob can reach a card.
 */
export function extractProviderStatedRefusal(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const withoutStatus = extractLeadingHttpStatus(trimmed)?.rest ?? trimmed;
  const unquoted = withoutStatus.replace(/^(["'])([\s\S]*)\1$/, "$2").trim();
  if (unquoted.length < PROVIDER_STATED_MIN_LENGTH || unquoted.length > PROVIDER_STATED_MAX_LENGTH) {
    return undefined;
  }
  if (/[{}]|"\s*:\s*|\bhtml\b|<[a-z]/i.test(unquoted)) {
    return undefined;
  }
  // Prose, not a code: at least one sentence with a verb-sized word run.
  if (!/[a-z]{3}\s+[a-z]{2}/i.test(unquoted)) {
    return undefined;
  }
  if (!PROVIDER_STATED_REMEDY_RE.test(unquoted)) {
    return undefined;
  }
  return /[.!?]$/.test(unquoted) ? unquoted : `${unquoted}.`;
}

export function formatBillingErrorMessage(
  provider?: string,
  model?: string,
  opts?: {
    /** The provider's own actionable sentence, when the body carried one. */
    providerStated?: string;
  },
): string {
  const providerName = provider?.trim();
  const modelName = model?.trim();
  const providerLabel = providerName && modelName ? `${providerName} (${modelName})` : providerName || undefined;
  const stated = opts?.providerStated?.trim();
  if (stated) {
    // One owner for the sentence, and the remedy is the provider's, because
    // ours ("top up or switch to a different API key") is wrong for an OAuth or
    // subscription account and cannot name where to go.
    return providerLabel
      ? `⚠️ ${providerLabel} refused this request — ${stated}`
      : `⚠️ The API provider refused this request — ${stated}`;
  }
  if (providerLabel) {
    return `⚠️ ${providerLabel} returned a billing error — your API key has run out of credits or has an insufficient balance. Check your ${providerName} billing dashboard and top up or switch to a different API key.`;
  }
  return "⚠️ API provider returned a billing error — your API key has run out of credits or has an insufficient balance. Check your provider's billing dashboard and top up or switch to a different API key.";
}

export const BILLING_ERROR_USER_MESSAGE = formatBillingErrorMessage();

export function formatRevokedAuthTokenErrorMessage(provider?: string): string {
  if (provider?.trim().toLowerCase() === "openai-codex") {
    return "ChatGPT sign-in is no longer valid because its OAuth token was revoked. Reconnect this ChatGPT account under Admin → Accounts & Pools.";
  }
  return "The provider sign-in is no longer valid because its OAuth token was revoked. Reconnect this account under Admin → Accounts & Pools.";
}

/**
 * The model exists, the sign-in is fine, and this account's plan does not carry
 * it (#732). Consumers know `openai-codex` as the ChatGPT subscription and have
 * never heard of Codex, so the copy names the subscription (operator ruling,
 * 2026-09-14). The remedy is not the reader's to apply -- the platform is
 * already trying the other accounts and then the next model -- so the sentence
 * reports rather than instructs.
 */
export function formatModelUnavailableOnAccountMessage(provider?: string, model?: string): string {
  const subject = model?.trim() || "This model";
  const plan =
    provider?.trim().toLowerCase() === "openai-codex" ? "this ChatGPT subscription account" : "this account's plan";
  return `${subject} is not included in ${plan}. Trying the other connected accounts, then the next model in the chain.`;
}

function formatModelNotOffered(provider: string | undefined, model: string | undefined): string {
  const modelRef = provider && model ? `${provider}/${model}` : model || "The selected model";
  const refusal = currentModelNotOfferedText(provider, model) ?? `${modelRef} is not available.`;
  return `${refusal} Choose another model under Admin → Routing & Models.`;
}

export function formatAuthenticationErrorMessage(provider?: string): string {
  const providerName = provider?.trim();
  return providerName
    ? `Authentication failed for ${providerName}. Reconnect this provider under Admin → Accounts & Pools.`
    : "Provider authentication failed. Reconnect the affected provider under Admin → Accounts & Pools.";
}

/**
 * The vendor suspended the account (a `suspended` verdict). Never "reconnect":
 * the sign-in works and a new one would be suspended too. The appeal link is
 * named only when the vendor gave one and it passed `safeVendorAppealUrl`.
 */
export function formatVendorSuspensionMessage(provider?: string, appealUrl?: string): string {
  const providerName = provider?.trim() || "The provider";
  const appeal = appealUrl
    ? ` The account owner can appeal at ${appealUrl}.`
    : " The account owner can appeal with the provider.";
  return `${providerName} suspended this account, so reconnecting will not help.${appeal} Arc keeps using your other accounts.`;
}

/**
 * Auth failure WITHOUT evidence of a dead sign-in (#499): a bare 401-class
 * rejection -- the live case was a server-invalidated access token whose
 * refresh chain was fully alive, healed by one refresh. The platform now
 * attempts that refresh itself (#498), so "Reconnect" here would claim a
 * remedy the evidence does not support while the real remedy is already
 * running. Canon doctrine (canon/availability.ts): "Signed out" copy is
 * earned by terminal evidence alone.
 */
export function formatTransientAuthErrorMessage(provider?: string): string {
  const providerName = provider?.trim();
  return providerName
    ? `Authentication failed for ${providerName}; its sign-in refreshes automatically. If this repeats, check Admin → Accounts & Pools.`
    : "Provider authentication failed; sign-ins refresh automatically. If this repeats, check Admin → Accounts & Pools.";
}

/**
 * Humanise the raw reason a compaction failure carries. The reason nests the
 * provider error verbatim (e.g. "Summarization failed: 429 {rate_limit_error
 * ...}"), so surfacing it directly leaks a JSON blob to the user. Classify it
 * the same way the run-error path does -- rate limit / overload / billing / auth
 * / timeout become a clean line -- and never let a raw payload through.
 *
 * The output is designed to slot into "Compaction failed: <reason> • Context …".
 */
export function formatCompactionFailureReason(rawReason: string | undefined): string {
  const full = (rawReason ?? "").trim();
  if (!full) {
    return "the summariser did not respond";
  }
  // Peel any "<stage> summarization failed:" wrappers to reach the provider error.
  const tail = full.replace(/^(?:[^:]*summariz(?:ation|er)[^:]*failed:\s*)+/i, "").trim() || full;
  if (isTransientProviderLimitMessage(tail)) {
    return "the provider is temporarily limiting requests (not your usage limit), try again in a moment";
  }
  if (isOverloadedErrorMessage(tail)) {
    return "the provider is temporarily overloaded, try again in a moment";
  }
  if (isBillingErrorMessage(tail)) {
    return "the provider returned a billing error, check your provider credits or API key";
  }
  if (isRateLimitErrorMessage(tail)) {
    return "the provider rate-limited the summariser, try again shortly";
  }
  if (isAuthPermanentErrorMessage(tail) || isAuthErrorMessage(tail)) {
    return "the provider rejected authentication, check the provider credentials";
  }
  if (isTimeoutErrorMessage(tail)) {
    return "the summariser timed out, try again";
  }
  // Unknown shape: if there is any raw payload (JSON blob or a leading HTTP
  // status), format it so no braces/JSON leak; otherwise keep the short prose
  // reason but never surface a long raw blob.
  if (isRawApiErrorPayload(tail) || tail.includes("{") || /^\s*\d{3}\b/.test(tail)) {
    return formatRawAssistantErrorForUi(tail);
  }
  return tail.length > 200 ? "the summariser failed (provider error); see logs" : tail;
}

const RATE_LIMIT_ERROR_USER_MESSAGE = "⚠️ API rate limit reached. Please try again later.";
const OVERLOADED_ERROR_USER_MESSAGE = "The AI service is temporarily overloaded. Please try again in a moment.";
// Anthropic's bare `rate_limit_error`/"Rate limited" is usually a transient
// server-side throttle, not the caller's usage limit (see
// isTransientProviderLimitMessage). Say so plainly — the "(not your usage limit)"
// wording also makes this copy classify as overloaded downstream (system entry +
// UI), so it gets the calm "provider is busy, try again" treatment, not a
// "you hit your limit" one.
const TRANSIENT_LIMIT_ERROR_USER_MESSAGE =
  "⚠️ The provider is temporarily limiting requests (not your usage limit). Please try again in a moment.";

function formatRateLimitOrOverloadedErrorCopy(raw: string): string | undefined {
  // Order matters. The transient throttle must be matched before the generic
  // rate-limit copy, because its raw form ("rate_limit_error" / "Rate limited")
  // also satisfies isRateLimitErrorMessage. Overloaded is checked before
  // rate-limit too, mirroring classifyErrorToSystemEntry, so an overload that
  // happens to carry a "rate limited" tag isn't mislabelled as the user's limit.
  if (isTransientProviderLimitMessage(raw)) {
    return TRANSIENT_LIMIT_ERROR_USER_MESSAGE;
  }
  if (isOverloadedErrorMessage(raw)) {
    return OVERLOADED_ERROR_USER_MESSAGE;
  }
  if (isRateLimitErrorMessage(raw)) {
    return RATE_LIMIT_ERROR_USER_MESSAGE;
  }
  return undefined;
}

function formatTransportErrorCopy(raw: string): string | undefined {
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();

  if (/\beconnrefused\b/i.test(raw) || lower.includes("connection refused") || lower.includes("actively refused")) {
    return "LLM request failed: connection refused by the provider endpoint.";
  }

  if (
    /\beconnreset\b|\beconnaborted\b|\benetreset\b|\bepipe\b/i.test(raw) ||
    lower.includes("socket hang up") ||
    lower.includes("connection reset") ||
    lower.includes("connection aborted")
  ) {
    return "LLM request failed: network connection was interrupted.";
  }

  if (
    /\benotfound\b|\beai_again\b/i.test(raw) ||
    lower.includes("getaddrinfo") ||
    lower.includes("no such host") ||
    lower.includes("dns")
  ) {
    return "LLM request failed: DNS lookup for the provider endpoint failed.";
  }

  if (
    /\benetunreach\b|\behostunreach\b|\behostdown\b/i.test(raw) ||
    lower.includes("network is unreachable") ||
    lower.includes("host is unreachable")
  ) {
    return "LLM request failed: the provider endpoint is unreachable from this host.";
  }

  if (
    lower.includes("fetch failed") ||
    BARE_TERMINATED_RE.test(raw) ||
    lower.includes("connection error") ||
    lower.includes("network request failed")
  ) {
    return "LLM request failed: network connection error.";
  }

  return undefined;
}

/** Matches a bare abort error string (SDK `APIUserAbortError`, our carrier, or
 *  a plain "aborted"). These carry no provider detail worth showing raw. */
export function isAbortStopMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const trimmed = raw.trim();
  return (
    /^request (?:was )?aborted\.?$/i.test(trimmed) ||
    /^aborted(?::|$|\.)/i.test(trimmed) ||
    /^the operation was aborted\.?$/i.test(trimmed)
  );
}

function isReasoningConstraintErrorMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();
  return (
    lower.includes("reasoning is mandatory") ||
    lower.includes("reasoning is required") ||
    lower.includes("requires reasoning") ||
    (lower.includes("reasoning") && lower.includes("cannot be disabled"))
  );
}

function hasRateLimitTpmHint(raw: string): boolean {
  const lower = raw.toLowerCase();
  return /\btpm\b/i.test(lower) || lower.includes("tokens per minute");
}

export function isContextOverflowError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }
  const lower = errorMessage.toLowerCase();

  // Groq uses 413 for TPM (tokens per minute) limits, which is a rate limit, not context overflow.
  if (hasRateLimitTpmHint(errorMessage)) {
    return false;
  }

  if (isReasoningConstraintErrorMessage(errorMessage)) {
    return false;
  }

  const hasRequestSizeExceeds = lower.includes("request size exceeds");
  const hasContextWindow =
    lower.includes("context window") || lower.includes("context length") || lower.includes("maximum context length");
  return (
    lower.includes("request_too_large") ||
    lower.includes("request exceeds the maximum size") ||
    lower.includes("context length exceeded") ||
    lower.includes("maximum context length") ||
    lower.includes("prompt is too long") ||
    lower.includes("prompt too long") ||
    lower.includes("exceeds model context window") ||
    lower.includes("model token limit") ||
    (hasRequestSizeExceeds && hasContextWindow) ||
    lower.includes("context overflow:") ||
    lower.includes("exceed context limit") ||
    lower.includes("exceeds the model's maximum context") ||
    (lower.includes("max_tokens") && lower.includes("exceed") && lower.includes("context")) ||
    (lower.includes("input length") && lower.includes("exceed") && lower.includes("context")) ||
    (lower.includes("413") && lower.includes("too large")) ||
    // Anthropic API and OpenAI-compatible providers (e.g. ZhipuAI/GLM) return this stop reason
    // when the context window is exceeded. pi-ai surfaces it as "Unhandled stop reason: model_context_window_exceeded".
    lower.includes("context_window_exceeded") ||
    // Too many images for one request. Answered images stay in the history until compaction (A-1126), so a long
    // chat can pass Anthropic's image limits: over 20 images in a request holds every one to a stricter size
    // ("... exceed max allowed size for many-image requests: 2000 pixels", a 400), and a request has a maximum image
    // count. Either way the history carries too much, which is what compaction is for: classed as an overflow, the
    // run compacts and retries rather than failing every turn after. The count error's text is matched only on
    // "too many images"; no live sample of it was at hand.
    lower.includes("for many-image requests") ||
    lower.includes("too many images") ||
    // Chinese proxy error messages for context overflow
    errorMessage.includes("上下文过长") ||
    errorMessage.includes("上下文超出") ||
    errorMessage.includes("上下文长度超") ||
    errorMessage.includes("超出最大上下文") ||
    errorMessage.includes("请压缩上下文")
  );
}

const RETRY_DELAY_CAP_PREFIX_RE = /^server requested \d+(?:\.\d+)?s? retry delay \(max: [^)]+\)\.?\s*/i;
const CONTEXT_WINDOW_TOO_SMALL_RE = /context window.*(too small|minimum is)/i;
const OUTPUT_TOKEN_LIMIT_PARAM_RE = /\b(?:max_tokens|max_output_tokens|max_completion_tokens)\b/i;
const OUTPUT_TOKEN_LIMIT_SIGNAL_RE =
  />\s*[\d,]+|<=|\b(?:maximum|max|limit|most|exceed\w*|above|greater than|less than or equal|too (?:large|big|high))\b/i;
const OUTPUT_TOKEN_CONTEXT_RE = /\b(?:context|prompt|input\s+(?:length|tokens?))\b/i;

function isOutputTokenLimitErrorMessage(raw: string): boolean {
  return (
    OUTPUT_TOKEN_LIMIT_PARAM_RE.test(raw) &&
    OUTPUT_TOKEN_LIMIT_SIGNAL_RE.test(raw) &&
    !OUTPUT_TOKEN_CONTEXT_RE.test(raw)
  );
}
const CONTEXT_OVERFLOW_HINT_RE =
  // The last alternative carries the EXCEED-FIRST word order. Every other
  // branch expects the noun before the verb ("context window ... exceeded"),
  // so OpenAI/Codex's "Your input exceeds the context window of this model"
  // matched nothing and a plainly oversized request was not recognised as an
  // overflow at all -- the compactor then failed outright instead of halving,
  // stranding a 503k-token source on a 372k model (2026-08-15).
  /context.*overflow|context window.*(too (?:large|long)|exceed|over|limit|max(?:imum)?|requested|sent|tokens)|prompt.*(too (?:large|long)|exceed|over|limit|max(?:imum)?)|(?:request|input).*(?:context|window|length|token).*(too (?:large|long)|exceed|over|limit|max(?:imum)?)|exceed\w*\s+(?:the\s+)?(?:model(?:'s)?\s+)?context\s+window/i;
const RATE_LIMIT_HINT_RE =
  /rate limit|too many requests|requests per (?:minute|hour|day)|quota|throttl|429\b|tokens per day/i;

export function isLikelyContextOverflowError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }

  // Groq uses 413 for TPM (tokens per minute) limits, which is a rate limit, not context overflow.
  if (hasRateLimitTpmHint(errorMessage)) {
    return false;
  }

  if (isReasoningConstraintErrorMessage(errorMessage)) {
    return false;
  }

  // Billing/quota errors can contain patterns like "request size exceeds" or
  // "maximum token limit exceeded" that match the context overflow heuristic.
  // Billing is a more specific error class — exclude it early.
  if (isBillingErrorMessage(errorMessage)) {
    return false;
  }

  if (CONTEXT_WINDOW_TOO_SMALL_RE.test(errorMessage)) {
    return false;
  }
  // Rate limit errors can match the broad CONTEXT_OVERFLOW_HINT_RE pattern
  // (e.g., "request reached organization TPD rate limit" matches request.*limit).
  // Exclude them before checking context overflow heuristics.
  if (isRateLimitErrorMessage(errorMessage)) {
    return false;
  }
  if (isContextOverflowError(errorMessage)) {
    return true;
  }
  if (RATE_LIMIT_HINT_RE.test(errorMessage)) {
    return false;
  }
  // Output-token-limit refusals share the 400 invalid_request_error envelope
  // with overflows and trip the broad request.*token.*maximum hint below.
  if (isOutputTokenLimitErrorMessage(errorMessage)) {
    return false;
  }
  return CONTEXT_OVERFLOW_HINT_RE.test(errorMessage);
}

export function isCompactionFailureError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }
  const lower = errorMessage.toLowerCase();
  const hasCompactionTerm =
    lower.includes("summarization failed") ||
    lower.includes("auto-compaction") ||
    lower.includes("compaction failed") ||
    lower.includes("compaction");
  if (!hasCompactionTerm) {
    return false;
  }
  // Treat any likely overflow shape as a compaction failure when compaction terms are present.
  // Providers often vary wording (e.g. "context window exceeded") across APIs.
  if (isLikelyContextOverflowError(errorMessage)) {
    return true;
  }
  // Keep explicit fallback for bare "context overflow" strings.
  return lower.includes("context overflow");
}

const OBSERVED_OVERFLOW_TOKEN_PATTERNS = [
  /prompt is too long:\s*~?\s*([\d,]+)\s+tokens\s*>\s*[\d,]+\s+maximum/i,
  /requested\s+~?\s*([\d,]+)\s+tokens/i,
  /resulted in\s+~?\s*([\d,]+)\s+tokens/i,
];

export function extractObservedOverflowTokenCount(errorMessage?: string): number | undefined {
  if (!errorMessage) {
    return undefined;
  }

  for (const pattern of OBSERVED_OVERFLOW_TOKEN_PATTERNS) {
    const match = errorMessage.match(pattern);
    const rawCount = match?.[1]?.replaceAll(",", "");
    if (!rawCount) {
      continue;
    }
    const parsed = Number(rawCount);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }

  return undefined;
}

const FINAL_TAG_RE = /<\s*\/?\s*final\s*>/gi;
const ERROR_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|openai\s*error|anthropic\s*error|gateway\s*error|request failed|failed|exception)(?:\s+\d{3})?[:\s-]+/i;
const CONTEXT_OVERFLOW_ERROR_HEAD_RE =
  /^(?:context overflow:|request_too_large\b|request size exceeds\b|request exceeds the maximum size\b|context length exceeded\b|maximum context length\b|prompt is too long\b|exceeds model context window\b)/i;
const TRANSIENT_HTTP_ERROR_CODES = new Set([499, 500, 502, 503, 504, 521, 522, 523, 524, 529]);
const HTTP_ERROR_HINTS = [
  "error",
  "bad request",
  "not found",
  "unauthorized",
  "forbidden",
  "internal server",
  "service unavailable",
  "gateway",
  "rate limit",
  "overloaded",
  "timeout",
  "timed out",
  "invalid",
  "too many requests",
  "permission",
];

type PaymentRequiredFailoverReason = Extract<FailoverReason, "billing" | "rate_limit">;

const BILLING_402_HINTS = [
  "insufficient credits",
  "insufficient quota",
  "credit balance",
  "insufficient balance",
  "plans & billing",
  "add more credits",
  "top up",
] as const;
const BILLING_402_PLAN_HINTS = ["upgrade your plan", "upgrade plan", "current plan", "subscription"] as const;

const PERIODIC_402_HINTS = ["daily", "weekly", "monthly"] as const;
const RETRYABLE_402_RETRY_HINTS = ["try again", "retry", "temporary", "cooldown"] as const;
const RETRYABLE_402_LIMIT_HINTS = ["usage limit", "rate limit", "organization usage"] as const;
const RETRYABLE_402_SCOPED_HINTS = ["organization", "workspace"] as const;
const RETRYABLE_402_SCOPED_RESULT_HINTS = ["billing period", "exceeded", "reached", "exhausted"] as const;
const RAW_402_MARKER_RE =
  /["']?(?:status|code)["']?\s*[:=]\s*402\b|\bhttp\s*402\b|\berror(?:\s+code)?\s*[:=]?\s*402\b|\b(?:got|returned|received)\s+(?:a\s+)?402\b|^\s*402\s+payment required\b|^\s*402\s+.*used up your points\b/i;
const LEADING_402_WRAPPER_RE =
  /^(?:error[:\s-]+)?(?:(?:http\s*)?402(?:\s+payment required)?|payment required)(?:[:\s-]+|$)/i;

function includesAnyHint(text: string, hints: readonly string[]): boolean {
  return hints.some((hint) => text.includes(hint));
}

function hasExplicit402BillingSignal(text: string): boolean {
  return (
    includesAnyHint(text, BILLING_402_HINTS) ||
    (includesAnyHint(text, BILLING_402_PLAN_HINTS) && text.includes("limit")) ||
    text.includes("billing hard limit") ||
    text.includes("hard limit reached") ||
    (text.includes("maximum allowed") && text.includes("limit"))
  );
}

function hasQuotaRefreshWindowSignal(text: string): boolean {
  return (
    text.includes("subscription quota limit") &&
    (text.includes("automatic quota refresh") || text.includes("rolling time window"))
  );
}

function hasRetryable402TransientSignal(text: string): boolean {
  const hasPeriodicHint = includesAnyHint(text, PERIODIC_402_HINTS);
  const hasSpendLimit = text.includes("spend limit") || text.includes("spending limit");
  const hasScopedHint = includesAnyHint(text, RETRYABLE_402_SCOPED_HINTS);
  return (
    (includesAnyHint(text, RETRYABLE_402_RETRY_HINTS) && includesAnyHint(text, RETRYABLE_402_LIMIT_HINTS)) ||
    (hasPeriodicHint && (text.includes("usage limit") || hasSpendLimit)) ||
    (hasPeriodicHint && text.includes("limit") && text.includes("reset")) ||
    (hasScopedHint &&
      text.includes("limit") &&
      (hasSpendLimit || includesAnyHint(text, RETRYABLE_402_SCOPED_RESULT_HINTS)))
  );
}

function normalize402Message(raw: string): string {
  return raw.trim().toLowerCase().replace(LEADING_402_WRAPPER_RE, "").trim();
}

function classify402Message(message: string): PaymentRequiredFailoverReason {
  const normalized = normalize402Message(message);
  if (!normalized) {
    return "billing";
  }

  if (hasQuotaRefreshWindowSignal(normalized)) {
    return "rate_limit";
  }

  if (hasExplicit402BillingSignal(normalized)) {
    return "billing";
  }

  if (isRateLimitErrorMessage(normalized)) {
    return "rate_limit";
  }

  if (hasRetryable402TransientSignal(normalized)) {
    return "rate_limit";
  }

  return "billing";
}

function classifyFailoverReasonFrom402Text(raw: string): PaymentRequiredFailoverReason | null {
  if (!RAW_402_MARKER_RE.test(raw)) {
    return null;
  }
  return classify402Message(raw);
}

export function isTransientHttpError(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const status = extractLeadingHttpStatus(trimmed);
  if (!status) {
    return false;
  }
  return TRANSIENT_HTTP_ERROR_CODES.has(status.code);
}

export function classifyFailoverReasonFromHttpStatus(
  status: number | undefined,
  message?: string,
): FailoverReason | null {
  if (typeof status !== "number" || !Number.isFinite(status)) {
    return null;
  }

  // Body before status, above every arm: a body that names the model and says
  // this ACCOUNT's plan does not carry it has stated the verdict, and no status
  // can improve on it. The chatgpt.com backend has hung that body on 400 (which
  // reads as `format` and benches the account) and 403 (`auth`, which spends an
  // OAuth refresh on a credential that is fine); both mislabel one model's plan
  // boundary as the account's fault (#732). The same rule the 429 and 400/422
  // billing arms already follow, one class up.
  if (message && isModelUnavailableOnAccountErrorMessage(message)) {
    return "model_unavailable_on_account";
  }
  if (message && isClientVersionRefusalMessage(message)) {
    return "model_not_found";
  }

  if (status === 402) {
    return message ? classify402Message(message) : "billing";
  }
  if (status === 429) {
    // Some providers (e.g. z.ai/GLM) overload HTTP 429 for "insufficient balance
    // / please recharge" -- a billing problem, not a transient rate limit. Mirror
    // the 400/422 branch and consult the body before defaulting to rate_limit.
    if (message && isBillingErrorMessage(message)) {
      return "billing";
    }
    return "rate_limit";
  }
  if (status === 404) {
    // A 404 on a completion request IS the verdict: this provider does not have
    // this model on this account. It used to require the body to re-state that
    // in words, so openai-codex's bare `Not Found` fell through to `unknown` --
    // which benches the account (canon reason policy) and skips the route
    // quarantine, turning a per-model 404 into a provider-wide outage
    // (#686). `model_not_found` benches nothing and moves the
    // walk on, which is the right answer whatever the body says.
    return "model_not_found";
  }
  if (status === 401 || status === 403) {
    // A 403 that names a specific model (e.g. xAI's region gate) is
    // model-scoped, not a credential failure: classifying it as auth benches
    // the profile and poisons every other model on the same provider.
    if (status === 403 && message && isModelNotFoundErrorMessage(message)) {
      return "model_not_found";
    }
    // A 4xx whose body states an ENTITLEMENT problem is a billing verdict, not
    // a credential one -- the same body-before-status rule the 400/422 and 429
    // branches already follow. x.ai's 403 "You have run out of credits or need
    // a Grok subscription" classified as `auth`, whose reason policy carries
    // `oauthRefreshRescue: true`, so the wrong bucket did not merely word the
    // advice badly: it spent a sign-in refresh on an account whose credential
    // was fine (mai, 2026-08-31, a fresh OAuth profile written one minute
    // before the same refusal repeated).
    if (message && isBillingErrorMessage(message)) {
      return "billing";
    }
    if (message && isVendorSuspensionErrorMessage(message)) {
      return "suspended";
    }
    if (message && isAuthPermanentErrorMessage(message)) {
      return "auth_permanent";
    }
    return "auth";
  }
  if (status === 408) {
    return "timeout";
  }
  if (status === 503) {
    if (message && isOverloadedErrorMessage(message)) {
      return "overloaded";
    }
    return "timeout";
  }
  if (status === 499) {
    if (message && isOverloadedErrorMessage(message)) {
      return "overloaded";
    }
    return "timeout";
  }
  if (status === 502 || status === 504) {
    return "timeout";
  }
  if (status === 529) {
    return "overloaded";
  }
  if (status === 400 || status === 422) {
    // Some providers return quota/balance errors under HTTP 400, so do not
    // let the generic format fallback mask an explicit billing signal.
    if (message && isBillingErrorMessage(message)) {
      return "billing";
    }
    return "format";
  }
  return null;
}

function stripFinalTagsFromText(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(FINAL_TAG_RE, "");
}

function collapseConsecutiveDuplicateBlocks(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return text;
  }
  const blocks = trimmed.split(/\n{2,}/);
  if (blocks.length < 2) {
    return text;
  }

  const normalizeBlock = (value: string) => value.trim().replace(/\s+/g, " ");
  const result: string[] = [];
  let lastNormalized: string | null = null;

  for (const block of blocks) {
    const normalized = normalizeBlock(block);
    if (lastNormalized && normalized === lastNormalized) {
      continue;
    }
    result.push(block.trim());
    lastNormalized = normalized;
  }

  if (result.length === blocks.length) {
    return text;
  }
  return result.join("\n\n");
}

function isLikelyHttpErrorText(raw: string): boolean {
  if (isCloudflareOrHtmlErrorPage(raw)) {
    return true;
  }
  const status = extractLeadingHttpStatus(raw);
  if (!status) {
    return false;
  }
  if (status.code < 400) {
    return false;
  }
  const message = status.rest.toLowerCase();
  return HTTP_ERROR_HINTS.some((hint) => message.includes(hint));
}

function shouldRewriteContextOverflowText(raw: string): boolean {
  if (!isContextOverflowError(raw)) {
    return false;
  }
  return (
    isRawApiErrorPayload(raw) ||
    isLikelyHttpErrorText(raw) ||
    ERROR_PREFIX_RE.test(raw) ||
    CONTEXT_OVERFLOW_ERROR_HEAD_RE.test(raw)
  );
}

export function getApiErrorPayloadFingerprint(raw?: string): string | null {
  if (!raw) {
    return null;
  }
  const payload = parseApiErrorPayload(raw);
  if (!payload) {
    return null;
  }
  return stableStringify(payload);
}

export function isRawApiErrorPayload(raw?: string): boolean {
  return getApiErrorPayloadFingerprint(raw) !== null;
}

export function formatAssistantErrorText(
  msg: AssistantMessage,
  opts?: { cfg?: PlayerOneConfig; sessionKey?: string; provider?: string; model?: string },
): string | undefined {
  // Also format errors if errorMessage is present, even if stopReason isn't "error"
  const raw = (msg.errorMessage ?? "").trim();
  if (msg.stopReason !== "error" && !raw) {
    return undefined;
  }
  if (!raw) {
    return "LLM request failed with an unknown error.";
  }

  const unknownTool =
    raw.match(/unknown tool[:\s]+["']?([a-z0-9_-]+)["']?/i) ??
    raw.match(/tool\s+["']?([a-z0-9_-]+)["']?\s+(?:not found|is not available)/i);
  if (unknownTool?.[1]) {
    const rewritten = formatSandboxToolPolicyBlockedMessage({
      cfg: opts?.cfg,
      sessionKey: opts?.sessionKey,
      toolName: unknownTool[1],
    });
    if (rewritten) {
      return rewritten;
    }
  }

  if (isContextOverflowError(raw)) {
    return CONTEXT_OVERFLOW_NOTICE;
  }

  if (isReasoningConstraintErrorMessage(raw)) {
    return "Reasoning is required for this model endpoint. Use /think minimal (or any non-off level) and try again.";
  }

  // Catch role ordering errors - including JSON-wrapped and "400" prefix variants
  if (/incorrect role information|roles must alternate|400.*role|"message".*role.*information/i.test(raw)) {
    return "Message ordering conflict - please try again. If this persists, start a new chat.";
  }

  if (isMissingToolCallInputError(raw)) {
    return (
      "Session history looks corrupted (tool call input missing). " +
      "Start a new chat to carry on. " +
      "If this keeps happening, delete the corrupted session transcript."
    );
  }

  // Above the invalid-request copy, which would pass on "run 'claude update'", an update nobody here can make.
  if (isClientVersionRefusalMessage(raw)) {
    return formatModelNotOffered(opts?.provider ?? msg.provider, opts?.model ?? msg.model);
  }

  const invalidRequest = raw.match(/"type":"invalid_request_error".*?"message":"([^"]+)"/);
  if (invalidRequest?.[1]) {
    return `LLM request rejected: ${invalidRequest[1]}`;
  }

  // Billing/balance must surface the actionable top-up message, not the generic
  // transient "rate limit" copy that a bare "429" would otherwise trigger below
  // (providers like z.ai/GLM overload 429 for "insufficient balance / recharge").
  if (isBillingErrorMessage(raw)) {
    const stated = extractProviderStatedRefusal(raw);
    return formatBillingErrorMessage(
      opts?.provider,
      opts?.model ?? msg.model,
      stated ? { providerStated: stated } : {},
    );
  }

  if (isRevokedAuthTokenErrorMessage(raw)) {
    return formatRevokedAuthTokenErrorMessage(opts?.provider ?? msg.provider);
  }

  // Above the model-not-found copy, which would tell the reader to pick another
  // model when a sibling account most likely has this one (#732).
  if (isModelUnavailableOnAccountErrorMessage(raw)) {
    return formatModelUnavailableOnAccountMessage(opts?.provider ?? msg.provider, opts?.model ?? msg.model);
  }

  if (isModelNotFoundErrorMessage(raw)) {
    return formatModelNotOffered(opts?.provider ?? msg.provider, opts?.model ?? msg.model);
  }

  const suspension = parseVendorSuspension(raw);
  if (suspension) {
    return formatVendorSuspensionMessage(opts?.provider ?? msg.provider, suspension.appealUrl);
  }

  if (isAuthErrorMessage(raw)) {
    // Provider-STATED permanence (revoked/invalid key, permission_error) is
    // its own terminal evidence and keeps the reconnect claim. The generic
    // remainder -- bare 401s, "token is expired" -- proves only that one
    // dispatch failed, so it gets the transient copy (#499). Genuinely
    // terminal refresh failures never reach this branch: their FailoverError
    // carries its own honest wording (auth-profiles/oauth.ts).
    return isAuthPermanentErrorMessage(raw)
      ? formatAuthenticationErrorMessage(opts?.provider ?? msg.provider)
      : formatTransientAuthErrorMessage(opts?.provider ?? msg.provider);
  }

  const transientCopy = formatRateLimitOrOverloadedErrorCopy(raw);
  if (transientCopy) {
    return transientCopy;
  }

  const transportCopy = formatTransportErrorCopy(raw);
  if (transportCopy) {
    return transportCopy;
  }

  // A bare abort (user Stop, superseded run, candidate timeout, dropped
  // connection) must not render as the opaque SDK string "Request was aborted."
  // Recover the structured reason (defaults to unknown) and show a clean line.
  if (isAbortStopMessage(raw)) {
    return describeAbortReason(readAbortReason(raw));
  }

  if (isTimeoutErrorMessage(raw)) {
    return "LLM request timed out.";
  }

  if (isLikelyHttpErrorText(raw) || isRawApiErrorPayload(raw)) {
    return formatRawAssistantErrorForUi(raw);
  }

  // Never return raw unhandled errors - log for debugging but return safe message
  if (raw.length > 600) {
    log.warn(`Long error truncated: ${raw.slice(0, 200)}`);
  }
  return raw.length > 600 ? `${raw.slice(0, 600)}…` : raw;
}

export function sanitizeUserFacingText(text: string, opts?: { errorContext?: boolean }): string {
  if (!text) {
    return text;
  }
  const errorContext = opts?.errorContext ?? false;
  const stripped = stripFinalTagsFromText(text);
  const trimmed = stripped.trim();
  if (!trimmed) {
    return "";
  }

  // Only apply error-pattern rewrites when the caller knows this text is an error payload.
  // Otherwise we risk swallowing legitimate assistant text that merely *mentions* these errors.
  if (errorContext) {
    if (/incorrect role information|roles must alternate/i.test(trimmed)) {
      return "Message ordering conflict - please try again. If this persists, start a new chat.";
    }

    if (shouldRewriteContextOverflowText(trimmed)) {
      return CONTEXT_OVERFLOW_NOTICE;
    }

    if (isBillingErrorMessage(trimmed)) {
      return BILLING_ERROR_USER_MESSAGE;
    }

    if (isRawApiErrorPayload(trimmed) || isLikelyHttpErrorText(trimmed)) {
      return formatRawAssistantErrorForUi(trimmed);
    }

    if (ERROR_PREFIX_RE.test(trimmed)) {
      const prefixedCopy = formatRateLimitOrOverloadedErrorCopy(trimmed);
      if (prefixedCopy) {
        return prefixedCopy;
      }
      const transportCopy = formatTransportErrorCopy(trimmed);
      if (transportCopy) {
        return transportCopy;
      }
      if (isTimeoutErrorMessage(trimmed)) {
        return "LLM request timed out.";
      }
      return formatRawAssistantErrorForUi(trimmed);
    }
  }

  // Strip leading blank lines (including whitespace-only lines) without clobbering indentation on
  // the first content line (e.g. markdown/code blocks).
  const withoutLeadingEmptyLines = stripped.replace(/^(?:[ \t]*\r?\n)+/, "");
  return collapseConsecutiveDuplicateBlocks(withoutLeadingEmptyLines);
}

export function isRateLimitAssistantError(msg: AssistantMessage | undefined): boolean {
  if (!msg || msg.stopReason !== "error") {
    return false;
  }
  return isRateLimitErrorMessage(msg.errorMessage ?? "");
}

const TOOL_CALL_INPUT_MISSING_RE = /tool_(?:use|call)\.(?:input|arguments).*?(?:field required|required)/i;
const TOOL_CALL_INPUT_PATH_RE = /messages\.\d+\.content\.\d+\.tool_(?:use|call)\.(?:input|arguments)/i;

const IMAGE_DIMENSION_ERROR_RE = /image dimensions exceed max allowed size for many-image requests:\s*(\d+)\s*pixels/i;
const IMAGE_DIMENSION_PATH_RE = /messages\.(\d+)\.content\.(\d+)\.image/i;
const IMAGE_SIZE_ERROR_RE = /image exceeds\s*(\d+(?:\.\d+)?)\s*mb/i;

export function isMissingToolCallInputError(raw: string): boolean {
  if (!raw) {
    return false;
  }
  return TOOL_CALL_INPUT_MISSING_RE.test(raw) || TOOL_CALL_INPUT_PATH_RE.test(raw);
}

export function isBillingAssistantError(msg: AssistantMessage | undefined): boolean {
  if (!msg || msg.stopReason !== "error") {
    return false;
  }
  return isBillingErrorMessage(msg.errorMessage ?? "");
}

// Transient signal patterns for api_error payloads. Only treat an api_error as
// retryable when the message text itself indicates a transient server issue.
// Non-transient api_error payloads (context overflow, validation/schema errors)
// must NOT be classified as timeout.
const API_ERROR_TRANSIENT_SIGNALS_RE =
  /internal server error|overload|temporarily unavailable|service unavailable|unknown error|server error|bad gateway|gateway timeout|upstream error|backend error|try again later|temporarily.+unable/i;

function isJsonApiInternalServerError(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const value = raw.toLowerCase();
  // Providers wrap transient 5xx errors in JSON payloads like:
  // {"type":"error","error":{"type":"api_error","message":"Internal server error"}}
  // Non-standard providers (e.g. MiniMax) may use different message text:
  // {"type":"api_error","message":"unknown error, 520 (1000)"}
  if (!value.includes('"type":"api_error"')) {
    return false;
  }
  // Billing and auth errors can also carry "type":"api_error". Exclude them so
  // the more specific classifiers further down the chain handle them correctly.
  if (isBillingErrorMessage(raw) || isAuthErrorMessage(raw) || isAuthPermanentErrorMessage(raw)) {
    return false;
  }
  // Only match when the message contains a transient signal. api_error payloads
  // with non-transient messages (e.g. context overflow, schema validation) should
  // fall through to more specific classifiers or remain unclassified.
  return API_ERROR_TRANSIENT_SIGNALS_RE.test(raw);
}

export function parseImageDimensionError(raw: string): {
  maxDimensionPx?: number;
  messageIndex?: number;
  contentIndex?: number;
  raw: string;
} | null {
  if (!raw) {
    return null;
  }
  const lower = raw.toLowerCase();
  if (!lower.includes("image dimensions exceed max allowed size")) {
    return null;
  }
  const limitMatch = raw.match(IMAGE_DIMENSION_ERROR_RE);
  const pathMatch = raw.match(IMAGE_DIMENSION_PATH_RE);
  return {
    maxDimensionPx: limitMatch?.[1] ? Number.parseInt(limitMatch[1], 10) : undefined,
    messageIndex: pathMatch?.[1] ? Number.parseInt(pathMatch[1], 10) : undefined,
    contentIndex: pathMatch?.[2] ? Number.parseInt(pathMatch[2], 10) : undefined,
    raw,
  };
}

export function isImageDimensionErrorMessage(raw: string): boolean {
  return Boolean(parseImageDimensionError(raw));
}

export function parseImageSizeError(raw: string): {
  maxMb?: number;
  raw: string;
} | null {
  if (!raw) {
    return null;
  }
  const lower = raw.toLowerCase();
  if (!lower.includes("image exceeds") || !lower.includes("mb")) {
    return null;
  }
  const match = raw.match(IMAGE_SIZE_ERROR_RE);
  return {
    maxMb: match?.[1] ? Number.parseFloat(match[1]) : undefined,
    raw,
  };
}

export function isImageSizeError(errorMessage?: string): boolean {
  if (!errorMessage) {
    return false;
  }
  return Boolean(parseImageSizeError(errorMessage));
}

export function isCloudCodeAssistFormatError(raw: string): boolean {
  return !isImageDimensionErrorMessage(raw) && matchesFormatErrorPattern(raw);
}

export function isAuthAssistantError(msg: AssistantMessage | undefined): boolean {
  if (!msg || msg.stopReason !== "error") {
    return false;
  }
  return isAuthErrorMessage(msg.errorMessage ?? "");
}

export function isModelNotFoundErrorMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();

  // Direct pattern matches from Player One internals and common providers.
  if (
    lower.includes("unknown model") ||
    lower.includes("model not found") ||
    lower.includes("model_not_found") ||
    lower.includes("not_found_error") ||
    lower.includes("no endpoints found for") ||
    (lower.includes("does not exist") && lower.includes("model")) ||
    (lower.includes("invalid model") && !lower.includes("invalid model reference"))
  ) {
    return true;
  }

  // Google Gemini: "models/X is not found for api version"
  if (/models\/[^\s]+ is not found/i.test(raw)) {
    return true;
  }

  // Region/account gating of a SPECIFIC model (xAI: '403 "The model grok-4.5
  // is not available in your region."'): the credential is fine and other
  // models on the provider still work, so this is model-scoped. Requires the
  // word "model" so endpoint/account-level region blocks keep their own class.
  if (lower.includes("model") && /not (?:available|supported) in your (?:region|country)/.test(lower)) {
    return true;
  }

  // JSON error payloads: {"status": "NOT_FOUND"} or {"code": 404} combined with not-found text.
  if (/\b404\b/.test(raw) && /not[-_ ]?found/i.test(raw)) {
    return true;
  }

  return false;
}

function isCliSessionExpiredErrorMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();
  return (
    lower.includes("session not found") ||
    lower.includes("session does not exist") ||
    lower.includes("session expired") ||
    lower.includes("session invalid") ||
    lower.includes("conversation not found") ||
    lower.includes("conversation does not exist") ||
    lower.includes("conversation expired") ||
    lower.includes("conversation invalid") ||
    lower.includes("no such session") ||
    lower.includes("invalid session") ||
    lower.includes("session id not found") ||
    lower.includes("conversation id not found")
  );
}

/**
 * The HTTP not-found reason phrase and nothing else, with or without the status
 * numeral in front of it: `Not Found`, `404 Not Found`, `HTTP 404: Not Found`.
 *
 * Deliberately anchored at both ends. A body that says "session not found" or
 * "no endpoints found for X" is a different verdict and keeps its own class;
 * this matches only the case where the provider told us nothing but the phrase.
 */
const BARE_NOT_FOUND_RE = /^(?:http\s*(?:\/\s*[\d.]+)?\s*)?(?:\d{3}\s*[:\-–]?\s*)?not[ _-]?found[.!]?$/i;

/**
 * A dispatch refusal whose whole body is the HTTP not-found phrase.
 *
 * openai-codex answers exactly this for a model the connected account does not
 * have (#686: `error=Not Found rawError=Not Found`). It is a
 * MODEL verdict, so it must not fall through to `unknown`, whose reason policy
 * benches the account -- the same fault the xAI region-403 fix corrected on
 * 2026-07-10, one status code over.
 */
export function isBareNotFoundErrorMessage(raw: string): boolean {
  return Boolean(raw) && BARE_NOT_FOUND_RE.test(raw.trim());
}

const NO_USABLE_ACCOUNT_RE = /\bno available auth profile for\b/i;

/** The runner's own "no usable account for this provider" sentence. */
export function isNoUsableAccountMessage(raw: string): boolean {
  return NO_USABLE_ACCOUNT_RE.test(raw);
}

export function classifyFailoverReason(raw: string): FailoverReason | null {
  if (isCallStackFault(raw)) {
    return "own_fault";
  }
  if (isImageDimensionErrorMessage(raw)) {
    return null;
  }
  if (isImageSizeError(raw)) {
    return null;
  }
  if (isCliSessionExpiredErrorMessage(raw)) {
    return "session_expired";
  }
  if (isModelNotFoundErrorMessage(raw) || isClientVersionRefusalMessage(raw)) {
    return "model_not_found";
  }
  // The provider said only "Not Found". Below the session/conversation rung, so
  // "session not found" keeps its own class, and above every rung that could
  // read the bare phrase as something else.
  if (isBareNotFoundErrorMessage(raw)) {
    return "model_not_found";
  }
  // Below the model-property rungs on purpose: a body that says the model does
  // not exist keeps `model_not_found`, whose walk leaves the provider at once.
  // This rung is for the narrower verdict -- the model exists and THIS account's
  // plan does not carry it -- which the tenant's other accounts may not share,
  // so it must not be read as a provider-wide or a credential fault (#732).
  if (isModelUnavailableOnAccountErrorMessage(raw)) {
    return "model_unavailable_on_account";
  }
  const reasonFrom402Text = classifyFailoverReasonFrom402Text(raw);
  if (reasonFrom402Text) {
    return reasonFrom402Text;
  }
  // pi 0.8x retry-delay cap ("Server requested Ns retry delay (max: Ms)."):
  // the shared provider-retry path fires for ANY retryable status carrying a
  // Retry-After and may append the underlying error. Classify by the appended
  // body when present (a 503 suffix is a timeout, a 429 body a rate limit);
  // only the bare cap message defaults to rate_limit.
  const retryCapMatch = raw.match(RETRY_DELAY_CAP_PREFIX_RE);
  if (retryCapMatch) {
    const rest = raw.slice(retryCapMatch[0].length).trim();
    if (rest) {
      const inner = classifyFailoverReason(rest);
      if (inner) {
        return inner;
      }
    }
    return "rate_limit";
  }
  if (isPeriodicUsageLimitErrorMessage(raw)) {
    return isBillingErrorMessage(raw) ? "billing" : "rate_limit";
  }
  // Billing/balance is a specific, non-transient failure and must win over the
  // broad rate-limit match (which fires on a bare "429"): a provider that
  // overloads HTTP 429 for "insufficient balance / please recharge" needs a
  // top-up, not a retry. (Periodic usage limits are disambiguated just above.)
  if (isBillingErrorMessage(raw)) {
    return "billing";
  }
  if (isRateLimitErrorMessage(raw)) {
    return "rate_limit";
  }
  if (isOverloadedErrorMessage(raw)) {
    return "overloaded";
  }
  if (isTransientHttpError(raw)) {
    // 529 is always overloaded, even without explicit overload keywords in the body.
    const status = extractLeadingHttpStatus(raw.trim());
    if (status?.code === 529) {
      return "overloaded";
    }
    // Treat remaining transient 5xx provider failures as retryable transport issues.
    return "timeout";
  }
  // Our own selection-stage sentence ("No available auth profile for <provider>
  // (all in cooldown or unavailable)") is a provider-level verdict over the
  // accounts, not a credential rejection: classify it as such before the auth
  // matchers can read "auth profile" as a sign-out. Usage-limit variants of the
  // sentence were already caught above as rate_limit.
  if (isNoUsableAccountMessage(raw)) {
    return "no_usable_account";
  }
  // Auth classifiers run before the broad isJsonApiInternalServerError check so
  // that provider errors like {"type":"api_error","message":"invalid api key"}
  // are classified as "auth" rather than "timeout". (Billing is handled earlier,
  // above the rate-limit match.)
  if (isVendorSuspensionErrorMessage(raw)) {
    return "suspended";
  }
  if (isAuthPermanentErrorMessage(raw)) {
    return "auth_permanent";
  }
  if (isAuthErrorMessage(raw)) {
    return "auth";
  }
  if (isJsonApiInternalServerError(raw)) {
    return "timeout";
  }
  if (isCloudCodeAssistFormatError(raw)) {
    return "format";
  }
  if (isTimeoutErrorMessage(raw)) {
    return "timeout";
  }
  return null;
}

export function isFailoverErrorMessage(raw: string): boolean {
  return classifyFailoverReason(raw) !== null;
}

export function isFailoverAssistantError(msg: AssistantMessage | undefined): boolean {
  if (!msg || msg.stopReason !== "error") {
    return false;
  }
  return isFailoverErrorMessage(msg.errorMessage ?? "");
}
