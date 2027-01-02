import { ACCOUNT_POOLS_REPAIR, ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL } from "../canon/account-pools-unreadable.js";
import {
  type DisplacementError,
  explainTerminalWalk,
  TERMINAL_WALK_HEADLINE,
  type TraceStep,
} from "../canon/displacement.js";
import { isPlayerOneTrialProvider } from "../canon/player-one-plans.js";
import { REASON_POLICY } from "../canon/reason-policy.js";
import type { ProviderIssue } from "../shared/provider-issue.js";
import {
  EXTENSION_NOT_INSTALLED_ERROR_CODE,
  EXTENSION_STATE_UNREADABLE_ERROR_CODE,
  keyNeverUsedReason,
  missingExtensionTitle,
} from "./auth-profiles/extension-ready.js";
import { FailoverError, isFailoverError, resolveFailoverStatus } from "./failover-error.js";
import { hostCloudAccountHint } from "./host-cloud-hint.js";
import {
  CLI_BACKEND_WITH_POOLS_CODE,
  type FallbackAttempt,
  type ModelCandidate,
  ROUTER_MODEL_NOT_PICKED_CODE,
  PROVIDER_SWITCHED_OFF_CODE,
} from "./model-fallback.types.js";
import type { NoAnswer, NoAnswerCard } from "./no-answer/index.js";
import { isTrialNoAnswerCause } from "./no-answer/types.js";
import type { FailoverReason } from "./pi-embedded-helpers.js";
import { isTransientProviderLimitMessage } from "./pi-embedded-helpers/failover-matches.js";
import { isPlayerOnePlanUsedUpError, playerOnePlanUsedUpCard } from "./player-one-plan-used-up.js";
import { presentProviderIssue, providerDisplayName } from "./providers/provider-issue.js";
import { parseVendorSuspension } from "./providers/virtual-account-adapter.js";
import {
  isRemovedAccountErrorCode,
  REMOVED_ACCOUNT_ERROR_CODE,
  REMOVED_ROUTE_ACCOUNT_ERROR_CODE,
} from "./routing/removed-account-refusal.js";
import { settingsBusyWords, TURN_STOPPED_PARTWAY } from "./settings-busy-error.js";

const AUTH_REASONS = new Set<FailoverReason>(["auth", "auth_permanent", "session_expired"]);
const LIMIT_REASONS = new Set<FailoverReason>(["billing", "rate_limit", "overloaded"]);

/** Generic attempt error used when sandboxed failure details must not echo raw provider error text. */
export function genericProviderAttemptError(provider: string | undefined): string {
  const trimmed = provider?.trim();
  return trimmed ? `The request to ${providerDisplayName(trimmed)} failed.` : "The provider request failed.";
}

/** Internal refusal codes whose messages come from Arc's sandbox-aware refusal builders, never raw providers. */
function isArcInternalRefusalAttempt(attempt: FallbackAttempt, resolvedReason: FailoverReason | undefined): boolean {
  if (resolvedReason !== "no_usable_account" || !attempt.code) {
    return false;
  }
  return (
    REFUSED_BY_CHOICE.has(attempt.code) ||
    attempt.code === EXTENSION_STATE_UNREADABLE_ERROR_CODE ||
    attempt.code === REMOVED_ACCOUNT_ERROR_CODE ||
    attempt.code === REMOVED_ROUTE_ACCOUNT_ERROR_CODE ||
    attempt.code === "not_listed_by_router" ||
    attempt.code === "model_not_offered" ||
    attempt.code === "auth_expired"
  );
}

/** Arc's own sentence for a switched-off provider names the router when that is what is off; a sandboxed chat reads this. */
const SANDBOXED_PROVIDER_OFF_ERROR = "This model's provider is switched off.";

function sandboxedAttemptError(attempt: FallbackAttempt, resolvedReason: FailoverReason | undefined): string {
  if (attempt.code === PROVIDER_SWITCHED_OFF_CODE && attempt.dispatched !== true) {
    return SANDBOXED_PROVIDER_OFF_ERROR;
  }
  return isSandboxedSafeAttemptError(attempt, resolvedReason)
    ? attempt.error
    : genericProviderAttemptError(attempt.provider);
}

/** Pre-dispatch provider skip summaries built by Arc's unavailable-accounts helper (stand-ins when sandboxed). */
function isArcCooldownSkipAttempt(attempt: FallbackAttempt): boolean {
  if (attempt.dispatched === true) {
    return false;
  }
  const prefix = `Provider ${attempt.provider} `;
  return (
    attempt.error.startsWith(`${prefix}is in cooldown`) ||
    attempt.error.startsWith(`${prefix}asked us not to retry before `) ||
    attempt.error.startsWith(`${prefix}has `)
  );
}

