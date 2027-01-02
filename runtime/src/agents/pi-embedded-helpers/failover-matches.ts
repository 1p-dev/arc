import { isRouterUpstreamOverload } from "../providers/router-upstream-overload.js";
import { parseVendorSuspension } from "../providers/virtual-account-adapter.js";
/**
 * The vendor suspended this account (Google's 403 `TOS_VIOLATION`):
 * not a credential fault, so it must win over the auth matchers -- the body also
 * says PERMISSION_DENIED, which reads as a dead key. Machine code only.
 */
export function isVendorSuspensionErrorMessage(raw: string): boolean {
  return parseVendorSuspension(raw) !== undefined;
}

type ErrorPattern = RegExp | string;

const PERIODIC_USAGE_LIMIT_RE =
  /\b(?:daily|weekly|monthly)(?:\/(?:daily|weekly|monthly))* (?:usage )?limit(?:s)?(?: (?:exhausted|reached|exceeded))?\b/i;

// Hallmarks of a *genuine* rate/usage limit (the caller actually hit a ceiling):
// the message says the limit was "exceeded"/"reached", or carries throughput /
// quota specifics (per-minute, TPM/RPM, a numeric quota, a retry-after). The
// transient provider throttle below has none of these -- it is a bare "rate
// limited" with no detail. Used to tell the two apart.
const GENUINE_RATE_LIMIT_SPECIFICS_RE =
  /exceed(?:ed|s)?|reached|per[- ](?:minute|second|day|hour)|(?:requests?|tokens?)\s+per|\btpm\b|\brpm\b|\bitpm\b|\botpm\b|limit:\s*\d|retry[-_ ]?after|\bquota\b|\b\d+\s*\/\s*(?:min|sec|day|hour)/i;

/**
 * Too many requests AT ONCE on one key: "concurrency limit reached", "reached max concurrency", "too many
 * concurrent requests". It clears as soon as another request ends, so it says nothing about the account's usage, although
 * it carries the "reached" of a genuine limit.
 */
