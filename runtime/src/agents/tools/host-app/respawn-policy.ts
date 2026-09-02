/**
 * Pure crash-respawn decision for permanently-hosted apps. No I/O, no wall
 * clock -- everything (including `nowMs` and the jitter roll) comes in via the
 * input bag, so it unit-tests with no mocks. The supervisor (supervisor.ts)
 * supplies the wall clock and the jitter roll at the call site.
 * (Named that way rather than by the two builtins so the weak-randomness
 * ratchet's same-line matcher does not read this doc as an offender.)
 *
 * Policy (see types.ts for the constants):
 *  - An intentional stop never respawns.
 *  - A process that ran >= FAST_EXIT_RESET_MS "earned its keep": its rapid-crash
 *    counter resets, so a long-lived server that dies once gets a quick respawn
 *    instead of marching toward the cap.
 *  - Only rapid (<FAST_EXIT_RESET_MS) crashes accumulate. Once more than
 *    `maxRetries` rapid crashes land inside `windowMs`, we give up and the
 *    supervisor marks the site "failed" until heal / an explicit restart.
 *  - Backoff is exponential with jitter, capped at BACKOFF.maxMs.
 */

import { type AppRespawnPolicy, BACKOFF, FAST_EXIT_RESET_MS } from "./types.js";

export interface RespawnInput {
  /** Exit code, or null when the process died from a signal. */
  exitCode: number | null;
  /** Signal that killed the process, or null. */
  exitSignal: string | null;
  /** Operator stop / gateway shutdown -> do not respawn. */
  intentionalStop: boolean;
  /** When the process was (re)started, ms epoch. */
  startedAtMs: number;
  /** Now, ms epoch (injected for purity). */
  nowMs: number;
  /** Rapid crashes already counted in the current window. */
  restartsInWindow: number;
  /** When the current crash-counting window opened, ms epoch. */
  windowStartedAtMs: number;
  policy: AppRespawnPolicy;
  /** Jitter roll in [0,1). Injected for determinism; supervisor passes Math.random(). Default 0.5 = no jitter. */
  jitterRoll?: number;
}

export interface RespawnDecision {
  action: "respawn" | "give-up" | "stopped";
  /** Delay before respawning, ms (0 for non-respawn outcomes). */
  delayMs: number;
  /** Counter to persist back onto appState. */
  restartsInWindow: number;
  /** Window start to persist back onto appState. */
  windowStartedAtMs: number;
}

export function decideRespawn(input: RespawnInput): RespawnDecision {
  if (input.intentionalStop) {
    return {
      action: "stopped",
      delayMs: 0,
      restartsInWindow: input.restartsInWindow,
      windowStartedAtMs: input.windowStartedAtMs,
    };
  }

  const { nowMs, startedAtMs, policy } = input;
  const ranMs = Math.max(0, nowMs - startedAtMs);

  let windowStartedAtMs = input.windowStartedAtMs;
  let restartsInWindow = input.restartsInWindow;

  // Window rollover: a fresh window once the old one elapsed.
  if (nowMs - windowStartedAtMs > policy.windowMs) {
    windowStartedAtMs = nowMs;
    restartsInWindow = 0;
  }

  // Fast-exit guard: ran long enough to be a healthy process that happened to
  // die -> reset the rapid-crash counter and window.
  if (ranMs >= FAST_EXIT_RESET_MS) {
    windowStartedAtMs = nowMs;
    restartsInWindow = 0;
  }

  // Count this crash.
  const nextCount = restartsInWindow + 1;
  if (nextCount > policy.maxRetries) {
    return { action: "give-up", delayMs: 0, restartsInWindow: nextCount, windowStartedAtMs };
  }

  // Exponential backoff with bounded jitter, keyed on the 0-based attempt index.
  const attempt = nextCount - 1;
  const raw = Math.min(BACKOFF.maxMs, BACKOFF.initialMs * Math.pow(BACKOFF.factor, attempt));
  const roll = typeof input.jitterRoll === "number" ? input.jitterRoll : 0.5;
  const jitterFactor = 1 + (roll * 2 - 1) * BACKOFF.jitter; // [1-jitter, 1+jitter)
  const delayMs = Math.round(raw * jitterFactor);

  return { action: "respawn", delayMs, restartsInWindow: nextCount, windowStartedAtMs };
}
