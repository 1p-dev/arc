import {
  type DisplacementError,
  explainTerminalWalk,
  TERMINAL_WALK_HEADLINE,
  type TraceStep,
} from "../canon/displacement.js";
import { REASON_POLICY } from "../canon/reason-policy.js";
import type { ProviderIssue } from "../shared/provider-issue.js";
import { FailoverError, isFailoverError, resolveFailoverStatus } from "./failover-error.js";
import { hostCloudAccountHint } from "./host-cloud-hint.js";
import type { KeyThatCouldServe } from "./model-fallback-routable.js";
import type { FallbackAttempt, ModelCandidate } from "./model-fallback.types.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { isTransientProviderLimitMessage } from "./pi-embedded-helpers/failover-matches.js";
import { isPlayerOnePlanUsedUpError, playerOnePlanUsedUpCard } from "./player-one-plan-used-up.js";
import { presentProviderIssue, providerDisplayName } from "./providers/provider-issue.js";
import { parseVendorSuspension } from "./providers/virtual-account-adapter.js";

const AUTH_REASONS = new Set<FailoverReason>(["auth", "auth_permanent", "session_expired"]);
const LIMIT_REASONS = new Set<FailoverReason>(["billing", "rate_limit", "overloaded"]);

export type AvailableFallbackProvider = {
  provider: string;
  label: string;
};

export type TerminalModelFailureAction = {
  label: string;
  /** "/" is the chat itself: some failures are fixed by starting a new thread,
   * not by visiting an admin page (#529). Mirrored in
   * ui/src/lib/llm-error-classifier.ts -- keep the two in step. */
  path: "/admin/accounts" | "/admin/models" | "/";
};

export type TerminalModelFailurePresentation = {
  reason: FailoverReason;
  provider?: string;
  title: string;
  message: string;
  /** Soonest known rate-limit reset epoch ms, so UI surfaces can render the reset in the operator's local time while `message` retains a UTC clock for plain-text readers. */
  resetAt?: number;
  action: TerminalModelFailureAction;
  /**
   * Further ways on beside `action`, each an https page outside Arc or an Arc path. Only the Player One AI used-up
   * card has them today ("Buy a plan", `player-one-plan-used-up.ts`); the UI draws them with the action.
   */
  links?: Array<{ label: string; href: string }>;
  attempts: FallbackAttempt[];
  availableProviders: AvailableFallbackProvider[];
  /**
   * The explainer (operator, 2026-08-20): the walk as ordered trace rows and
   * the composed plain-language why, both canon-owned (`canon/displacement.ts`)
   * and identical in shape to the displacement card's, so every renderer --
   * chat card, models tool, CLI -- prints the same thing. Nothing served, so
   * no `served` row.
   */
  trace: TraceStep[];
  why: string;
  /** WHY, as ranked rows (causes first): one per model that did not serve. */
  errors: DisplacementError[];
  /** What you can do, derived from the real failures (own field, no prose split). */
  remedy: string;
};

/**
 * The walk as explainer trace rows (and, for a displacement, the candidate
 * about to serve). `dispatched` decides skipped vs failed; `until` rides along
 * for clocked skips. Lives here, beside the terminal presentation, so the walk
 * and the terminal card read one mapping.
 */
export function toFallbackTraceSteps(
  attempts: ReadonlyArray<FallbackAttempt>,
  served?: ModelCandidate,
  /** What happened BEFORE the walk: compile drops in chain order (ignored by
   * you, switched off by you, flagged unavailable…). The trace is the turn's
   * whole decision sequence, so these lead it. */
  prior?: ReadonlyArray<TraceStep>,
): TraceStep[] {
  const steps: TraceStep[] = [
    ...(prior ?? []).map((step) => ({ ...step })),
    ...attempts.map(
      (attempt): TraceStep => ({
        ref: `${attempt.provider}/${attempt.model}`,
        outcome: attempt.dispatched ? "failed" : "skipped",
        reason: attempt.reason ?? "unknown",
        ...(attempt.until !== undefined ? { until: attempt.until } : {}),
      }),
    ),
  ];
  if (served) {
    steps.push({ ref: `${served.provider}/${served.model}`, outcome: "served" });
  }
  return steps;
}

export class ModelFallbackFailureError extends FailoverError {
  readonly attempts: FallbackAttempt[];
  readonly presentation: TerminalModelFailurePresentation;