const CONCURRENCY_LIMIT_PATTERNS: readonly RegExp[] = [
  /\bconcurrency limit (?:has been )?(?:reached|exceeded)\b/i,
  /\bmax(?:imum)? concurrency (?:has been )?(?:reached|exceeded)\b/i,
  /\b(?:reached|exceed(?:ed|s)?)\b[^."\n]{0,40}\bmax(?:imum)? concurrency\b/i,
  /\btoo many (?:concurrent|simultaneous) (?:requests|connections)\b/i,
  /\b(?:concurrent|simultaneous) (?:requests?|connections?)\b[^."\n]{0,40}\b(?:reached|exceeded)\b/i,
  /\b(?:reached|exceed(?:ed|s)?) (?:your |the )?(?:max(?:imum)? )?(?:number of )?(?:concurrent|simultaneous) (?:requests?|connections?)\b/i,
];

/** An allowance over time or in tokens. A message that names one is a genuine limit, whatever it says of concurrency. */
const ALLOWANCE_RE =
  /\bquota\b|\btokens?\b|\b[tr]p[mdh]\b|\b(?:minute|hour|day|week|month)s?\b|\b(?:hourly|daily|weekly|monthly)\b|\b(?:usage|spend(?:ing)?) limits?\b/i;

/**
 * The plan noun as the surfaces spell it: "your plan", "your current plan",
 * "your ChatGPT plan", "your ChatGPT Plus plan", "this account", "the Pro tier".
 * One optional adjective is allowed between the determiner and the noun, which
 * covers every plan name seen without swallowing a whole clause.
 */
const PLAN_NOUN = String.raw`(?:your|this|the)(?: current)?(?: chatgpt)?(?: [a-z]{2,12})? (?:plan|subscription|account|tier)`;

/**
 * Anthropic serves a new model over a Claude sign-in only to a recent enough client, and says so with a 400: "Claude
 * Code 2.1.75 does not support this model; version 2.1.251 or newer is required." The sign-in and its other models are
 * fine, so it must never read as a malformed request, which rests the account. Every account gets the same answer from
 * the same client, so it is a missing model, not one account's plan: asking the next account could move a plan's turn
 * onto a key that bills.
 */
const CLIENT_VERSION_REFUSAL_RE = /\bdoes not support this model; version \d[\d.]* or newer is required\b/i;

/**
 * THIS ACCOUNT's plan does not carry this model (#732).
 *
 * The verbatim openai-codex refusal first, as a plain substring, because it is
 * the message the provider sends and it must match byte for byte
 * whatever else changes. Then the two shapes the plan-gated wording takes:
 * the model is refused AT a plan, or the plan does not INCLUDE the model. Both
 * insist on the word "model" so that an account-level entitlement refusal
 * ("your plan does not include Projects") keeps its own class, and both stay
 * inside one sentence so a long body cannot pair a stray "model" with a stray
 * "plan" from a paragraph away.
 */
const MODEL_UNAVAILABLE_ON_ACCOUNT_PATTERNS = [
  "model is not supported when using codex with a chatgpt account",
  new RegExp(
    String.raw`\bmodel\b[^.]{0,80}?\bnot (?:supported|available|included|enabled)\b[^.]{0,30}?\b(?:on|with|for|under|in) ${PLAN_NOUN}\b`,
    "i",
  ),
  new RegExp(
    String.raw`\b${PLAN_NOUN}\b[^.]{0,40}?\bdoes not (?:include|support|cover|have access to)\b[^.]{0,80}?\bmodel\b`,
    "i",
  ),
] as const;

/**
 * What a 403 `permission_error` says when it is about one model. Anthropic gives a key or an organisation it refuses
 * altogether the same type, so one that names no model stays a refusal of the account.
 */
const PERMISSION_ERROR_RE = /\bpermission_error\b/i;
const NAMES_A_MODEL_RE =
  /\b(?:this|that|the requested) model\b|\bmodel\b[\s:"'`\\]{1,6}[a-z][\w./:-]*\d|\bclaude-[a-z][\w.-]*\d/i;

const REVOKED_AUTH_TOKEN_PATTERNS = [
  "token_revoked",
  "token_invalidated",
  /\b(?:invalidated|revoked)\s+(?:oauth|authentication|refresh)\s+token\b/i,
  /\b(?:oauth|authentication|refresh)\s+token(?:\s+(?:has|was|is))?\s+(?:been\s+)?(?:invalidated|revoked)\b/i,
] as const;

// What Node reports when the connection is cut during a request. Whole text only: inside a longer text the word means other things.
export const BARE_TERMINATED_RE = /^\s*terminated\s*$/i;

const ERROR_PATTERNS = {
  rateLimit: [
    /rate[_ ]limit|too many requests|429/,
    // pi 0.8x RetryDelayExceededError: a retryable 429/5xx carried a Retry-After
    // above the cap. 0.61.1 appended the provider body (which matched on its
    // own); 0.82.0's message is just "Server requested Ns retry delay (max: Ms)".
    /server requested \d+(?:\.\d+)?s? retry delay/i,
    "model_cooldown",
    "auth_unavailable",
    "individual quota reached",
    "exceeded your current quota",
    "resource has been exhausted",
    "quota exceeded",
    "resource_exhausted",
    "usage limit",
    /\btpm\b/i,
    "tokens per minute",
    "tokens per day",
  ],
  overloaded: [
    /overloaded_error|"type"\s*:\s*"overloaded_error"/i,
    "overloaded",
    // Match "service unavailable" only when combined with an explicit overload
    // indicator — a generic 503 from a proxy/CDN should not be classified as
    // provider-overload (#32828).
    /service[_ ]unavailable.*(?:overload|capacity|high[_ ]demand)|(?:overload|capacity|high[_ ]demand).*service[_ ]unavailable/i,
    "high demand",
    // Anthropic applies a temporary, server-side request throttle during high
    // load that is explicitly NOT the caller's usage/rate limit ("Server is
    // temporarily limiting requests (not your usage limit)"). Treat the explicit
    // phrasings as overload so they never get mislabelled as the user's own
    // limit — and so the canonical transient-throttle copy we emit (which uses
    // this wording) classifies as overloaded everywhere downstream.
    "not your usage limit",
    "temporarily limiting requests",
  ],
  timeout: [
    "timeout",
    "timed out",
    "service unavailable",
    "deadline exceeded",
    "context deadline exceeded",
    "connection error",
    BARE_TERMINATED_RE,
    "network error",
    "network request failed",
    "network connection was interrupted",
    "fetch failed",
    "socket hang up",
    "socket connection was closed",
    "other side closed",
    "connection reset",
    /\bconnection aborted\b/i,
    /\bconnection lost\b/i,
    "reset before headers",
    /\beconn(?:refused|reset|aborted)\b/i,
    /\benetunreach\b/i,
    /\behostunreach\b/i,
    /\behostdown\b/i,
    /\benetreset\b/i,
    /\betimedout\b/i,
    /\besockettimedout\b/i,
    /\bepipe\b/i,
    /\benotfound\b/i,
    /\beai_again\b/i,
    /without sending (?:any )?chunks?/i,
    // The embedded runner's two stream deadlines (provider-first-content-timeout.ts):
    // no content within the first-content deadline, or a started stream silent
    // for the stall deadline (#778). Both hand the turn to model fallback.
    /provider response stalled (?:before first content|mid-stream)/i,
    // pi 0.8x guards that turn a mid-stream provider disconnect into an error
    // (0.61.1 completed silently with a truncated message, or via the SDK):
    // "... stream ended before a terminal response event", "... stream ended
    // without a terminal event", "Anthropic stream ended before message_stop",
    // "Stream ended without finish_reason". Retryable transport failures.
    /stream ended (?:before|without) (?:a terminal|message_stop|finish_reason)/i,
    /\bstop reason:\s*(?:abort|error|malformed_response|network_error)\b/i,
    /\breason:\s*(?:abort|error|malformed_response|network_error)\b/i,
    /\bunhandled stop reason:\s*(?:abort|error|malformed_response|network_error)\b/i,
  ],
  billing: [
    /["']?(?:status|code)["']?\s*[:=]\s*402\b|\bhttp\s*402\b|\berror(?:\s+code)?\s*[:=]?\s*402\b|\b(?:got|returned|received)\s+(?:a\s+)?402\b|^\s*402\s+payment/i,
    "payment required",
    "insufficient credits",
    /insufficient[_ ]quota/i,
    "credit balance",
    "plans & billing",
    "insufficient balance",
    "insufficient usd or diem balance",
    /requires?\s+more\s+credits/i,
    // z.ai / GLM overload HTTP 429 for "out of credit": "Insufficient balance or
    // no resource package. Please recharge." -- "insufficient balance" above
    // already matches, these cover a variant that drops it. NOT a transient rate
    // limit. (Deliberately NOT a bare "quota": Gemini's RESOURCE_EXHAUSTED quota
    // is a genuine rate limit.)
    "no resource package",
    "please recharge",
    // ENTITLEMENT refusals: the provider is not rejecting the credential, it is
    // saying the account is not entitled to serve the request. x.ai answers 403
    // with "You have run out of credits or need a Grok subscription. Add credits
    // at ... or upgrade at ..." (mai, 2026-08-31 18:39): matched by none of the
    // above, so it fell through to the auth patterns' bare /\b403\b/ and cost
    // the operator a re-sign-in cycle that could not have fixed it. Deliberately
    // NOT a bare "credits" or "subscription": both appear in usage prose that is
    // not a refusal.
    /\b(?:out of|no remaining|exhausted your)\s+credits\b/i,
    /\bno available\s+(?:[\w-]+\s+){0,3}credits?\b/i,
    /\b(?:add|buy|purchase|top up)\s+(?:more\s+)?credits\b/i,
    /\bneeds?\s+(?:a|an|the)?\s*[\w.-]{0,20}\s*subscription\b/i,
    /\bsubscription\s+required\b/i,
    // Anthropic extra usage (usage credits) exhausted: HTTP 429 `rate_limit_error`
    // carrying code `enforced_spend_limit_reached`. The 429 branch of the status
    // classifier consults billing before rate_limit, so matching it here is what
    // turns "retry this account forever" into rotation plus a bench. A subscription
    // window at 100% with credits still paying never produces this message -- it
    // produces no error at all, which is the other half of this change.
    /enforced[_ ]spend[_ ]limit[_ ]reached/i,
    /\bspend limit (?:reached|exceeded)\b/i,
  ],
  authPermanent: [
    ...REVOKED_AUTH_TOKEN_PATTERNS,
    /api[_ ]?key[_ ]?(?:revoked|invalid|deactivated|deleted)/i,
    "invalid_api_key",
    "key has been disabled",
    "key has been revoked",
    "account has been deactivated",
    /could not (?:authenticate|validate).*(?:api[_ ]?key|credentials)/i,
    "permission_error",
    "not allowed for this organization",
  ],
  auth: [
    /invalid[_ ]?api[_ ]?key/,
    "incorrect api key",
    "invalid token",
    "authentication",
    "re-authenticate",
    "oauth token refresh failed",
    "unauthorized",
    "forbidden",
    "access denied",
    "insufficient permissions",
    "insufficient permission",
    /missing scopes?:/i,
    "expired",
    "token has expired",
    /\b401\b/,
    /\b403\b/,
    "no credentials found",
    "no api key found",
  ],
  format: [
    "string should match pattern",
    "tool_use.id",
    "tool_use_id",
    "messages.1.content.1.tool_use.id",
    "invalid request format",
    /tool call id was.*must be/i,
  ],
} as const;

const BILLING_ERROR_HEAD_RE =
  /^(?:error[:\s-]+)?billing(?:\s+error)?(?:[:\s-]+|$)|^(?:error[:\s-]+)?(?:credit balance|insufficient credits?|payment required|http\s*402\b)/i;
const BILLING_ERROR_HARD_402_RE =
  /["']?(?:status|code)["']?\s*[:=]\s*402\b|\bhttp\s*402\b|\berror(?:\s+code)?\s*[:=]?\s*402\b|^\s*402\s+payment/i;
const BILLING_ERROR_MAX_LENGTH = 512;

function matchesErrorPatterns(raw: string, patterns: readonly ErrorPattern[]): boolean {
  if (!raw) {
    return false;
  }
  const value = raw.toLowerCase();
  return patterns.some((pattern) => (pattern instanceof RegExp ? pattern.test(value) : value.includes(pattern)));
}

export function matchesFormatErrorPattern(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.format);
}

export function isRateLimitErrorMessage(raw: string): boolean {
  // "auth_unavailable" is a limit unless the router says the provider was overloaded.
  return matchesErrorPatterns(raw, ERROR_PATTERNS.rateLimit) && !isRouterUpstreamOverload(raw);
}

export function isTimeoutErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.timeout);
}

const TRANSIENT_NETWORK_OR_STREAM_DROP_PATTERNS: readonly ErrorPattern[] = [
  "connection error",
  BARE_TERMINATED_RE,
  "network connection error",
  "network connection was interrupted",
  "network error",
  "network request failed",
  "fetch failed",
  "socket hang up",
  "socket connection was closed",
  "other side closed",
  "connection reset",
  /\bconnection aborted\b/i,
  /\bconnection lost\b/i,
  "reset before headers",
  /\beconn(?:reset|aborted)\b/i,
  /\benetreset\b/i,
  /\bepipe\b/i,
  /\betimedout\b/i,
  /\besockettimedout\b/i,
  /\beai_again\b/i,
  /stream ended (?:before|without) (?:a terminal|message_stop|finish_reason)/i,
  /without sending (?:any )?chunks?/i,
];

const STALL_GUARD_MESSAGE_RE = /provider response stalled (?:before first content|mid-stream)/i;

/**
 * Transient transport / connection-drop / premature-stream-end failures that
 * merit a bounded in-place retry on a healthy account before rotating accounts
 * or changing models. Excludes Arc's long stall guards (180s first-content and
 * 5-minute mid-stream silence) and `ECONNREFUSED` (handled by loopback retry or
 * router unreachable holds).
 */
export function isTransientNetworkOrStreamDropMessage(raw: string): boolean {
  if (!raw || STALL_GUARD_MESSAGE_RE.test(raw)) {
    return false;
  }
  return matchesErrorPatterns(raw, TRANSIENT_NETWORK_OR_STREAM_DROP_PATTERNS);
}

export function isPeriodicUsageLimitErrorMessage(raw: string): boolean {
  return PERIODIC_USAGE_LIMIT_RE.test(raw);
}

export function isBillingErrorMessage(raw: string): boolean {
  const value = raw.toLowerCase();
  if (!value) {
    return false;
  }

  if (raw.length > BILLING_ERROR_MAX_LENGTH) {
    return BILLING_ERROR_HARD_402_RE.test(value);
  }
  if (matchesErrorPatterns(value, ERROR_PATTERNS.billing)) {
    return true;
  }
  if (!BILLING_ERROR_HEAD_RE.test(raw)) {
    return false;
  }
  return value.includes("upgrade") || value.includes("credits") || value.includes("payment") || value.includes("plan");
}

export function isAuthPermanentErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.authPermanent);
}