/** True when an attempt's message was authored by Arc's own sandbox-safe refusal or cooldown helpers. */
function isSandboxedSafeAttemptError(attempt: FallbackAttempt, resolvedReason: FailoverReason | undefined): boolean {
  if (isPoolsUnreadableAttempt(attempt)) {
    return true;
  }
  if (isArcInternalRefusalAttempt(attempt, resolvedReason)) {
    return true;
  }
  if (attempt.dispatched !== true && resolvedReason === "gateway_restarting") {
    return true;
  }
  return isArcCooldownSkipAttempt(attempt);
}

/** Replaces raw provider attempt errors and router/account names with generic provider-level text for sandboxed chats. */
export function sanitizeAttemptsForSandboxedDetails(attempts: readonly FallbackAttempt[]): FallbackAttempt[] {
  return attempts.map((attempt) => {
    const resolvedReason = attemptReason(attempt);
    const { keyRejectedBy: _keyRejectedBy, namedAccount: _namedAccount, ...rest } = attempt;
    return {
      ...rest,
      ...(resolvedReason ? { reason: resolvedReason } : {}),
      error: sandboxedAttemptError(attempt, resolvedReason),
    };
  });
}

/** Refused because the chat's account pools can't be read. */
function isPoolsUnreadableAttempt(attempt: FallbackAttempt): boolean {
  return attempt.error.includes(ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL);
}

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
  /**
   * Where a sandboxed session's failure shows accounts by an id in place of their names: in `message`, or only in the
   * attempts' errors (the card's Details). The card explains the ids there. Absent when no such id is shown. Mirrored in
   * ui/src/lib/llm-error-classifier.ts.
   */
  accountIdsShown?: "message" | "details";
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
  /** Which account couldn't answer, why, until when, and the next step: what the web app draws the card from. */
  noAnswer?: NoAnswerCard;
  /** No provider had a part in it: the chat shows the title and message alone (`gateway/system-entry-classify.ts`). */
  sentenceOnly?: true;
};

/** The reason a card gives for an attempt: accounts switched off in Arc are not signed out, whatever the walk goes by. */
export function explainedReason(attempt: Pick<FallbackAttempt, "code" | "reason">): FailoverReason {
  return attempt.code === "not_used_in_arc" ? "no_usable_account" : (attempt.reason ?? "unknown");
}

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
        // The pools' fault, not a sign-in's, whose words ask to reconnect the account.
        ...(isPoolsUnreadableAttempt(attempt)
          ? { reason: "unknown" as const, note: "its account pools can't be read" }
          : attempt.code === PROVIDER_SWITCHED_OFF_CODE
            ? { reason: "provider_switched_off" as const }
            : { reason: explainedReason(attempt) }),
        ...(attempt.until !== undefined ? { until: attempt.until } : {}),
      }),
    ),
  ];
  if (served) {
    steps.push({ ref: `${served.provider}/${served.model}`, outcome: "served" });
  }
  return steps;
}

