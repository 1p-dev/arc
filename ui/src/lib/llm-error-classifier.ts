/**
 * Classify free-text LLM error content into a structured category so the UI
 * can render typed affordances (model fallback chips, settings links, retry
 * buttons) instead of just dumping the raw error.
 *
 * Why this exists: LLM error responses come back as free-form strings ("⚠️
 * API rate limit reached", "You're out of extra usage. Add more at...", etc).
 * The chat just renders them inline with no path forward. With a classifier,
 * the surface can attach action chips ("Switch to <model>") that turn a
 * dead-end error into a one-click recovery.
 *
 * Pure: no React, no fetch, no side effects. Easy to unit-test and reuse.
 */

// Relative paths: a runtime test loads this module, where the page's "@/" means nothing.
import { parseNoAnswer } from "./no-answer/parse";
import type { NoAnswer } from "./no-answer/types";
import { safeAppPath } from "./safe-app-path";

export type LLMErrorCategory =
  | { type: "rate_limit"; provider?: string; retryAfterMs?: number; raw: string }
  | { type: "overloaded"; provider?: string; raw: string }
  | { type: "quota_exhausted"; provider?: string; settingsUrl?: string; raw: string }
  | { type: "auth"; provider?: string; raw: string }
  | { type: "aborted"; reason?: string; raw: string }
  | { type: "timeout"; raw: string }
  | { type: "model_error"; raw: string }
  | { type: "context_overflow"; raw: string }
  | { type: "transcript_corrupt"; raw: string }
  | { type: "run_incomplete"; raw: string };

export type ModelFailureAttempt = {
  provider: string;
  model: string;
  error: string;
  reason?: string;
  status?: number;
  code?: string;
  until?: number;
  drainCause?: string;
  messageHeld?: boolean;
  nothingRan?: boolean;
};

export type ModelFailureSummary = {
  count: number;
  attempts: ModelFailureAttempt[];
};