  constructor(
    message: string,
    params: {
      attempts: FallbackAttempt[];
      presentation: TerminalModelFailurePresentation;
      profileId?: string;
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(message, {
      reason: params.presentation.reason,
      provider: params.presentation.provider,
      profileId: params.profileId,
      // Carry the HTTP status implied by the aggregated terminal reason.
      // Without it `describeFailoverError` reports no status and every
      // transport collapses a terminal failure to 500 `api_error` -- which an
      // openai_compat client reads as a retryable server blip, so it retries
      // immediately and keeps retrying. A quota ceiling is 429, exhausted
      // credit is 402, provider overload is 503; each tells the client to back
      // off. Derived from the AGGREGATED reason, not the last attempt's, so the
      // status describes the whole chain rather than whichever candidate
      // happened to fail last.
      status: resolveFailoverStatus(params.presentation.reason),
      retryAfterMs: params.retryAfterMs,
      cause: params.cause,
    });
    this.name = "ModelFallbackFailureError";
    this.attempts = params.attempts.map((attempt) => ({ ...attempt }));
    this.presentation = {
      ...params.presentation,
      attempts: this.attempts,
      availableProviders: params.presentation.availableProviders.map((provider) => ({
        ...provider,
      })),
      trace: params.presentation.trace.map((step) => ({ ...step })),
      errors: params.presentation.errors.map((error) => ({ ...error })),
    };
  }
}

export function isModelFallbackFailureError(error: unknown): error is ModelFallbackFailureError {
  return error instanceof ModelFallbackFailureError;
}

const MAX_COOLDOWN_WAIT_MS = 32 * 24 * 60 * 60 * 1000;

/**
 * When every eligible candidate in a fallback walk failed or skipped purely due
 * to account/model rate-limit cooldown with a known future reset time, return
 * the earliest reset epoch ms so the session can enter `waiting` instead of
 * `failed` and resume at the reset.
 *
 * Returns undefined for auth/billing/plan-used-up/model/unknown faults or when
 * no future reset timestamp is known.
 */
export function resolveCooldownWaitResetAt(
  error: ModelFallbackFailureError,
  now: number = Date.now(),
): number | undefined {
  if (error.presentation.reason !== "rate_limit" || (error.presentation.links?.length ?? 0) > 0) {
    return undefined;
  }
  const attempts = error.attempts;
  if (attempts.length === 0) {
    return undefined;
  }
  const rateLimitAttempts: FallbackAttempt[] = [];
  for (const attempt of attempts) {
    const reason = attemptReason(attempt);
    if (reason === "rate_limit") {
      rateLimitAttempts.push(attempt);
      continue;
    }
    // Pre-dispatch pool/payer skips for other providers in a fallback chain
    // (e.g. OpenAI has no account in pool g1) do not disqualify a cooldown wait
    // on the eligible provider(s) that were actually tried/cooled.
    const isUndispatchedPoolSkip = attempt.dispatched !== true && (reason === "auth" || reason === "no_usable_account");
    if (!isUndispatchedPoolSkip) {
      return undefined;
    }
  }
  if (rateLimitAttempts.length === 0) {
    return undefined;
  }
  let resetAt: number | undefined;
  if (typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    resetAt = Math.round(now + error.retryAfterMs);
  } else {
    let earliest: number | undefined;
    for (const attempt of rateLimitAttempts) {
      if (typeof attempt.until !== "number" || !Number.isFinite(attempt.until) || attempt.until <= now) {
        return undefined;
      }
      earliest = earliest === undefined ? attempt.until : Math.min(earliest, attempt.until);
    }
    if (earliest !== undefined) {
      resetAt = Math.round(earliest);
    }
  }
  if (resetAt === undefined || resetAt <= now || resetAt - now > MAX_COOLDOWN_WAIT_MS) {
    return undefined;
  }
  return resetAt;
}

/**
 * The reason an attempt is presented as. `classifyFailoverReason` resolves
 * Anthropic's bare, detail-less "Rate limited" (the high-demand throttle on the
 * OAuth path) to `rate_limit`, because the broad rate-limit pattern is matched
 * before the overloaded one. The cooldown gate in `cooldown/failure-signal.ts`
 * already corrects that with the canonical detector, and the terminal card must
 * apply the same correction: without it a Claude Max customer at a fraction of
 * their window reads "Claude usage limit reached" from a run whose own error
 * says "(not your usage limit)" (tenant 92a3b4c6, 2026-08-24).
 *
 * Only a dispatched attempt can carry a provider throttle. A skip's error is our
 * own wording ("Provider anthropic has rate_limit issue"), which has no
 * specifics either and must keep reading as the genuine ceiling that put the
 * account in cooldown.
 */
function attemptReason(attempt: FallbackAttempt): FailoverReason {
  const reason = attempt.reason ?? "unknown";
  // A candidate whose attempt already carries a recorded usage-cooldown reason
  // from the auth store (e.g. "rate-limit-burst", "5h-limit") is a genuine
  // account cooldown, never a bare provider throttle. Decide from that source
  // record rather than matching the prose.
  if (
    reason === "rate_limit" &&
    attempt.dispatched &&
    !attempt.cooldownReason &&
    isTransientProviderLimitMessage(attempt.error)
  ) {
    return "overloaded";
  }
  return reason;
}

export function resolveTerminalModelFailureReason(attempts: readonly FallbackAttempt[]): FailoverReason {
  const reasons = attempts.map(attemptReason);
  if (reasons.length === 0) {
    return "unknown";
  }
  if (reasons.every((reason) => AUTH_REASONS.has(reason))) {
    return reasons.every((reason) => reason === "auth_permanent") ? "auth_permanent" : "auth";
  }
  if (reasons.every((reason) => LIMIT_REASONS.has(reason))) {
    if (reasons.includes("billing")) {
      return "billing";
    }
    if (reasons.includes("rate_limit")) {
      return "rate_limit";
    }
    return "overloaded";
  }
  // THE RULE (#529, #542): a reason every attempt agrees on SURVIVES, whatever
  // it is. The arms above stay because they MERGE genuinely different reasons
  // into one truthful answer (session_expired and auth both mean reconnect);
  // everything else was being discarded here and re-presented by the default
  // branch as "No working model is configured", which sent operators to fix a
  // chain that was never broken. A classifiable state must not degrade to
  // unknown -- the same rule as e41387340, one aggregation level up.
  const [first, ...rest] = reasons;
  if (first && rest.every((reason) => reason === first)) {
    return first;
  }
  return "unknown";
}

/**
 * The leading CAUSE of a walk whose reasons disagree, as a failover reason.
 *
 * Canon already ranks the walk's rows -- the requested model first, then
 * dispatched failures, then incidental skips (`rankErrors`) -- and the
 * displacement card's headline is read off that same leading row so the
 * headline and the Why can never name different causes. This applies the rule
 * one aggregation level up, for the terminal card.
 *
 * A cause row can carry a compile-time DisplacementReason (a prior-trace row
 * for the requested model), which is not a failover verdict and has no arm and
 * no transport status; the canon policy table is the membership test.
 */
function leadingCauseReason(errors: readonly DisplacementError[]): FailoverReason | undefined {
  const reason = errors.find((error) => error.cause)?.reason;
  return reason && Object.hasOwn(REASON_POLICY, reason) ? (reason as FailoverReason) : undefined;
}

function uniqueAttemptProviders(attempts: readonly FallbackAttempt[]): string[] {
  return Array.from(new Set(attempts.map((attempt) => attempt.provider.trim()).filter(Boolean)));
}

function formatProviderList(providers: string[]): string {
  const labels = providers.map(providerDisplayName);
  if (labels.length <= 1) {
    return labels[0] ?? "your provider";
  }
  if (labels.length === 2) {
    return `${labels[0]} and ${labels[1]}`;
  }
  return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
}

/**
 * Headline for an unclassified provider failure when no single provider is
 * named. Exported because `ui/src/components/assistant-ui/thread/cards.tsx`
 * keeps its own copy of this sentence for a summary that arrives with no
 * structured `modelFailure`, and cannot import across the project boundary.
 * The parity test in model-fallback-failure.test.ts fails when the two drift.
 */
export const UNCLASSIFIED_FAILURE_HEADLINE = "A provider returned an error we could not read";

/** The same sentence with a provider named. */
export function unclassifiedFailureHeadlineFor(providerLabel: string): string {
  return `${providerLabel} returned an error we could not read`;
}

function providerIssueForSingleProvider(params: {
  provider?: string;
  reason: FailoverReason;
}): ProviderIssue | undefined {
  return params.provider
    ? presentProviderIssue({
        provider: params.provider,
        reason: params.reason,
      })
    : undefined;
}

export type TerminalFailurePoolHint = {
  /** True when the turn is fenced to a pool's account list (named pool or pooled Default Pool). */
  fenced: boolean;
  /** The pool's display name (never a raw pool id). Absent when the pool row could not be read. */
  name?: string;
  /** True for an outsider's turn: omit pool names and operator hints. */
  outside?: boolean;
};

function availabilityHint(
  providers: readonly AvailableFallbackProvider[],
  pool?: TerminalFailurePoolHint,
): string | undefined {
  if (pool?.outside === true) {
    return undefined;
  }
  const first = providers[0];
  if (!first) {
    if (!pool?.fenced) {
      return undefined;
    }
    const poolLabel = pool.name?.trim() || "this chat's account pool";
    return `No other account in ${poolLabel} can serve this; add one to the pool.`;
  }
  const inPool = pool?.fenced ? ` in ${pool.name?.trim() || "this chat's account pool"}` : "";
  const extraCount = providers.length - 1;
  const additional =
    extraCount > 0
      ? pool?.fenced
        ? ` ${extraCount} other connected ${extraCount === 1 ? "provider" : "providers"}${inPool} ${extraCount === 1 ? "is" : "are"} also available.`
        : ` ${extraCount} other connected ${extraCount === 1 ? "provider is" : "providers are"} also available.`
      : "";
  return `${first.label} is connected${inPool} but is not in this agent's model chain. Switch to it or add it under Admin → Routing & Models.${additional}`;
}

/**
 * When the soonest rate limit behind a walk lifts, if an attempt recorded it,
 * as a clock: "at 10:00 UTC", or "on 2026-11-20 at 05:00 UTC" when it is not
 * today. A clock and not a span, because the sentence is stored in the entry
 * and read again hours later, when "about 50 minutes" would no longer be true.
 * Said in the card's own sentence, so a reader of the entry as text (a
 * harness's `chat_read`) learns when to try again without opening the trace.
 */
const MAX_RESET_DISPLAY_SPAN_MS = 366 * 24 * 60 * 60 * 1_000;

function findSoonestLimitReset(attempts: readonly FallbackAttempt[], now: number): number | undefined {
  return (
    attempts
      .map((attempt) => (attempt.reason === "rate_limit" ? attempt.until : undefined))
      // A value no clock can show (Infinity, past the Date range, or a multi-year sentinel
      // such as a 285-year one-off trial window) is not a real reset clock.
      .filter(
        (until): until is number =>
          typeof until === "number" &&
          until > now &&
          until - now <= MAX_RESET_DISPLAY_SPAN_MS &&
          !Number.isNaN(new Date(until).getTime()),
      )
      .reduce<number | undefined>((best, until) => (best === undefined || until < best ? until : best), undefined)
  );
}

function formatResetClockUtc(soonest: number, now: number): string {
  const iso = new Date(soonest).toISOString();
  const clock = `at ${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? clock : `on ${iso.slice(0, 10)} ${clock}`;
}

function appendHint(message: string, hint: string | undefined): string {
  return hint ? `${message} ${hint}` : message;
}

/**
 * The words for one model that hit its own usage limit while the provider's other models can still serve: the title
 * and the sentence the terminal card shows, and the first turn shows too, when no fallback is configured and the
 * turn's own 429 is what ends it. `resetAt` is the clock text from `formatResetClockUtc`, e.g. "at 16:06 UTC".
 */
export function describeModelUsageLimit(params: {
  provider: string;
  model: string;
  /** The account's label, when the reader may see accounts (never for an outside turn). */
  accountLabel?: string;
  resetAt?: string;
}): { title: string; message: string } {
  const modelRef = `${params.provider}/${params.model}`;
  const providerLabel = providerDisplayName(params.provider);
  const acct = params.accountLabel ? ` on ${providerLabel} (${params.accountLabel})` : ` on ${providerLabel}`;
  return {
    title: `Usage limit reached for ${modelRef}`,
    message:
      `${modelRef}${acct} hit its usage limit${params.resetAt ? ` and resets ${params.resetAt}` : ""}. ` +
      `Other models on ${providerLabel} can still serve — pick another model, or wait for it to reset.`,
  };
}

/**
 * The first turn's words for a model-scoped usage limit: the same sentence the card gives from the next turn on,
 * built from the cooldown the turn just recorded (`resetAtMs`). Undefined when that reset is no clock a reader could
 * use (past, or beyond a year), so the caller keeps its generic wording.
 */
export function modelUsageLimitTurnText(params: {
  provider: string;
  model: string;
  resetAtMs: number;
  now?: number;
}): string | undefined {
  const now = params.now ?? Date.now();
  const resetAtMs = params.resetAtMs;
  if (
    !Number.isFinite(resetAtMs) ||
    resetAtMs <= now ||
    resetAtMs - now > MAX_RESET_DISPLAY_SPAN_MS ||
    Number.isNaN(new Date(resetAtMs).getTime())
  ) {
    return undefined;
  }
  const words = describeModelUsageLimit({
    provider: params.provider,
    model: params.model,
    resetAt: formatResetClockUtc(resetAtMs, now),
  });
  return `⚠️ ${words.title}. ${words.message}`;
}

const LIMIT_CARD_REASONS = new Set<FailoverReason>(["billing", "rate_limit", "overloaded", "no_usable_account"]);

/** Refusals by the operator's own settings: their attempt's words are the card's (T-1207). */
const REFUSED_BY_CHOICE: ReadonlySet<string> = new Set([
  "only_when_picked",
  "not_used_in_arc",
  "not_for_unattended",
  "not_for_others",
]);

/**
 * The sentence a limit card adds when a key could have answered: it names the
 * key, says why it was not used, and gives both ways on, in the pages' words
 * (routing experience, section 05). A choice on purpose lasts for that chat;
 * the account's Chat switch in its Used for panel lasts for every chat.
 */
export function formatKeyThatCouldServeSentence(keys: readonly KeyThatCouldServe[]): string | undefined {
  const first = keys[0];
  if (!first) {
    return undefined;
  }
  const names = keys.map((key) => key.subject);
  const subject = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  const verb = keys.length === 1 ? "is" : "are";
  const one = keys.length === 1;
  const ref = first.ref.trim();
  const profileId = first.profileId.trim();
  const pickTarget = ref && profileId ? `${ref}@${profileId}` : ref;
  const pickSentence = pickTarget
    ? `To use ${one ? "it" : "one"} for this chat, pick it with /model ${pickTarget}. `
    : "";
  return (
    `${subject} ${verb} connected and could answer now, but ${one ? "it bills" : "they bill"} per use ` +
    `and ${one ? "is" : "are"} used for chat only when you pick ${one ? "it" : "them"}. ` +
    pickSentence +
    `To let Arc use ${one ? "it" : "them"} automatically when a subscription is at its limit, ` +
    `switch Chat on in ${one ? "its" : "their"} Used for ${one ? "panel" : "panels"} under Admin → Accounts.`
  );
}

export function presentTerminalModelFailure(
  params: Parameters<typeof presentTerminalModelFailureBase>[0],
): TerminalModelFailurePresentation {
  const presented = withRouterKeyRejection(presentTerminalModelFailureBase(params), params.attempts);
  if (!LIMIT_CARD_REASONS.has(presented.reason)) {
    return presented;
  }
  const sentence = formatKeyThatCouldServeSentence(params.keysThatCouldServe ?? []);
  return sentence
    ? { ...presented, message: `${presented.message} ${sentence}`, why: `${presented.why} ${sentence}` }
    : presented;
}

/**
 * A router that refused Arc's own key is a fault to fix, not a limit to wait out (T-1206): on 6 Dec 2026 a router
 * answered 401 for two accounts while two others were on a usage limit, and the card said "Every configured provider
 * is rate-limited". When any candidate's router refused the key, the card says the connection needs attention and
 * names the router first; the rest of its message (a reset to wait for, another provider) still holds for the others.
 * The reason is unchanged, so nothing that routes on it moves.
 */
function withRouterKeyRejection(
  presented: TerminalModelFailurePresentation,
  attempts: readonly FallbackAttempt[],
): TerminalModelFailurePresentation {
  const routers = Array.from(new Set(attempts.flatMap((attempt) => attempt.keyRejectedBy ?? [])));
  if (routers.length === 0 || AUTH_REASONS.has(presented.reason)) {
    return presented;
  }
  const names = routers.length === 1 ? routers[0] : `${routers.slice(0, -1).join(", ")} and ${routers.at(-1)}`;
  const sentence =
    `${names} rejected Arc's key, so the accounts behind ${routers.length === 1 ? "it" : "them"} fail auth until ` +
    `the key is fixed under Admin → Accounts.`;
  return {
    ...presented,
    title: "Provider connections need attention",
    message: `${sentence} ${presented.message}`,
    why: `${sentence} ${presented.why}`,
    action: { label: "Review accounts", path: "/admin/accounts" },
  };
}

function presentTerminalModelFailureBase(params: {
  attempts: readonly FallbackAttempt[];
  availableProviderIds?: readonly string[];
  /** False when the chain ran with no fallback beyond its primary. */
  fallbackConfigured?: boolean;
  /** Compile-time skips that preceded the walk, in chain order. */
  priorTrace?: ReadonlyArray<TraceStep>;
  /** The model that was supposed to serve (the requested primary), if known. */
  requestedRef?: string;
  /**
   * The reason to present when there is no attempt to derive it from: a run
   * refused before any model was tried. Ignored when there are attempts.
   */
  reason?: FailoverReason;
  /**
   * Keys that could answer now but are kept out of automatic use. A limit that
   * ends the turn names them, with the two ways on: use one for this chat, or
   * switch Chat on for it in its Used for panel (routable model lists plan, phase 1).
   */
  keysThatCouldServe?: readonly KeyThatCouldServe[];
  /** Pool boundary context for scoping availability hints (never exposes raw pool ids). */
  poolHint?: TerminalFailurePoolHint;
  now?: number;
}): TerminalModelFailurePresentation {
  // Present every attempt under the reason the card will explain, so the
  // title, the trace rows and the transport status agree.
  const attempts = params.attempts.map((attempt) => ({
    ...attempt,
    ...(attempt.reason ? { reason: attemptReason(attempt) } : {}),
  }));
  const reason = attempts.length === 0 && params.reason ? params.reason : resolveTerminalModelFailureReason(attempts);
  const trace = toFallbackTraceSteps(attempts, undefined, params.priorTrace);
  const explained = explainTerminalWalk({
    steps: trace,
    chosenRef: params.requestedRef,
    fallbackConfigured: params.fallbackConfigured,
    now: params.now ?? Date.now(),
  });
  const why = explained.why;
  const errors = explained.errors;
  const remedy = explained.remedy;
  const providers = uniqueAttemptProviders(attempts);
  const provider = providers.length === 1 ? providers[0] : undefined;
  const providerIssue = providerIssueForSingleProvider({ provider, reason });
  const availableProviders = Array.from(
    new Set((params.availableProviderIds ?? []).map((candidate) => candidate.trim()).filter(Boolean)),
  ).map((candidate) => ({
    provider: candidate,
    label: providerDisplayName(candidate),
  }));
  const hint = availabilityHint(availableProviders, params.poolHint);

  if (AUTH_REASONS.has(reason)) {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Provider connections need attention",
      message: appendHint(
        providerIssue?.message ?? `Reconnect ${formatProviderList(providers)} under Admin → Accounts.`,
        hint,
      ),
      action: { label: "Reconnect provider", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  // A vendor suspension: no "try again", no reconnect. Name the vendor's own appeal page when an attempt carried it
  // (checked by parseVendorSuspension: https only), else say where the owner appeals (#997 review P2-1).
  if (reason === "suspended") {
    const appealUrl = attempts.map((attempt) => parseVendorSuspension(attempt.error)?.appealUrl).find(Boolean);
    const label = provider ? providerDisplayName(provider) : formatProviderList(providers);
    return {
      reason,
      provider,
      title: providerIssue?.title ?? `${label} suspended this account`,
      message: appendHint(
        `${label} suspended this account, so reconnecting will not help. The account owner can appeal ${
          appealUrl ? `at ${appealUrl}` : `with ${label}`
        }; until then Arc uses your other accounts.`,
        hint,
      ),
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "billing") {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Provider credits are exhausted",
      message: appendHint(
        providerIssue?.message ??
          `Add credits for ${formatProviderList(providers)}, or switch to another connected provider.`,
        hint,
      ),
      action: { label: "Review provider", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "rate_limit") {
    const now = params.now ?? Date.now();
    const resetAtMs = findSoonestLimitReset(attempts, now);
    const resetAt = resetAtMs !== undefined ? formatResetClockUtc(resetAtMs, now) : undefined;
    const modelScoped = attempts.filter((attempt) => attempt.limitScope === "model");
    if (modelScoped.length > 0 && modelScoped.length === attempts.length) {
      const uniqueRefs = Array.from(new Set(modelScoped.map((attempt) => `${attempt.provider}/${attempt.model}`)));
      if (uniqueRefs.length === 1) {
        const only = modelScoped[0];
        const words = describeModelUsageLimit({
          provider: only.provider,
          model: only.model,
          accountLabel: only.accountLabel,
          resetAt,
        });
        return {
          reason,
          provider,
          title: words.title,
          message: appendHint(words.message, hint),
          ...(resetAtMs !== undefined ? { resetAt: resetAtMs } : {}),
          action: { label: "Review model routing", path: "/admin/models" },
          attempts,
          availableProviders,
          trace,
          why,
          errors,
          remedy,
        };
      }
      const list = uniqueRefs.join(", ");
      return {
        reason,
        provider,
        title: "Configured models hit their usage limits",
        message: appendHint(
          `${list} hit their usage limits${resetAt ? ` (the first resets ${resetAt})` : ""}. ` +
            `Other models on the same connection may still serve — pick another model, or wait for a reset.`,
          hint,
        ),
        ...(resetAtMs !== undefined ? { resetAt: resetAtMs } : {}),
        action: { label: "Review model routing", path: "/admin/models" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy,
      };
    }
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Every configured provider is rate-limited",
      message: appendHint(
        `Wait for ${formatProviderList(providers)} to reset${
          // With several providers the time is the first one's, not all of theirs.
          resetAt ? (providers.length > 1 ? ` (the first ${resetAt})` : ` ${resetAt}`) : ""
        }, or switch to another connected provider.`,
        hint,
      ),
      ...(resetAtMs !== undefined ? { resetAt: resetAtMs } : {}),
      action: { label: "Review providers", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "overloaded") {
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Every configured provider is busy",
      message: appendHint("The providers are temporarily unavailable. Try again shortly or switch models.", hint),
      action: { label: "Review model routing", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "context_too_small") {
    return {
      reason,
      provider,
      title: "Conversation does not fit the configured models",
      message: "Compact the conversation, or choose a model with a larger context window.",
      action: { label: "Choose a larger model", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "format") {
    return {
      reason,
      provider,
      title: "The provider rejected this conversation",
      // No provider hint here on purpose: a malformed turn is not a
      // configuration fault, and naming a connected provider invites exactly
      // the wrong fix (#542's "groq is connected" hint on an unrelated error).
      message:
        "A message in this thread is malformed, so the provider refused the request. Start a new chat, or remove the last turn and try again. Changing model or account will not help.",
      action: { label: "Start a new chat", path: "/" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "no_usable_account") {
    // Refused by the operator's own settings (Use in Arc, its turn switches, "only when you pick it"): the refusal's own
    // plain words, never a credentials fault or "reconnect" (T-1207; Dev check step 08, 7 Dec).
    const byChoice = attempts.find((attempt) => attempt.code !== undefined && REFUSED_BY_CHOICE.has(attempt.code));
    if (byChoice) {
      return {
        reason,
        provider,
        title: "Not used by your account settings",
        message: byChoice.error,
        action: { label: "Review accounts", path: "/admin/accounts" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy,
      };
    }
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "No account can serve this model",
      message: appendHint(
        "Every account for this provider is switched off, cooling down, or needs reconnecting. Re-enable or reconnect one under Admin → Accounts.",
        hint,
      ),
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "gateway_restarting") {
    // A restart is coming back; a stop may not, so the card must not promise a
    // return it cannot make (#546, and {f1d}'s SIGTERM work in #509 is what
    // made a stop able to reach this card at all). The cause travels on the
    // attempt from the queue, so this stays a pure function of its input.
    const drainCause = attempts.find((attempt) => attempt.drainCause)?.drainCause;
    const title =
      drainCause === "stop"
        ? "The gateway is shutting down"
        : drainCause === "restart"
          ? "The gateway is restarting"
          : "The gateway is not accepting new work";
    const closing =
      drainCause === "restart"
        ? "Send the message again in a moment."
        : "It will answer when the instance is running again.";
    return {
      reason,
      // No provider named and no availableProviders hint: nothing about this
      // failure is about a provider, and naming one is what made a customer
      // ask whether they even had a Groq account (#542).
      title,
      message: `This instance is not accepting new work. Nothing is wrong with the model or the account. ${closing}`,
      action: { label: "Back to the chat", path: "/" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "invalid_config") {
    // The real message, verbatim. Every other arm on this card replaces the
    // provider's words with our own, because a provider's wording is rarely
    // actionable -- but here the message IS the remedy ("the docker command
    // was not found in PATH... or set agents.defaults.sandbox.mode=off"), and
    // replacing it with "A provider returned an error we could not read" is
    // exactly what sent a tenant hunting a provider outage that never
    // happened (#715). No provider is named and no availableProviders hint is
    // offered: nothing here is about a provider, and naming one misdirects
    // (the same correction #542 made for a drain).
    const detail = attempts.find((attempt) => attempt.error?.trim())?.error?.trim();
    return {
      reason,
      title: "This instance is misconfigured",
      message: detail
        ? `${detail} No provider was contacted, so no model or account is at fault.`
        : "This instance's configuration prevents it from running the request. No provider was contacted, so no model or account is at fault.",
      action: { label: "Back to the chat", path: "/" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "timeout") {
    return {
      reason,
      provider,
      title: "The provider did not respond in time",
      message: appendHint("Every attempt timed out. This usually clears on its own; retry in a moment.", hint),
      action: { label: "Review model routing", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  // #732: every connected account of the provider refused the model, and the
  // chain ran out. Deliberately apart from `model_not_found`: the model exists
  // and nothing is misconfigured -- the accounts' plans simply do not carry it,
  // so the remedy is a plan or a different model, never "fix the routing".
  // Never the word Codex: consumers know openai-codex as the ChatGPT
  // subscription (operator ruling, 2026-09-14).
  if (reason === "model_unavailable_on_account") {
    return {
      reason,
      provider,
      title: "No connected account includes this model",
      message: appendHint(
        "Every connected account was tried and none of their plans include this model. Choose another model, or connect an account on a plan that includes it.",
        hint,
      ),
      action: { label: "Review model routing", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  if (reason === "model_not_found") {
    return {
      reason,
      provider,
      title: "The configured model is not available",
      // The chain IS the thing to fix here, and an unused connected provider is
      // genuinely useful to mention -- unlike on the reasons above, where the
      // same hint sent a customer looking for a Groq account they never had.
      message: appendHint(
        "The provider does not offer this model on the connected account. Choose another model or update this agent's fallback chain under Admin → Routing & Models.",
        hint,
      ),
      action: { label: "Review model routing", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  // Every attempt WAS classified; they simply disagree, so the unanimity rule
  // above could not pick one. That is not "we could not read it", and saying so
  // is what sent a customer looking for a paused account that no reason in the
  // walk had paused (#686: an Anthropic `overloaded` above a
  // Codex `model_not_found` read as "A provider returned an error we could not
  // read. The account is paused briefly as a precaution."). Name the real
  // causes, in canon's own ranking, and carry the LEADING one to the transport
  // so the status describes the failure rather than a 500 nobody can act on.
  if (reason === "unknown" && attempts.length > 0) {
    const everyAttemptClassified = attempts.every((attempt) => (attempt.reason ?? "unknown") !== "unknown");
    const leading = leadingCauseReason(errors);
    const causes = errors.filter((error) => error.cause);
    if (everyAttemptClassified && leading && causes.length > 0) {
      const now = params.now ?? Date.now();
      const resetAtMs = findSoonestLimitReset(attempts, now);
      const resetAt = resetAtMs !== undefined ? formatResetClockUtc(resetAtMs, now) : undefined;
      const resetSentence = resetAt ? ` Next reset ${resetAt}.` : "";
      return {
        reason: leading,
        provider,
        title: TERMINAL_WALK_HEADLINE,
        message: appendHint(
          `${causes.map((cause) => cause.text).join("; ")}.${resetSentence} Review this agent's model chain under Admin → Routing & Models.`,
          hint,
        ),
        ...(resetAtMs !== undefined ? { resetAt: resetAtMs } : {}),
        action: { label: "Review model routing", path: "/admin/models" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy,
      };
    }
  }

  // The default answers `unknown` and nothing else: every classifiable reason
  // has an arm above, and the parity test in model-fallback-failure.test.ts
  // keeps it that way as new reasons are added.
  //
  // `unknown` means the provider said something we could not classify -- not
  // that the agent is misconfigured. The old copy here ("No working model is
  // configured") sent customers to edit a fallback chain that was fine, and it
  // is the arm a customer reached on 2026-08-23 (prod tenant 5e6f7082) when an
  // unreadable WebSocket error frame classified as `unknown`. An unclassified
  // failure still benches the account (canon reason policy), so the notice says
  // that plainly and gives the one next step. Operator ruling 2026-08-25: the
  // surfaced notice reads as a consumer sentence, never the raw reason word.
  return {
    reason,
    provider,
    // Deliberately NOT providerIssue?.title here, unlike the arms above: the
    // generic per-provider title ("<Provider> request failed") is true but
    // drops the one fact this arm exists to carry -- that the failure could not
    // be classified, so the customer is not being asked to fix a config fault.
    title: provider ? unclassifiedFailureHeadlineFor(providerDisplayName(provider)) : UNCLASSIFIED_FAILURE_HEADLINE,
    message: appendHint(
      "The account is paused briefly as a precaution. Try again in a moment, or switch to another connected provider under Admin → Routing & Models.",
      hint,
    ),
    action: { label: "Review model routing", path: "/admin/models" },
    attempts,
    availableProviders,
    trace,
    why,
    errors,
    remedy,
  };
}

export function createModelFallbackFailureError(params: {
  message: string;
  attempts: FallbackAttempt[];
  availableProviderIds?: readonly string[];
  /** False when the chain ran with no fallback beyond its primary. */
  fallbackConfigured?: boolean;
  /** Compile-time skips that preceded the walk, in chain order. */
  priorTrace?: ReadonlyArray<TraceStep>;
  /** The model that was supposed to serve (the requested primary), if known. */
  requestedRef?: string;
  /** The reason to present for a run refused before any attempt (see presentTerminalModelFailure). */
  reason?: FailoverReason;
  /** Keys that could answer now but are kept out of automatic use (see presentTerminalModelFailure). */
  keysThatCouldServe?: readonly KeyThatCouldServe[];
  /** Pool boundary context for scoping availability hints (see presentTerminalModelFailure). */
  poolHint?: TerminalFailurePoolHint;
  /**
   * Milliseconds until the soonest account cooldown behind this failure expires.
   * Callers pass it when they hold the auth store; it becomes the transport's
   * `Retry-After`.
   */
  retryAfterMs?: number;
  lastError?: unknown;
}): ModelFallbackFailureError {
  const presentation = presentTerminalModelFailure({
    attempts: params.attempts,
    availableProviderIds: params.availableProviderIds,
    fallbackConfigured: params.fallbackConfigured,
    priorTrace: params.priorTrace,
    requestedRef: params.requestedRef,
    reason: params.reason,
    keysThatCouldServe: params.keysThatCouldServe,
    poolHint: params.poolHint,
  });
  const profileId = isFailoverError(params.lastError) ? params.lastError.profileId : undefined;
  // A Player One AI plan whose allowance is used up ended the walk: its own card, with its two ways on (A3).
  const usedUp = isPlayerOnePlanUsedUpError(params.lastError) ? params.lastError : undefined;
  return new ModelFallbackFailureError(params.message, {
    attempts: params.attempts,
    presentation: usedUp ? { ...presentation, ...playerOnePlanUsedUpCard(usedUp.buyUrl, usedUp.tier) } : presentation,
    profileId,
    retryAfterMs: params.retryAfterMs,
    cause: params.lastError,
  });
}

/**
 * The refusal for a turn with no model to run on: nothing pinned, nothing
 * routed, and no connected provider with a model to lead with, which is an
 * instance with no provider connected. It is the terminal failure's auth arm
 * in its own words ("No model provider is connected", Open Accounts), raised
 * before any model is tried, so nothing is dispatched and no provider is
 * named. The UI never gets here: with no provider connected it
 * shows provider setup instead of a chat. When the host holds AWS or Google
 * credentials, which routing does not count as a connection, the message names
 * the account to add (host-cloud-hint.ts).
 */
export function noConnectedProviderFailure(env: NodeJS.ProcessEnv = process.env): ModelFallbackFailureError {
  // Host cloud credentials (AWS, Google) are not a connection; when the host holds some, name the fix.
  const hint = hostCloudAccountHint(env);
  const failure = createModelFallbackFailureError({
    message: `No model to run on: no model provider is connected${hint ? `. ${hint}` : ""}`,
    attempts: [],
    reason: "auth",
  });
  // Its own words, not the auth arm's "Reconnect your provider": an install
  // that never had an account has nothing to reconnect.
  const fix = hint ?? "Connect a model provider on the Accounts page.";
  return new ModelFallbackFailureError(failure.message, {
    attempts: [],
    presentation: {
      ...failure.presentation,
      title: "No model provider is connected",
      message: fix,
      action: { label: "Open Accounts", path: "/admin/accounts" },
      why: hint
        ? "No model provider is connected. This computer's own cloud credentials are not an account until you add one."
        : "No model provider is connected.",
      remedy: `What you can do: ${fix}`,
    },
  });
}

/** What the card says when every connected account is kept out of automatic use, in the pages' words. */
export const NO_ROUTABLE_MODEL_TITLE = "No model is selected";
const NO_ROUTABLE_MODEL_FIX =
  "a model for this chat, or switch Chat on for an account in its Used for panel under Admin → Accounts, or for one model under Also used automatically on Admin → Agent Models.";
export const NO_ROUTABLE_MODEL_MESSAGE = `Nothing connected is used automatically for chat: every account, or every model it serves, is used only when you pick it. Select ${NO_ROUTABLE_MODEL_FIX}`;

/**
 * The refusal for a turn with no model to run on because every connected
 * account is kept out of automatic use (routable model lists plan): routing
 * does not fall back to such an account, so the chat reads "Select a model" and
 * a turn started any other way (a job, a teammate, a channel) stops here and
 * names the fix. Same card as `noConnectedProviderFailure`, other words.
 */
export function noRoutableModelFailure(): ModelFallbackFailureError {
  const base = presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" });
  return new ModelFallbackFailureError(NO_ROUTABLE_MODEL_MESSAGE, {
    attempts: [],
    presentation: {
      ...base,
      title: NO_ROUTABLE_MODEL_TITLE,
      message: NO_ROUTABLE_MODEL_MESSAGE,
      action: { label: "Review accounts", path: "/admin/accounts" },
      why: NO_ROUTABLE_MODEL_MESSAGE,
      remedy: `What you can do: select ${NO_ROUTABLE_MODEL_FIX}`,
    },
  });
}

export function formatTerminalModelFailureForUser(error: ModelFallbackFailureError): string {
  return `⚠️ ${error.presentation.title}. ${error.presentation.message}`;
}

export function serializeTerminalModelFailure(error: ModelFallbackFailureError): TerminalModelFailurePresentation {
  return {
    ...error.presentation,
    ...(error.presentation.links ? { links: error.presentation.links.map((link) => ({ ...link })) } : {}),
    attempts: error.presentation.attempts.map((attempt) => ({ ...attempt })),
    availableProviders: error.presentation.availableProviders.map((provider) => ({
      ...provider,
    })),
    trace: error.presentation.trace.map((step) => ({ ...step })),
    errors: error.presentation.errors.map((error) => ({ ...error })),
  };
}