/**
 * A refusal of ONE model by ONE account: the model exists, the credential is
 * fine, and this account's plan does not carry it (#732). Rotation-worthy,
 * benches nothing -- see canon/reason-policy.ts.
 */
export function isModelUnavailableOnAccountErrorMessage(raw: string): boolean {
  return (
    matchesErrorPatterns(raw, MODEL_UNAVAILABLE_ON_ACCOUNT_PATTERNS) ||
    (PERMISSION_ERROR_RE.test(raw) &&
      NAMES_A_MODEL_RE.test(raw) &&
      !isBillingErrorMessage(raw) &&
      !isVendorSuspensionErrorMessage(raw) &&
      !isRevokedAuthTokenErrorMessage(raw))
  );
}

/** The provider will not serve this model to the client version Arc claims. Nothing the reader can update. */
export function isClientVersionRefusalMessage(raw: string): boolean {
  return CLIENT_VERSION_REFUSAL_RE.test(raw);
}

export function isRevokedAuthTokenErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, REVOKED_AUTH_TOKEN_PATTERNS);
}

export function isAuthErrorMessage(raw: string): boolean {
  return isAuthPermanentErrorMessage(raw) || matchesErrorPatterns(raw, ERROR_PATTERNS.auth);
}

export function isOverloadedErrorMessage(raw: string): boolean {
  return matchesErrorPatterns(raw, ERROR_PATTERNS.overloaded) || isRouterUpstreamOverload(raw);
}