export type TerminalModelFailurePresentation = {
  reason: string;
  provider?: string;
  title: string;
  message: string;
  resetAt?: number;
  action: {
    label: string;
    // "/" is the chat itself: a malformed-conversation failure is fixed by
    // starting a new thread, not on an admin page (#529). Mirrors
    // runtime/src/agents/model-fallback-failure.ts.
    path: "/admin/accounts" | "/admin/models" | "/";
  };
  /** Further ways on beside `action`: an https page outside Arc or an Arc path.
   *  Only the Player One AI used-up card sends them ("Buy a plan"); mirrors
   *  runtime/src/agents/model-fallback-failure.ts. */
  links?: Array<{ label: string; href: string }>;
  /** Where a sandboxed agent's failure shows accounts by an id in place of their
   *  names: in `message`, or only in the attempts' errors. Mirrors
   *  runtime/src/agents/model-fallback-failure.ts. */
  accountIdsShown?: "message" | "details";
  attempts: ModelFailureAttempt[];
  /** Which accounts couldn't answer, why, and the next step. Absent from an older runtime and on older rows. */
  noAnswer?: NoAnswer;
  availableProviders: Array<{ provider: string; label: string }>;
  /** Canon-composed explanation of the whole turn, rendered verbatim in the
   *  collapsed "Why am I seeing this?" panel. Absent on rows written before
   *  the field, in which case no affordance appears. */
  why?: string;
  /** The ordered candidate walk. Terminal, so no row is ever `served`. */
  trace?: Array<Record<string, unknown>>;
  /** The WHY as ranked clauses, causes before incidental skips. Same shape and
   *  same ordering guarantee as the fallback rows. */
  errors?: Array<Record<string, unknown>>;
  /** "What you can do", derived in canon. Null/absent when there is nothing
   *  useful to suggest. */
  remedy?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A link the card may draw: an https page, or a path inside Arc (as safeAppPath reads it). Anything else is dropped. */
export function isSafeFailureLinkHref(href: string): boolean {
  if (href.startsWith("/")) {
    return safeAppPath(href) !== null;
  }
  try {
    return new URL(href).protocol === "https:";
  } catch {
    return false;
  }
}

function parseFailureLinks(value: unknown[]): Array<{ label: string; href: string }> {
  return value.flatMap((link) =>
    isRecord(link) &&
    typeof link.label === "string" &&
    typeof link.href === "string" &&
    isSafeFailureLinkHref(link.href)
      ? [{ label: link.label, href: link.href.startsWith("/") ? (safeAppPath(link.href) as string) : link.href }]
      : [],
  );
}

const FAILURE_ACTION_PATHS: ReadonlySet<unknown> = new Set<TerminalModelFailurePresentation["action"]["path"]>([
  "/admin/accounts",
  "/admin/models",
  "/",
]);

function isFailureActionPath(path: unknown): path is TerminalModelFailurePresentation["action"]["path"] {
  return FAILURE_ACTION_PATHS.has(path);
}

/**
 * Whether another account, provider or model could help. The runtime points a failure at the chat ("/") when none can:
 * a conversation the provider can't read, an instance that is restarting or misconfigured. Held to the runtime by
 * runtime/src/agents/model-fallback-failure.ui-parity.test.ts.
 */
export function isFixedAtTheProviders(failure: TerminalModelFailurePresentation): boolean {
  return failure.action.path !== "/";
}

export function parseTerminalModelFailure(value: unknown): TerminalModelFailurePresentation | null {
  if (!isRecord(value) || !isRecord(value.action) || !Array.isArray(value.attempts)) {
    return null;
  }
  const path = value.action.path;
  if (!isFailureActionPath(path)) {
    return null;
  }
  if (
    typeof value.reason !== "string" ||
    typeof value.title !== "string" ||
    typeof value.message !== "string" ||
    typeof value.action.label !== "string"
  ) {
    return null;
  }
  const attempts: ModelFailureAttempt[] = [];
  for (const attempt of value.attempts) {
    if (
      !isRecord(attempt) ||
      typeof attempt.provider !== "string" ||
      typeof attempt.model !== "string" ||
      typeof attempt.error !== "string"
    ) {
      return null;
    }
    attempts.push({
      provider: attempt.provider,
      model: attempt.model,
      error: attempt.error,
      ...(typeof attempt.reason === "string" && { reason: attempt.reason }),
      ...(typeof attempt.status === "number" && { status: attempt.status }),
      ...(typeof attempt.code === "string" && { code: attempt.code }),
      ...(typeof attempt.until === "number" && Number.isFinite(attempt.until) && { until: attempt.until }),
      ...(typeof attempt.drainCause === "string" && { drainCause: attempt.drainCause }),
      ...(typeof attempt.messageHeld === "boolean" && { messageHeld: attempt.messageHeld }),
      ...(typeof attempt.nothingRan === "boolean" && { nothingRan: attempt.nothingRan }),
    });
  }
  const availableProviders = Array.isArray(value.availableProviders)
    ? value.availableProviders.flatMap((provider) =>
        isRecord(provider) &&
        typeof provider.provider === "string" &&
        typeof provider.label === "string"
          ? [{ provider: provider.provider, label: provider.label }]
          : [],
      )
    : [];
  const noAnswer = parseNoAnswer(value.noAnswer);
  return {
    reason: value.reason,
    ...(typeof value.provider === "string" && { provider: value.provider }),
    ...(typeof value.resetAt === "number" && Number.isFinite(value.resetAt) && { resetAt: value.resetAt }),
    // Additive and optional: the parser has always dropped unknown keys, so an
    // older row simply arrives without these and the panel does not render.
    ...(typeof value.why === "string" && { why: value.why }),
    ...(Array.isArray(value.trace) && {
      trace: value.trace.filter(isRecord) as Array<Record<string, unknown>>,
    }),
    ...(Array.isArray(value.errors) && {
      errors: value.errors.filter(isRecord) as Array<Record<string, unknown>>,
    }),
    ...(typeof value.remedy === "string" && { remedy: value.remedy }),
    ...(Array.isArray(value.links) && { links: parseFailureLinks(value.links) }),
    ...(noAnswer && { noAnswer }),
    ...((value.accountIdsShown === "message" || value.accountIdsShown === "details") && {
      accountIdsShown: value.accountIdsShown,
    }),
    title: value.title,
    message: value.message,
    action: {
      label: value.action.label,
      path,
    },
    attempts,
    availableProviders,
  };
}

const URL_RE = /https?:\/\/[^\s)>"']+/i;
const ALL_MODELS_FAILED_RE = /^All models failed \((\d+)\):\s*([\s\S]+)$/i;
const MODEL_FAILURE_SEPARATOR_RE = /\s+\|\s+(?=[a-z0-9][a-z0-9._-]*\/.+?:\s)/i;
const MODEL_FAILURE_ATTEMPT_RE = /^([^/\s|]+)\/(.+?):\s+([\s\S]+)$/;

/** Parse the runtime's terminal model-fallback summary without flattening its
 *  attempts into one misleading provider classification. Returns null unless
 *  the full message matches the known format and declared attempt count. */
export function parseModelFailureSummary(
  text: string | undefined | null,
): ModelFailureSummary | null {
  if (!text) return null;
  const match = text.trim().match(ALL_MODELS_FAILED_RE);
  if (!match) return null;

  const count = Number(match[1]);
  if (!Number.isSafeInteger(count) || count < 1) return null;

  const attempts: ModelFailureAttempt[] = [];
  for (const part of match[2].split(MODEL_FAILURE_SEPARATOR_RE)) {
    const attempt = part.trim().match(MODEL_FAILURE_ATTEMPT_RE);
    if (!attempt) return null;
    attempts.push({
      provider: attempt[1],
      model: attempt[2],
      error: attempt[3].trim(),
    });
  }

  if (attempts.length !== count) return null;
  return { count, attempts };
}

/**
 * Returns a typed category for the message, or `null` if nothing matched.
 * Assumes input is the user-visible error text (already stripped of any
 * "Error: " prefix is fine but not required — patterns are robust to it).
 */
export function classifyLLMError(text: string | undefined | null): LLMErrorCategory | null {
  if (!text) return null;
  // Drop backticks before matching: providers (and our own copy) wrap tokens
  // like `tool_use_id` in code spans, and we don't want those to defeat the
  // word patterns below.
  const t = text.toLowerCase().replace(/`/g, "");

  // Overloaded (HTTP 529): the provider's servers are temporarily at capacity.
  // This is NOT the user's rate limit or quota — Anthropic's own copy even spells
  // it out: "Server is temporarily limiting requests (not your usage limit)".
  // Must be checked first: the rate_limit branch's /rate[- ]?limit/ pattern would
  // otherwise swallow the trailing "... · Rate limited", and we'd wrongly tell the
  // user to slow down their own usage. Retrying (or switching provider) is the fix.
  if (
    /overloaded/.test(t) ||
    /\b529\b/.test(t) ||
    /temporarily (?:limiting requests|overloaded|unavailable|at capacity)/.test(t) ||
    /server is temporarily/.test(t) ||
    /not your usage limit/.test(t) ||
    /high demand/.test(t)
  ) {
    return { type: "overloaded", provider: detectProvider(t), raw: text };
  }

  // Quota exhausted: more specific than rate-limit; check first.
  // Anthropic's wording: "You're out of extra usage. Add more at <url>"
  // OpenAI: "exceeded your current quota", "insufficient quota"
  if (
    /out of (?:extra )?usage/.test(t) ||
    /exceeded your (?:current )?quota/.test(t) ||
    /insufficient (?:credits?|quota|funds)/.test(t) ||
    /no (?:credits?|quota) (?:remaining|left)/.test(t) ||
    (/billing/.test(t) && /required/.test(t))
  ) {
    const urlMatch = text.match(URL_RE);
    return {
      type: "quota_exhausted",
      provider: detectProvider(t),
      settingsUrl: urlMatch?.[0],
      raw: text,
    };
  }

  // Rate limit: 429 / "too many requests" / "rate limit reached".
  if (
    /rate[- ]?limit/.test(t) ||
    /\b429\b/.test(t) ||
    /too many requests/.test(t) ||
    /requests per minute/.test(t)
  ) {
    return {
      type: "rate_limit",
      provider: detectProvider(t),
      retryAfterMs: extractRetryAfterMs(text),
      raw: text,
    };
  }

  // Auth / API key issues
  if (
    /\binvalid (?:api )?key\b/.test(t) ||
    /\bauthentication failed\b/.test(t) ||
    /\bunauthori[sz]ed\b/.test(t) ||
    /\b401\b/.test(t) ||
    /\b403\b/.test(t)
  ) {
    return { type: "auth", provider: detectProvider(t), raw: text };
  }

  // Aborted: a stop we initiated (user Stop, superseded run, candidate timeout,
  // dropped connection). Distinct from a provider timeout so the UI can show a
  // calm "stopped" affordance rather than an error. Check before timeout.
  if (
    /^request (?:was )?aborted\.?$/.test(t) ||
    /^aborted(?::|$|\.)/.test(t) ||
    /\[response interrupted/.test(t) ||
    /^the operation was aborted\.?$/.test(t)
  ) {
    return { type: "aborted", reason: extractAbortReason(text), raw: text };
  }

  // Timeout / disconnected
  if (
    /\b(?:request|connection) timed out\b/.test(t) ||
    /\beconnreset\b/.test(t) ||
    /\betimedout\b/.test(t)
  ) {
    return { type: "timeout", raw: text };
  }

  // Context window exceeded
  if (
    /context (?:window|length) (?:exceeded|too long)/.test(t) ||
    /maximum context length/.test(t) ||
    /tokens.*exceed.*limit/.test(t)
  ) {
    return { type: "context_overflow", raw: text };
  }

  // Transcript / session corruption: the stored conversation is internally
  // inconsistent (a tool_result with no matching tool_use, a tool_use with no
  // tool_result, a missing tool-call input, or non-alternating roles). The
  // provider rejects the whole request and the raw text is pure developer
  // noise ("messages.4.content.0: unexpected tool_use_id ..."). Switching model
  // can't fix it — the only recovery is a fresh session.
  if (isTranscriptCorruptError(t)) {
    return { type: "transcript_corrupt", raw: text };
  }

  // Detail-less run failure: the runtime marked the run/session `failed` but no
  // real provider detail was captured. The runtime stores this as a durable
  // `run-incomplete` transcript entry. We cannot pin it on the provider, so
  // keep the card compact and offer Continue rather than model-switch advice.
  if (/agent run failed/.test(t) && /no detailed/.test(t)) {
    return { type: "run_incomplete", raw: text };
  }

  // Generic upstream model error: only classify if the text starts with
  // "Error:" or similar marker — otherwise we'd over-trigger on assistant
  // content discussing errors (e.g. tutorial responses).
  if (/^(?:error|⚠️|❌|❗)/i.test(text.trim())) {
    return { type: "model_error", raw: text };
  }

  return null;
}

/** Matches the family of "the conversation history is internally inconsistent"
 *  errors. `t` is already lower-cased with backticks stripped. */
function isTranscriptCorruptError(t: string): boolean {
  return (
    /unexpected tool_use_id found in tool_result/.test(t) ||
    /each tool_result block must have a corresponding tool_use block/.test(t) ||
    /each tool_use block must have a corresponding tool_result block/.test(t) ||
    /tool_use ids?\s+(?:were|was) found without tool_result/.test(t) ||
    /tool call input missing/.test(t) ||
    /session history looks corrupted/.test(t) ||
    /message ordering conflict/.test(t) ||
    /roles must alternate/.test(t) ||
    /incorrect role information/.test(t)
  );
}

/** User-facing copy that should be shown *instead of* the raw provider text.
 *
 *  Returns `null` for categories whose message already comes back as a clean,
 *  user-ready sentence from the runtime (rate limit, billing/quota, context
 *  overflow) — those are shown verbatim. Only the developer-facing classes get
 *  rewritten here. */
export function describeLLMError(
  category: LLMErrorCategory,
): { title: string; hint?: string } | null {
  switch (category.type) {
    case "transcript_corrupt":
      return {
        title: "This chat's history got out of sync",
        hint: "A tool result lost its matching step, so the model rejected the conversation. Start a new chat to carry on — your other chats aren't affected.",
      };
    case "overloaded":
      return {
        title: category.provider
          ? `${capitalize(category.provider)} is busy right now`
          : "The AI provider is busy right now",
        hint: "This is a temporary overload on the provider's side, not your usage limit. Try again in a moment, or switch to another model below.",
      };
    case "aborted":
      return {
        title: category.reason ?? "Response stopped",
        hint: undefined,
      };
    case "run_incomplete":
      return {
        title: "Response didn't finish",
        hint: undefined,
      };
    default:
      return null;
  }
}

/**
 * True when the failure is unambiguously on the model/LLM-provider side while
 * the Player One runtime itself is operational -- i.e. the runtime ran the turn and
 * the upstream model/provider rejected or failed it. Drives the "Player One runtime
 * is operational; this is a problem with your intelligence provider"
 * reassurance shown on the chat error card.
 *
 * Deliberately conservative: only the categories we can confidently attribute
 * to the provider qualify. Excluded:
 * - transcript_corrupt: the stored session is internally inconsistent. That is
 *   PlayerOne/session-side data, not the provider.
 * - aborted: an intentional stop (user/superseded/timeout), not a failure.
 * - run_incomplete: a detail-less failure we cannot attribute -- often a
 *   transient gateway/lifecycle gap, so we must not blame the provider.
 * - context_overflow: the conversation outgrew the model's window; a usage
 *   limit rather than a provider fault.
 * - null (unclassified): unknown source -- don't over-claim.
 */
export function isProviderSideFailure(category: LLMErrorCategory | null): boolean {
  if (!category) return false;
  switch (category.type) {
    case "rate_limit":
    case "overloaded":
    case "quota_exhausted":
    case "auth":
    case "timeout":
    case "model_error":
      return true;
    default:
      return false;
  }
}

/**
 * Best-effort extraction of a human abort reason from the runtime's notice or
 * the structured carrier string. Returns undefined when nothing readable is
 * present (caller falls back to a generic "stopped").
 */
function extractAbortReason(text: string): string | undefined {
  // Runtime notice: "[Response interrupted: <reason text>]" or "by user".
  const notice = text.match(/\[response interrupted(?::\s*([^\]]+)|\s+by user)\]/i);
  if (notice) {
    return notice[1]?.trim() || "You stopped this response.";
  }
  // Structured carrier: "aborted: <reason> (detail)".
  const tagged = text.match(/^aborted:\s*([a-z_]+)/i);
  if (tagged) {
    return describeAbortReasonSlug(tagged[1].toLowerCase());
  }
  return undefined;
}

/**
 * Mirror of the runtime's describeAbortReason for slugs that reach the UI raw.
 * Pinned against the runtime's reason list by
 * runtime/src/agents/abort-reason.ui-parity.test.ts.
 */
function describeAbortReasonSlug(slug: string): string {
  switch (slug) {
    case "user_stop":
      return "You stopped this response.";
    case "stop_command":
      return "Stopped by command.";
    case "manager_stop":
      return "Stopped by the session that manages it.";
    case "superseded":
      return "Replaced by a newer message.";
    case "request_timeout":
      return "The response timed out.";
    case "candidate_timeout":
      return "A fallback model timed out.";
    case "sessions_yield":
      return "Paused to handle another task.";
    case "compaction_timeout":
      return "Timed out while compacting the conversation.";
    case "connection_lost":
      return "The connection dropped.";
    case "disk_safeguard":
      return "Stopped by the low-disk safeguard.";
    case "engram_safety":
      return "Stopped by the Engram safety circuit.";
    case "voice_call_ended":
      return "The voice call ended before it was ready.";
    default:
      return "Stopped (reason unknown).";
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function detectProvider(lowered: string): string | undefined {
  if (/anthropic|claude/.test(lowered)) return "anthropic";
  if (/openai|chatgpt|gpt-/.test(lowered)) return "openai";
  if (/google|gemini/.test(lowered)) return "google";
  if (/openrouter/.test(lowered)) return "openrouter";
  return undefined;
}

/**
 * Best-effort extraction of "retry after N seconds/minutes" hints. Returns
 * milliseconds. Only handles the common phrasings — anything else falls back
 * to undefined and the UI uses its default backoff.
 */
function extractRetryAfterMs(text: string): number | undefined {
  // "retry after 30s" / "try again in 2 minutes"
  const sec = text.match(/(?:retry after|try again in|wait)\s+(\d+)\s*(?:s|sec|second)/i);
  if (sec) return Number(sec[1]) * 1000;
  const min = text.match(/(?:retry after|try again in|wait)\s+(\d+)\s*(?:m|min|minute)/i);
  if (min) return Number(min[1]) * 60 * 1000;
  return undefined;
}
