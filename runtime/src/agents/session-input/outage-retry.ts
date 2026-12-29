/**
 * How long a queued input waits out a model outage (T-1206).
 *
 * Every queued input used to get three attempts, 1 s and 5 s apart. On 6 Dec 2026 a router key rotation left every
 * Claude account failing for about two minutes, and teammate messages sent in that window were dropped after six
 * seconds, with nobody told. A turn whose every model failed for a reason that passes with time (a limit, an
 * overload, a refused key someone is fixing, no usable account) is now kept and tried again slowly:
 *
 * - a backoff: 5 s, 15 s, 30 s, 60 s, then every 5 minutes until the input is an hour old, then every 15;
 * - a window: no retry once the input is 24 hours old (it still gets the ordinary three attempts first).
 *
 * Any other failure (a refused conversation, a missing model, a broken payload) keeps the ordinary three attempts.
 * The reason is the terminal failure's own code, carried from the run (`agent.wait`'s `failoverReason`), never
 * read from its words.
 */

import type { AgentRunWorkKind } from "../../infra/agent-run-work.js";

/** The failover reasons that pass with time, so a queued input waits them out. */
const OUTAGE_FAILOVER_REASONS: ReadonlySet<string> = new Set([
  "rate_limit",
  "overloaded",
  "timeout",
  "auth",
  "auth_permanent",
  "no_usable_account",
  "model_unavailable_on_account",
  "unknown",
]);

export const OUTAGE_RETRY_WINDOW_MS = 24 * 60 * 60_000;
export const SHORT_OUTAGE_WAIT = { windowMs: 10 * 60_000, maxAttempts: 12 };
/** Above what the window allows with a pull forward at every debounce (24 h / 15 s = 5,760). */
export const OUTAGE_MAX_ATTEMPTS = 6_000;
/** `cooldown_until` of a row that waits out an outage: parked as for an account's reset, with no reset known. */
export const OUTAGE_WAIT_NO_RESET = 0;
const OUTAGE_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
/** A pulled-forward retry spends one of the head's attempts; at most one per this long, however many rows arrive. */
export const OUTAGE_PULL_FORWARD_DEBOUNCE_MS = 15_000;

export type OutageRetryPolicy = {
  windowMs: number;
  maxAttempts: number;
  delayMs: (attempts: number, ageMs: number) => number;
  pullForwardDebounceMs: number;
};

export const DEFAULT_OUTAGE_RETRY_POLICY: OutageRetryPolicy = {
  windowMs: OUTAGE_RETRY_WINDOW_MS,
  maxAttempts: OUTAGE_MAX_ATTEMPTS,
  delayMs: (attempts, ageMs) => OUTAGE_RETRY_DELAYS_MS[attempts - 1] ?? (ageMs < 60 * 60_000 ? 5 : 15) * 60_000,
  pullForwardDebounceMs: OUTAGE_PULL_FORWARD_DEBOUNCE_MS,
};

/** A queued turn that ran and failed, with why every model failed when that is how it ended. */
export class SessionInputTurnFailedError extends Error {
  readonly failoverReason?: string;
  /** Epoch ms when the first cooling account resets, when cooldown-only exhaustion put the session in `waiting`. */
  readonly cooldownResetAt?: number;
  /** The code of the error that ended the turn (`infra/run-error-code.ts`), read as an error's own code is. */
  readonly code?: string;

  constructor(message: string, failoverReason?: string, cooldownResetAt?: number, code?: string) {
    super(message);
    this.name = "SessionInputTurnFailedError";
    if (failoverReason) {
      this.failoverReason = failoverReason;
    }
    if (typeof cooldownResetAt === "number" && Number.isFinite(cooldownResetAt) && cooldownResetAt > 0) {
      this.cooldownResetAt = cooldownResetAt;
    }
    if (code) {
      this.code = code;
    }
  }
}

/**
 * A queued turn that failed AFTER a tool call, visible assistant output, or
 * unobservable external execution had already started: the queue must settle
 * it without repeating it and tell the person or sending agent that it stopped
 * partway.
 */
export class SessionInputTurnStoppedPartwayError extends Error {
  readonly work: AgentRunWorkKind;
  readonly senderAlreadyTold: boolean;

  constructor(message: string, work: AgentRunWorkKind, opts?: { senderAlreadyTold?: boolean }) {
    super(message);
    this.name = "SessionInputTurnStoppedPartwayError";
    this.work = work;
    this.senderAlreadyTold = opts?.senderAlreadyTold === true;
  }
}

/** True when the turn ended in a known-reset account cooldown wait (T-1210). */
export function readCooldownWaitResetAtFromError(error: unknown, now: number): number | undefined {
  if (
    error instanceof SessionInputTurnFailedError &&
    typeof error.cooldownResetAt === "number" &&
    Number.isFinite(error.cooldownResetAt) &&
    error.cooldownResetAt > now
  ) {
    return error.cooldownResetAt;
  }
  return undefined;
}

/** True when the turn failed because no model could serve it, for a reason that passes with time. */
export function isModelOutageFailure(error: unknown, shortWait?: boolean): boolean {
  return (
    error instanceof SessionInputTurnFailedError &&
    error.failoverReason !== undefined &&
    !(shortWait && error.failoverReason === "model_unavailable_on_account") &&
    OUTAGE_FAILOVER_REASONS.has(error.failoverReason)
  );
}

/**
 * When an input that failed in an outage tries again, or null when it is done trying. `attempts` counts this failure;
 * `ordinaryMaxAttempts` is what every other failure gets, which an outage never cuts short.
 */
export function outageRetryAt(params: {
  attempts: number;
  createdAt: number;
  now: number;
  ordinaryMaxAttempts: number;
  policy: OutageRetryPolicy;
}): number | null {
  const { attempts, createdAt, now, policy } = params;
  if (attempts >= policy.maxAttempts) {
    return null;
  }
  const windowEnd = createdAt + policy.windowMs;
  if (now >= windowEnd && attempts >= params.ordinaryMaxAttempts) {
    return null;
  }
  const next = now + Math.max(1, policy.delayMs(attempts, now - createdAt));
  // The last try lands on the window's end rather than past it.
  return now < windowEnd ? Math.min(next, windowEnd) : next;
}