/** The model asked for is on a switched-off provider, and no other had an account that may answer: none was asked. */
export function endsOnProviderOff(attempts: readonly FallbackAttempt[]): boolean {
  return (
    attempts[0]?.code === PROVIDER_SWITCHED_OFF_CODE &&
    attempts.every((attempt) => !attempt.dispatched && attempt.reason === "no_usable_account")
  );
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
      // A switched-off provider is a refusal: trying again changes nothing.
      status: endsOnProviderOff(params.attempts) ? 403 : resolveFailoverStatus(params.presentation.reason),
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

/** The failure as the owner alone may read it, in a chat somebody outside writes in. Kept off the error itself. */
const ownersPresentations = new WeakMap<ModelFallbackFailureError, TerminalModelFailurePresentation>();

/** For an entry only the owner sees (`cardOnly`). Every other reader gets the error's own presentation. */
export function serializeOwnersModelFailure(error: ModelFallbackFailureError): TerminalModelFailurePresentation {
  return ownersPresentations.get(error) ?? serializeTerminalModelFailure(error);
}

/** Name-free words when every pool account for the provider only omits the asked model. */
export function notOfferedCardWords(
  card: NoAnswerCard | undefined,
): { sentence: string; words: { title: string; message: string }; remedy: string } | undefined {
  if (
    !card ||
    card.cause ||
    card.accounts.length === 0 ||
    !card.accounts.every((a) => a.reason === "model_not_offered")
  ) {
    return undefined;
  }
  const sentence = `The connection doesn't offer ${card.model?.name ?? "this model"} at the moment.`;
  const remedy = "Try again later or pick another model.";
  return {
    sentence,
    words: { title: "This model isn't available right now", message: `${sentence} ${remedy}` },
    remedy,
  };
}

/** A presentation that says which account couldn't answer, in the card's words when it has some. */
export function withNoAnswer(
  presentation: TerminalModelFailurePresentation,
  noAnswer: NoAnswer | undefined,
): TerminalModelFailurePresentation {
  if (!noAnswer || isEndedByArc(presentation)) {
    return presentation;
  }
  const cause = noAnswer.card.cause;
  const isTrialCard = isTrialNoAnswerCause(cause);
  const trialEnded = cause?.reason === "trial_ended";
  const notOffered = isTrialCard ? undefined : notOfferedCardWords(noAnswer.card);
  const resetAt =
    noAnswer.card.accounts.find((account) => account.resetAt !== undefined)?.resetAt ??
    (cause?.untilGiven === true ? cause.resetAt : undefined);
  const trialAction: TerminalModelFailureAction | undefined = isTrialCard
    ? cause?.canConnectOwnAi === true
      ? { label: "Connect your own AI", path: "/admin/accounts" }
      : { label: "Back to the chat", path: "/" }
    : notOffered
      ? { label: "Review model routing", path: "/admin/models" }
      : undefined;
  const remedy = trialEnded
    ? cause.canConnectOwnAi
      ? "Choose another model, or connect your own AI."
      : "Choose another model."
    : notOffered?.remedy;
  return {
    ...presentation,
    ...noAnswer.words,
    ...((trialEnded || notOffered) && noAnswer.words ? { why: noAnswer.words.message, remedy } : {}),
    ...(trialAction ? { action: trialAction } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(noAnswer.idsShown ? { accountIdsShown: "message" as const } : {}),
    noAnswer: noAnswer.card,
  };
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
export function attemptReason(attempt: FallbackAttempt): FailoverReason {
  const reason = explainedReason(attempt);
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

/**
 * The attempt a draining gateway refused, when that ended the walk. It is always the last one: no model can serve after
 * it, so the walk tries none.
 */
export function drainRefusalOf(attempts: readonly FallbackAttempt[]): FallbackAttempt | undefined {
  const last = attempts.at(-1);
  return last?.reason === "gateway_restarting" ? last : undefined;
}

export function resolveTerminalModelFailureReason(attempts: readonly FallbackAttempt[]): FailoverReason {
  // Says what ended the turn, not that nothing of it ran: an earlier model may have (`FallbackAttempt.nothingRan`).
  if (drainRefusalOf(attempts)) {
    return "gateway_restarting";
  }
  const reasons = attempts.map(attemptReason);
  if (reasons.at(-1) === "own_fault") {
    return "own_fault";
  }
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
  /** True for an outsider's turn: omit pool names and operator hints. */
  outside?: boolean;
};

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
  // The free trial has one hidden model and must never show its route or suggest picking another model on it.
  if (isPlayerOneTrialProvider(params.provider)) {
    return undefined;
  }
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

/** Refusals by the operator's own settings: their attempt's words are the card's (T-1207). */
const REFUSED_BY_CHOICE: ReadonlySet<string> = new Set([
  "only_when_picked",
  "not_used_in_arc",
  "not_for_unattended",
  "not_for_others",
  "disabled_upstream",
  "router_switched_off",
  CLI_BACKEND_WITH_POOLS_CODE,
  ROUTER_MODEL_NOT_PICKED_CODE,
]);

/** Arc itself ended the turn: no line about a router, a picked account, a key or a routing rule belongs on its card. */
function isEndedByArc(presentation: TerminalModelFailurePresentation): boolean {
  return presentation.sentenceOnly === true || presentation.reason === "gateway_restarting";
}

export function presentTerminalModelFailure(
  params: Parameters<typeof presentTerminalModelFailureBase>[0],
): TerminalModelFailurePresentation {
  const base = presentTerminalModelFailureBase(params);
  if (isEndedByArc(base)) {
    return base;
  }
  const presented = withRouterKeyRejection(base, params.attempts);
  return presentPickedAccountOut(presented, howToDropThePick(params)) ?? presented;
}

/** How to go on without the picked account. A scheduled job or its route names the account, so no picker drops it. */
const DROP_THE_PICK = "pick another model for this chat, or choose Your routing in the model picker";
/** Only the account is picked: the chat follows routing already, so the picker can't move it there. A model pick drops it. */
const DROP_THE_ACCOUNT_PICK = "pick another model for this chat";
const DROP_THE_PICK_UNATTENDED = "change the model or account set for this chat or job";

function howToDropThePick(params: { unattended?: boolean; modelPicked?: boolean }): string {
  if (params.unattended) {
    return DROP_THE_PICK_UNATTENDED;
  }
  return params.modelPicked ? DROP_THE_PICK : DROP_THE_ACCOUNT_PICK;
}

/**
 * The turn's first model failed because the account picked for it is suspended, or refused for good. The card says that
 * first, then what the other models answered, and how to go on without the pick. It doesn't send the reader to the model
 * chain, or to another provider, for a fault of the account. The reason is unchanged, so nothing that routes on it moves.
 * A turn that stopped on a removed account keeps that account's card: it is what ended the turn, and what to change.
 */
function presentPickedAccountOut(
  presented: TerminalModelFailurePresentation,
  goOn: string,
): TerminalModelFailurePresentation | undefined {
  const [picked, ...rest] = presented.attempts;
  const account = picked?.namedAccount;
  const ownReason = picked?.namedAccountReason ?? picked?.reason;
  const suspended = ownReason === "suspended";
  if (
    !picked ||
    !account ||
    picked.keyRejectedBy?.length ||
    picked.code === EXTENSION_NOT_INSTALLED_ERROR_CODE ||
    presented.attempts.some((attempt) => isRemovedAccountErrorCode(attempt.code)) ||
    (!suspended && ownReason !== "auth_permanent")
  ) {
    return undefined;
  }
  const routerKey = routerKeyRejectedSentence(rest);
  const vendor = providerDisplayName(picked.provider);
  const appealUrl = parseVendorSuspension(picked.error)?.appealUrl;
  const state = suspended
    ? `${vendor} suspended the picked account, ${account}, so reconnecting will not help. The account owner can appeal ` +
      `${appealUrl ? `at ${appealUrl}` : `with ${vendor}`}.`
    : `The picked account's sign-in or key no longer works. Reconnect ${account} under Admin → Accounts & Pools.`;
  const ofPicked = new Set(
    presented.attempts
      .filter((attempt) => attempt.namedAccount === account)
      .map((attempt) => `${attempt.provider}/${attempt.model}`),
  );
  const others = presented.errors.filter((error) => error.cause && !ofPicked.has(error.ref)).map((error) => error.text);
  const message = [
    state,
    ...(others.length > 0 ? [`No other model answered: ${others.join("; ")}.`] : []),
    ...(routerKey ? [routerKey] : []),
    `To go on without this account, ${goOn}.`,
  ].join(" ");
  const signInOnly = !suspended && presented.attempts.every((attempt) => AUTH_REASONS.has(attempt.reason ?? "unknown"));
  return {
    ...presented,
    title: suspended
      ? "The picked account is suspended"
      : signInOnly
        ? presented.title
        : "The picked account needs reconnecting",
    message,
    action: { label: suspended ? "Review accounts" : "Reconnect provider", path: "/admin/accounts" },
    availableProviders: [],
    why: message,
    remedy: `What you can do: ${goOn}.`,
  };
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
  const sentence = routerKeyRejectedSentence(attempts);
  if (!sentence || AUTH_REASONS.has(presented.reason)) {
    return presented;
  }
  return {
    ...presented,
    title: "Provider connections need attention",
    message: `${sentence} ${presented.message}`,
    why: `${sentence} ${presented.why}`,
    action: { label: "Review accounts", path: "/admin/accounts" },
  };
}

/** Which routers refused Arc's own key on these attempts, and what to do; undefined when none did. */
function routerKeyRejectedSentence(attempts: readonly FallbackAttempt[]): string | undefined {
  const routers = Array.from(new Set(attempts.flatMap((attempt) => attempt.keyRejectedBy ?? [])));
  if (routers.length === 0) {
    return undefined;
  }
  const names = routers.length === 1 ? routers[0] : `${routers.slice(0, -1).join(", ")} and ${routers.at(-1)}`;
  return (
    `${names} rejected Arc's key, so the accounts behind ${routers.length === 1 ? "it" : "them"} fail auth until ` +
    `the key is fixed under Admin → Accounts & Pools.`
  );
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
  /** Who reads the failure. */
  poolHint?: TerminalFailurePoolHint;
  /** The turn ran with nobody there (a scheduled job, a heartbeat): the card doesn't point at the chat's picker. */
  unattended?: boolean;
  /** The chat's model is picked, not only its account: choosing Your routing in the picker then drops the pick. */
  modelPicked?: boolean;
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

  if (reason === "gateway_restarting") {
    // Before every other arm: whatever the models before it answered, this is
    // what ended the turn, and nothing on an admin page changes it.
    // The cause names the title only. What to do next hangs on what became of
    // the message, for a restart and a stop alike: with work begun, or held by
    // Arc, sending it again could do it twice; one nobody holds is never
    // answered. The facts travel on the refused attempt, so this stays a pure
    // function of its input.
    const { drainCause, messageHeld, nothingRan } = drainRefusalOf(attempts) ?? {};
    const title =
      drainCause === "stop"
        ? "Arc is stopping"
        : drainCause === "restart"
          ? "Arc is restarting"
          : "Arc can't take new messages right now";
    const closing =
      nothingRan === false
        ? TURN_STOPPED_PARTWAY
        : messageHeld === undefined
          ? "If no answer comes once Arc is running again, send it again."
          : messageHeld
            ? "Your message is kept. Arc will answer it when it is running again."
            : "Send it again when Arc is running.";
    return {
      reason,
      // No provider named and no availableProviders hint: nothing about this
      // failure is about a provider, and naming one misdirects the
      // operator (#542).
      title,
      message: [
        // Without a cause, the title says it already.
        ...(drainCause ? ["It can't take new messages right now."] : []),
        // Not known once a model was skipped or failed before the refusal: its account may need attention.
        ...(attempts.length > 1 ? [] : ["Nothing is wrong with the model or the account."]),
        closing,
      ].join(" "),
      action: { label: "Back to the chat", path: "/" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  const missingExtension =
    attempts.length > 0 && attempts.every((attempt) => attempt.code === EXTENSION_NOT_INSTALLED_ERROR_CODE)
      ? attempts[0]
      : undefined;
  if (missingExtension) {
    return {
      reason,
      provider,
      title: missingExtensionTitle(missingExtension.provider),
      message: missingExtension.error,
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why: missingExtension.error,
      errors,
      remedy: keyNeverUsedReason(missingExtension.provider)
        ? "Pick another model or account for this chat."
        : "Pick another model or account for this chat, or install the extension.",
    };
  }

  const [providerOff] = attempts;
  if (providerOff && endsOnProviderOff(attempts)) {
    return {
      reason,
      provider,
      title: "The provider is switched off",
      message: providerOff.error,
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why: providerOff.error,
      errors,
      remedy: "Switch the provider back on under Admin → Accounts & Pools, or pick another model for this chat.",
    };
  }

  // Whatever the chat's own account answered before it: this is what ended the turn, and what to change.
  const removedRouteAccount = attempts.find((attempt) => attempt.code === REMOVED_ROUTE_ACCOUNT_ERROR_CODE);
  if (removedRouteAccount) {
    return {
      reason: "no_usable_account",
      provider,
      title: "The account in your routing was removed",
      message: removedRouteAccount.error,
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why: removedRouteAccount.error,
      errors,
      remedy: "Check in Routing that nothing still starts with the removed account, then try again.",
    };
  }

  const unreadableExtensions = attempts.find((attempt) => attempt.code === EXTENSION_STATE_UNREADABLE_ERROR_CODE);
  if (unreadableExtensions) {
    return {
      reason,
      provider,
      title: "Extensions can't be read",
      message: unreadableExtensions.error,
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why: unreadableExtensions.error,
      errors,
      remedy: "Try again in a moment, or pick another model or account for this chat.",
    };
  }

  // Refused because the account pools can't be read: no sign-in is at fault, so nothing asks to reconnect one.
  if (attempts.some(isPoolsUnreadableAttempt)) {
    const outside = params.poolHint?.outside === true;
    const message = outside ? "Try again later." : ROUTING_STORE_UNAVAILABLE_POOL_REFUSAL;
    return {
      reason,
      provider,
      title: "The account pools can't be read",
      message,
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts,
      availableProviders,
      trace,
      why: message,
      errors,
      remedy: `What you can do: ${outside ? "try again later." : ACCOUNT_POOLS_REPAIR}`,
    };
  }

  if (AUTH_REASONS.has(reason)) {
    // An account the turn named is named here too: a provider can have several, and one of them needs the reconnect.
    // A suspended one doesn't: reconnecting won't help it.
    const namedAccounts = new Set(
      attempts.flatMap((attempt) =>
        attempt.namedAccount && attempt.namedAccountReason !== "suspended" ? [attempt.namedAccount] : [],
      ),
    );
    const [namedAccount] = namedAccounts.size === 1 ? namedAccounts : [];
    const reconnectNamed =
      provider && namedAccount && providerIssue?.action === "reconnect"
        ? `Reconnect ${namedAccount} under Admin → Accounts & Pools.`
        : undefined;
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "Provider connections need attention",
      message:
        reconnectNamed ??
        providerIssue?.message ??
        `Reconnect ${formatProviderList(providers)} under Admin → Accounts & Pools.`,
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
      message: `${label} suspended this account, so reconnecting will not help. The account owner can appeal ${
        appealUrl ? `at ${appealUrl}` : `with ${label}`
      }; until then Arc uses your other accounts.`,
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
      message:
        providerIssue?.message ??
        `Add credits for ${formatProviderList(providers)}, or switch to another connected provider.`,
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
          message: words.message,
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
        message:
          `${list} hit their usage limits${resetAt ? ` (the first resets ${resetAt})` : ""}. ` +
          `Other models on the same connection may still serve — pick another model, or wait for a reset.`,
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
      message: `Wait for ${formatProviderList(providers)} to reset${
        // With several providers the time is the first one's, not all of theirs.
        resetAt ? (providers.length > 1 ? ` (the first ${resetAt})` : ` ${resetAt}`) : ""
      }, or switch to another connected provider.`,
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
      message: "The providers are temporarily unavailable. Try again shortly or switch models.",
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
    const removedAccount = attempts.find((attempt) => attempt.code === REMOVED_ACCOUNT_ERROR_CODE);
    if (removedAccount) {
      return {
        reason,
        provider,
        title: "Pinned account was removed",
        message: removedAccount.error,
        action: { label: "Review accounts", path: "/admin/accounts" },
        attempts,
        availableProviders,
        trace,
        why: removedAccount.error,
        errors,
        remedy: "Pick another account or model for this chat.",
      };
    }
    // Refused by the operator's own settings (Use in Arc, its turn switches, "only when you pick it"): the refusal's own
    // plain words, never a credentials fault or "reconnect" (T-1207; Dev check step 08, 7 Dec).
    // A command-line model refused as a fallback doesn't speak for the model that was asked for.
    const byChoice = attempts.find(
      (attempt, index) =>
        attempt.code !== undefined &&
        REFUSED_BY_CHOICE.has(attempt.code) &&
        (attempt.code !== CLI_BACKEND_WITH_POOLS_CODE || index === 0),
    );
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
    const unlisted = attempts.find((attempt) => attempt.code === "not_listed_by_router");
    if (unlisted) {
      return {
        reason,
        provider,
        title: "The picked account isn't available right now",
        message: unlisted.error,
        action: { label: "Review accounts", path: "/admin/accounts" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy: "Send the message again later, or pick another account or model for this chat. The pick is kept.",
      };
    }
    // The picked account's sign-in no longer works: the card names that account, not every account of the provider.
    const signedOut = attempts.find((attempt) => attempt.code === "auth_expired");
    if (signedOut) {
      return {
        reason,
        provider,
        title: "The picked account needs reconnecting",
        message: signedOut.error,
        action: { label: "Review accounts", path: "/admin/accounts" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy,
      };
    }
    // The picked account works, but not for this model: nothing to switch on or connect again.
    const notOffered = attempts.find((attempt) => attempt.code === "model_not_offered");
    if (notOffered) {
      return {
        reason,
        provider,
        title: "The picked account doesn't offer this model",
        message: notOffered.error,
        action: { label: "Review accounts", path: "/admin/accounts" },
        attempts,
        availableProviders,
        trace,
        why,
        errors,
        remedy: "Pick another account or model for this chat.",
      };
    }
    return {
      reason,
      provider,
      title: providerIssue?.title ?? "No account can serve this model",
      message:
        "Every account for this provider is switched off, cooling down, or needs reconnecting. Re-enable or reconnect one under Admin → Accounts & Pools.",
      action: { label: "Review accounts", path: "/admin/accounts" },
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
    // exactly what sends an operator hunting a provider outage that never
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

  if (reason === "own_fault") {
    return {
      reason,
      title: "Arc couldn't finish this message",
      message:
        "This is a fault in Arc itself, not in your model or account, and neither was paused for it. If it happens again in this chat, start a new one; this chat is kept.",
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
      message: "Every attempt timed out. This usually clears on its own; retry in a moment.",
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
      message:
        "Every connected account was tried and none of their plans include this model. Choose another model, or connect an account on a plan that includes it.",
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
      // same hint would misdirect.
      message:
        "The provider does not offer this model on the connected account. Choose another model or update this agent's fallback chain under Admin → Routing & Models.",
      action: { label: "Review model routing", path: "/admin/models" },
      attempts,
      availableProviders,
      trace,
      why,
      errors,
      remedy,
    };
  }

  // A busy database has no reason of its own, so a walk it ended always arrives here as `unknown`.
  const settingsBusy = settingsBusyWords(attempts);
  if (settingsBusy) {
    return {
      reason,
      ...settingsBusy,
      action: { label: "Back to the chat", path: "/" },
      attempts,
      availableProviders: [],
      trace,
      why: `${settingsBusy.title}.`,
      errors: [],
      remedy: settingsBusy.message,
      sentenceOnly: true,
    };
  }

  // Every attempt WAS classified; they simply disagree, so the unanimity rule
  // above could not pick one. That is not "we could not read it", and saying so
  // would send the operator looking for a paused account that no reason in the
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
        message: `${causes.map((cause) => cause.text).join("; ")}.${resetSentence} Review this agent's model chain under Admin → Routing & Models.`,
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
  // that the agent is misconfigured. Copy such as "No working model is
  // configured" would send the operator to edit a fallback chain that is fine. An unclassified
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
    message:
      "The account is paused briefly as a precaution. Try again in a moment, or switch to another connected provider under Admin → Routing & Models.",
    action: { label: "Review model routing", path: "/admin/models" },
    attempts,
    availableProviders,
    trace,
    why,
    errors,
    remedy,
  };
}

/** Where a failure's words show one of `accountIds`: its message first, else its attempts' errors. */
function accountIdsShownIn(
  presentation: Pick<TerminalModelFailurePresentation, "message" | "attempts">,
  accountIds: readonly string[],
): TerminalModelFailurePresentation["accountIdsShown"] {
  const showsOne = (text: string) => accountIds.some((id) => text.includes(id));
  if (showsOne(presentation.message)) {
    return "message";
  }
  return presentation.attempts.some((attempt) => showsOne(attempt.error)) ? "details" : undefined;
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
  /** Who reads the failure (see presentTerminalModelFailure). */
  poolHint?: TerminalFailurePoolHint;
  /** The turn ran with nobody there (see presentTerminalModelFailure). */
  unattended?: boolean;
  /** The chat's model is picked, not only its account (see presentTerminalModelFailure). */
  modelPicked?: boolean;
  /** The routing rule that chose the run's model. */
  ruleId?: string;
  /**
   * Milliseconds until the soonest account cooldown behind this failure expires.
   * Callers pass it when they hold the auth store; it becomes the transport's
   * `Retry-After`.
   */
  retryAfterMs?: number;
  /** A sandboxed session's walk: the ids its words show accounts by, so the card can explain the ones it shows. */
  shownAccountIds?: readonly string[];
  /** Which account couldn't answer and why, as whoever reads this failure may know it. */
  noAnswer?: NoAnswer;
  /** The same for the owner alone, on a turn from outside. */
  ownersNoAnswer?: NoAnswer;
  /** Replace raw attempt error text in stored presentations and error attempts with generic provider-level copy. */
  sanitizeAttemptErrors?: boolean;
  lastError?: unknown;
}): ModelFallbackFailureError {
  const shownAttempts = params.sanitizeAttemptErrors
    ? sanitizeAttemptsForSandboxedDetails(params.attempts)
    : params.attempts;
  const base = presentTerminalModelFailure({
    attempts: shownAttempts,
    availableProviderIds: params.availableProviderIds,
    fallbackConfigured: params.fallbackConfigured,
    priorTrace: params.priorTrace,
    requestedRef: params.requestedRef,
    reason: params.reason,
    poolHint: params.poolHint,
    unattended: params.unattended,
    modelPicked: params.modelPicked,
  });
  const alone = params.fallbackConfigured === false ? ", which lists only this model" : "";
  const withRule = (shown: TerminalModelFailurePresentation): TerminalModelFailurePresentation =>
    params.ruleId && !isEndedByArc(shown)
      ? { ...shown, message: `${shown.message} This chat follows your routing rule "${params.ruleId}"${alone}.` }
      : shown;
  const hideRuleOnPresentation = params.poolHint?.outside === true || params.sanitizeAttemptErrors === true;
  const outsideUnavailable =
    params.poolHint?.outside === true &&
    !params.noAnswer &&
    !isEndedByArc(base) &&
    (params.ownersNoAnswer?.card.cause?.reason === "trial_ended" ||
      Boolean(notOfferedCardWords(params.ownersNoAnswer?.card)));
  const presentation = outsideUnavailable
    ? {
        ...base,
        title: "This model isn't available right now",
        message: "Try again later.",
        why: "Try again later.",
        remedy: "Try again later.",
        action: { label: "Back to the chat" as const, path: "/" as const },
      }
    : hideRuleOnPresentation
      ? withNoAnswer(base, params.noAnswer)
      : withRule(withNoAnswer(base, params.noAnswer));
  const profileId = isFailoverError(params.lastError) ? params.lastError.profileId : undefined;
  // A Player One AI plan whose allowance is used up ended the walk: its own card, with its two ways on (A3). Not when
  // Arc itself stopped the turn and the resting plan was only passed over after it: that sentence stands alone.
  const usedUp =
    !presentation.sentenceOnly && isPlayerOnePlanUsedUpError(params.lastError) ? params.lastError : undefined;
  const card = usedUp
    ? { ...presentation, ...playerOnePlanUsedUpCard(usedUp.buyUrl, usedUp.tier), noAnswer: undefined }
    : presentation;
  const accountIdsShown = accountIdsShownIn(card, params.shownAccountIds ?? []);
  const failure = new ModelFallbackFailureError(params.message, {
    attempts: shownAttempts,
    presentation: accountIdsShown ? { ...card, accountIdsShown } : card,
    profileId,
    retryAfterMs: params.retryAfterMs,
    cause: params.lastError,
  });
  if (params.ownersNoAnswer && !usedUp) {
    ownersPresentations.set(failure, withRule(withNoAnswer(base, params.ownersNoAnswer)));
  }
  return failure;
}

/** The card of a turn refused before any model was asked. It offers no step that sends the message. */
export function nothingToAskCard(cause: NonNullable<NoAnswerCard["cause"]>, ownMessage = false): NoAnswerCard {
  return { accounts: [], cause, mayHaveActed: false, ownMessage };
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
export function noConnectedProviderFailure(
  env: NodeJS.ProcessEnv = process.env,
  /** The refused message was the owner's own. */
  ownMessage = false,
): ModelFallbackFailureError {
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
      noAnswer: nothingToAskCard({ reason: "nothing_connected" }, ownMessage),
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

export const ACCOUNTS_UNREADABLE_TITLE = "Arc can't read its accounts";
const ACCOUNTS_UNREADABLE_FIX =
  "Check that the accounts file named in the gateway's log is intact and that Arc may read it, then send the message again.";
export const ACCOUNTS_UNREADABLE_MESSAGE = `Arc couldn't read its saved accounts, so no model was asked. The file was left as it is. ${ACCOUNTS_UNREADABLE_FIX}`;

/** The refusal for a turn with no model to run on because the saved accounts can't be read: not that none is connected. */
export function accountsUnreadableFailure(): ModelFallbackFailureError {
  return new ModelFallbackFailureError(ACCOUNTS_UNREADABLE_MESSAGE, {
    attempts: [],
    presentation: {
      ...presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" }),
      title: ACCOUNTS_UNREADABLE_TITLE,
      message: ACCOUNTS_UNREADABLE_MESSAGE,
      action: { label: "Review accounts", path: "/admin/accounts" },
      why: "Arc couldn't read its saved accounts.",
      remedy: `What you can do: ${ACCOUNTS_UNREADABLE_FIX.charAt(0).toLowerCase()}${ACCOUNTS_UNREADABLE_FIX.slice(1)}`,
    },
  });
}

/** What the card says when every connected account is kept out of automatic use, in the pages' words. */
export const NO_ROUTABLE_MODEL_TITLE = "No model is selected";
const NO_ROUTABLE_MODEL_FIX =
  "a model for this chat, or switch Chat on for an account in its Used for panel under Admin → Accounts & Pools, or for one model under Also used automatically on Admin → Routing & Models → Chat & Rules.";
export const NO_ROUTABLE_MODEL_MESSAGE = `Nothing connected is used automatically for chat: every account, or every model it serves, is used only when you pick it. Select ${NO_ROUTABLE_MODEL_FIX}`;

/**
 * The refusal for a turn with no model to run on because every connected
 * account is kept out of automatic use (routable model lists plan): routing
 * does not fall back to such an account, so the chat reads "Select a model" and
 * a turn started any other way (a job, a teammate, a channel) stops here and
 * names the fix. Same card as `noConnectedProviderFailure`, other words.
 */
export function noRoutableModelFailure(ownMessage = false): ModelFallbackFailureError {
  const base = presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" });
  return new ModelFallbackFailureError(NO_ROUTABLE_MODEL_MESSAGE, {
    attempts: [],
    presentation: {
      ...base,
      noAnswer: nothingToAskCard({ reason: "all_only_when_picked" }, ownMessage),
      title: NO_ROUTABLE_MODEL_TITLE,
      message: NO_ROUTABLE_MODEL_MESSAGE,
      action: { label: "Review accounts", path: "/admin/accounts" },
      why: NO_ROUTABLE_MODEL_MESSAGE,
      remedy: `What you can do: select ${NO_ROUTABLE_MODEL_FIX}`,
    },
  });
}

/** What the failure says when every account that can chat is switched off in Arc. */
export const ALL_OFF_IN_ARC_TITLE = "Every chat account is off in Arc";
export const ALL_OFF_IN_ARC_MESSAGE =
  "Every account that can chat is switched off in Arc, so none can answer. Switch one on under Admin → Accounts & Pools.";

/**
 * The refusal for a turn with no model to run on because every account that can chat is switched off in Arc ("Use in
 * Arc"), not merely used only when picked. Same card as `noRoutableModelFailure`, with the reason the page beside it
 * gives; nothing is asked, so nobody is billed.
 */
export function allOffInArcFailure(ownMessage = false): ModelFallbackFailureError {
  const base = presentTerminalModelFailure({ attempts: [], reason: "no_usable_account" });
  return new ModelFallbackFailureError(ALL_OFF_IN_ARC_MESSAGE, {
    attempts: [],
    presentation: {
      ...base,
      noAnswer: nothingToAskCard({ reason: "all_off_in_arc" }, ownMessage),
      title: ALL_OFF_IN_ARC_TITLE,
      message: ALL_OFF_IN_ARC_MESSAGE,
      action: { label: "Review accounts", path: "/admin/accounts" },
      why: ALL_OFF_IN_ARC_MESSAGE,
      remedy: "What you can do: switch one on under Admin → Accounts & Pools.",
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