/**
 * An overload that names no limit of the caller's, whatever status it came with ("429 The engine is currently
 * overloaded"). A stated retry-after says only when to come back, so it doesn't make a limit of it.
 */
export function isOverloadWithoutLimitMessage(raw: string): boolean {
  const withoutDelay = raw.replace(/retry[-_ ]?after/gi, "");
  return (
    isOverloadedErrorMessage(raw) &&
    !GENUINE_RATE_LIMIT_SPECIFICS_RE.test(withoutDelay) &&
    !/\busage limits?\b/i.test(raw) &&
    !isPeriodicUsageLimitErrorMessage(raw)
  );
}

/** The key has as many requests open as it may, and nothing else is wrong: the same request serves once one ends. */
export function isConcurrencyLimitMessage(raw: string): boolean {
  return CONCURRENCY_LIMIT_PATTERNS.some((pattern) => pattern.test(raw)) && !ALLOWANCE_RE.test(raw);
}

/**
 * A *transient provider throttle* masquerading as a rate limit: the provider is
 * briefly limiting requests on its side (high demand), not the caller hitting
 * their own usage/quota limit.
 *
 * Anthropic is the motivating case. During load it returns a bare, detail-less
 * `rate_limit_error` whose message is just "Rate limited" (no per-minute / TPM /
 * quota / retry-after, details:null) — especially on the OAuth/subscription
 * path. Reporting that as "API rate limit reached" wrongly tells the user they
 * exhausted a limit they never hit. A genuine limit always carries one of the
 * `GENUINE_RATE_LIMIT_SPECIFICS_RE` hallmarks (exceeded/reached, a throughput
 * figure, a retry-after), so a rate-limit signal WITHOUT any of them is the
 * transient throttle.
 *
 * Also matches Anthropic's explicit "(not your usage limit)" / "temporarily
 * limiting requests" phrasings outright, and a limit on simultaneous requests
 * (`isConcurrencyLimitMessage`), which does say "reached".
 */
export function isTransientProviderLimitMessage(raw: string): boolean {
  if (!raw) {
    return false;
  }
  const lower = raw.toLowerCase();
  if (lower.includes("not your usage limit") || lower.includes("temporarily limiting requests")) {
    return true;
  }
  if (isConcurrencyLimitMessage(raw)) {
    return true;
  }
  const looksRateLimited = lower.includes("rate_limit_error") || /\brate[ _]?limit(?:ed)?\b/.test(lower);
  return looksRateLimited && !GENUINE_RATE_LIMIT_SPECIFICS_RE.test(lower);
}
