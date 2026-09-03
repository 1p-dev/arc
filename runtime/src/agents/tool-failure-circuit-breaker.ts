/**
 * Run-level tool-failure circuit breaker (hard backstop).
 *
 * The inline STOP directive (agents/tools/policy/failure-loop-tracker.ts, on
 * the tool-result channel) tries to coax
 * the model out of a failing-tool loop first. But an injected message only works
 * if the model obeys it — and a wedged model may not (live incident: a
 * `sysadmin` agent called an unloaded `process` tool 440 times in a single run,
 * ignoring every injected hint, until an operator aborted by hand). This breaker
 * is the guarantee: it counts consecutive tool failures for the current run and,
 * past a hard ceiling, aborts the run.
 *
 * It observes the tool-result event stream, so unlike the per-tool loop detector
 * (which wraps registered tools) it SEES unknown-tool errors too — exactly the
 * case that bit us.
 *
 * Memory: the state lives in per-run subscribe state and is GC'd when the run
 * ends. There is no global Map and nothing accumulates across a long-lived
 * runtime's uptime.
 *
 * Lifecycle: any successful tool result resets every streak (the agent made
 * progress). A new user message / new turn starts a fresh run with fresh state.
 */

import { TOOL_NOT_FOUND_MESSAGE_REGEX } from "./tools/tool-error-context.js";
import type { ToolErrorContext } from "./tools/tool-error-context.js";

/** Consecutive `Tool X not found` / `is not available` failures before abort.
 *  Low — these are deterministically unrecoverable by retry. */
export const NOT_FOUND_ABORT_THRESHOLD = 6;

/** Consecutive IDENTICAL failures (same tool, same error) before abort. */
export const SAME_FAILURE_ABORT_THRESHOLD = 16;

/** Consecutive failures of ANY shape before abort. Catch-all for a model that
 *  "wiggles" arguments to dodge the identical-streak detector — every wiggle is
 *  still a failure, so this climbs regardless. */
export const ANY_FAILURE_ABORT_THRESHOLD = 30;

export interface ToolFailureBreakerState {
  lastFingerprint?: string;
  /** Consecutive failures with the same (tool + error) fingerprint. */
  sameStreak: number;
  /** Consecutive `not found` / `is not available` failures. */
  notFoundStreak: number;
  /** Consecutive failures of any shape. */
  anyStreak: number;
  /** Latched once an abort has been requested, so we fire exactly once. */
  aborted: boolean;
}

export function createToolFailureBreakerState(): ToolFailureBreakerState {
  return { sameStreak: 0, notFoundStreak: 0, anyStreak: 0, aborted: false };
}

export interface ToolFailureBreakerInput {
  isError: boolean;
  toolName: string;
  errorMessage?: string;
  /** Structured failure kind, when the producer attached one. When present it is
   *  authoritative for the not-found decision (kind "missing"); when absent we
   *  fall back to matching the message shape. */
  errorContext?: ToolErrorContext;
}

export type ToolFailureBreakerDecision =
  | { abort: false }
  | { abort: true; kind: "unknown_tool" | "repeated_failure" | "thrash"; reason: string };

/** djb2 — tiny, dependency-free; just to dedupe error strings into a key. */
function hashShort(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(36);
}

/**
 * Update the per-run breaker with one tool result and decide whether to abort.
 * Returns `{ abort: true, ... }` exactly once (the decision is latched), so the
 * caller can fire the abort a single time.
 */
export function recordToolFailureForAbort(
  state: ToolFailureBreakerState,
  input: ToolFailureBreakerInput,
): ToolFailureBreakerDecision {
  // Success = progress: forget everything.
  if (!input.isError) {
    state.lastFingerprint = undefined;
    state.sameStreak = 0;
    state.notFoundStreak = 0;
    state.anyStreak = 0;
    state.aborted = false;
    return { abort: false };
  }

  const toolName = (input.toolName || "tool").trim() || "tool";
  const errorMessage = input.errorMessage ?? "";
  // The fast not-found abort (threshold 6) is for a genuine unknown-TOOL loop —
  // "Tool X not found / is not available" — which classifyToolError's "missing"
  // kind is too COARSE to stand in for: it also covers "Session/Skill/Agent not
  // found", "no such file" (ENOENT), and "channel not loaded", all recoverable
  // exploration errors that belong on the slower generic streak (threshold 30).
  // So the structured kind can only SUPPRESS a not-found (a tool that sets a
  // non-"missing" kind on a not-found-shaped message opts out); the narrow
  // message shape stays the gate that PROMOTES to the fast path. When no
  // envelope is attached, behaviour is the byte-identical regex as before.
  const matchesNotFoundShape = TOOL_NOT_FOUND_MESSAGE_REGEX.test(errorMessage);
  const isNotFound = input.errorContext
    ? input.errorContext.kind === "missing" && matchesNotFoundShape
    : matchesNotFoundShape;

  state.anyStreak += 1;
  state.notFoundStreak = isNotFound ? state.notFoundStreak + 1 : 0;

  const fingerprint = isNotFound ? `nf:${toolName}` : `err:${toolName}:${hashShort(errorMessage.slice(0, 400))}`;
  if (fingerprint === state.lastFingerprint) {
    state.sameStreak += 1;
  } else {
    state.lastFingerprint = fingerprint;
    state.sameStreak = 1;
  }

  // Already fired for this loop — stay latched until a success resets us.
  if (state.aborted) {
    return { abort: false };
  }

  if (state.notFoundStreak >= NOT_FOUND_ABORT_THRESHOLD) {
    state.aborted = true;
    return {
      abort: true,
      kind: "unknown_tool",
      reason: `tool "${toolName}" not found ${state.notFoundStreak}x in a row (run aborted to stop a runaway loop)`,
    };
  }
  if (state.sameStreak >= SAME_FAILURE_ABORT_THRESHOLD) {
    state.aborted = true;
    return {
      abort: true,
      kind: "repeated_failure",
      reason: `tool "${toolName}" failed with the same error ${state.sameStreak}x in a row (run aborted)`,
    };
  }
  if (state.anyStreak >= ANY_FAILURE_ABORT_THRESHOLD) {
    state.aborted = true;
    return {
      abort: true,
      kind: "thrash",
      reason: `${state.anyStreak} consecutive tool failures with no successful call (run aborted)`,
    };
  }

  return { abort: false };
}
