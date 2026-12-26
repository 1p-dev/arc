import { isAuthCooldownBypassedProvider } from "../../canon/availability.js";
import { isCooldownWorthyRateLimitClassification } from "../cooldown/failure-signal.js";
import { parseRouterRetryAfterSeconds } from "../cooldown/router-model-cooldown.js";
import { classifyFailoverReason } from "../pi-embedded-helpers/errors.js";
import { isOverloadWithoutLimitMessage } from "../pi-embedded-helpers/failover-matches.js";
import type { AttemptRetryBudgetCoordinator } from "./pre-content-timeout-retry-policy.js";

/**
 * When a rate-limited call may be sent again on the same account.
 *
 * Pi's `AgentSession` retries every 429 by itself, inside one attempt, before the run loop sees the failure. A genuine
 * limit leaves the account at once instead, so the run loop can move the turn to another account or model. A passing
 * throttle and an overload keep Pi's short retry. Pi retries only a turn it starts (`AgentSession.prompt`): one carried
 * on after a failure (`run/continue-agent-run.ts`) gets no retry of its own.
 */

export type RetrySettings = { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };

/** A delay in milliseconds ("try again in 344ms"), which the reset parser would read as minutes. */
const MILLISECOND_DELAY_RE = /\d\s*ms\b/i;

/** All the time Pi's retries of one call wait together: the base delay, doubled for each further retry. */
export function totalRetryWaitMs(settings: RetrySettings | undefined): number {
  if (!settings || settings.enabled === false) {
    return 0;
  }
  const maxRetries = Math.max(0, Math.floor(settings.maxRetries ?? 0));
  return Math.max(0, settings.baseDelayMs ?? 0) * (2 ** maxRetries - 1);
}

function statedResetMs(message: string, retryAfterSec: number | undefined, now: number): number | undefined {
  if (retryAfterSec !== undefined) {
    return retryAfterSec * 1_000;
  }
  if (MILLISECOND_DELAY_RE.test(message)) {
    return undefined;
  }
  const seconds = parseRouterRetryAfterSeconds(undefined, message, now);
  return seconds === undefined ? undefined : seconds * 1_000;
}

/** Whether a failed call must not be sent again on the account that refused it. */
export function stopsRetryOnLimitedAccount(params: {
  message: string;
  /** The provider's Retry-After, kept only for an account behind a router. Else the message is all there is. */
  retryAfterSec?: number;
  /** Another account or model can take the turn. */
  canMove: boolean;
  /** `totalRetryWaitMs` of the session's settings. */
  retryWaitMs: number;
  now?: number;
}): boolean {
  if (
    isOverloadWithoutLimitMessage(params.message) ||
    !isCooldownWorthyRateLimitClassification(classifyFailoverReason(params.message), params.message)
  ) {
    return false;
  }
  if (params.canMove) {
    return true;
  }
  // With nowhere to go a short limit is worth waiting out; one that outlasts every retry is not.
  const resetMs = statedResetMs(params.message, params.retryAfterSec, params.now ?? Date.now());
  return resetMs !== undefined && resetMs > params.retryWaitMs;
}

/** Whether a turn whose account reaches its limit has another account or model to go to. */
export function canLeaveLimitedAccount(params: {
  provider: string;
  profileId: string | undefined;
  /** The account is the user's own pick, which the run leaves only once the account rests. */
  pinned: boolean;
  /** Another model is queued behind this one, and a failure here goes back to the walk that asks it. */
  hasNextModel: boolean;
  candidates: readonly string[];
  tried: ReadonlySet<string>;
  isUnavailable: (profileId: string) => boolean;
}): boolean {
  if (params.hasNextModel) {
    return true;
  }
  // A limit doesn't rest an account of these providers, so a turn stays on a picked one.
  if (params.pinned && isAuthCooldownBypassedProvider(params.provider)) {
    return false;
  }
  return params.candidates.some((id) => id !== params.profileId && !params.tried.has(id) && !params.isUnavailable(id));
}

type LimitedSessionLike = {
  subscribe?: (listener: (event: { type?: string; message?: unknown }) => void) => (() => void) | void;
};

function readErrorText(message: unknown): string | undefined {
  const candidate = message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown } | undefined;
  return candidate?.role === "assistant" &&
    candidate.stopReason === "error" &&
    typeof candidate.errorMessage === "string"
    ? candidate.errorMessage
    : undefined;
}

/**
 * Stops Pi's retry for a call its account refused at a limit. Pi reports the failed message before it decides on a
 * retry, so the budget is already zero when it does; the coordinator gives it back for the next call.
 */
export function attachLimitRetryStop(
  session: LimitedSessionLike | undefined,
  params: {
    retryBudget: Pick<AttemptRetryBudgetCoordinator, "suppressPiRetryForCurrentCall">;
    canMove: boolean;
    retrySettings: RetrySettings | undefined;
    readRetryAfterSec?: () => number | undefined;
    onStop?: () => void;
  },
): () => void {
  const retryWaitMs = totalRetryWaitMs(params.retrySettings);
  const unsubscribe = session?.subscribe?.((event) => {
    const message = event.type === "message_end" ? readErrorText(event.message) : undefined;
    if (
      message === undefined ||
      !stopsRetryOnLimitedAccount({
        message,
        retryAfterSec: params.readRetryAfterSec?.(),
        canMove: params.canMove,
        retryWaitMs,
      })
    ) {
      return;
    }
    params.retryBudget.suppressPiRetryForCurrentCall();
    params.onStop?.();
  });
  return typeof unsubscribe === "function" ? unsubscribe : () => {};
}
