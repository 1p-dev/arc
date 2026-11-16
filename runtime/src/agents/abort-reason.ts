/**
 * Structured abort reasons.
 *
 * Why this exists: when a run is aborted, the cause is thrown away. The Anthropic
 * SDK surfaces a bare `APIUserAbortError` ("Request was aborted.") that we
 * persist verbatim, and the runtime writes a hardcoded "[Response interrupted by
 * user]" notice even when the abort was *not* the user. The result: the chat UI
 * shows opaque "Request was aborted." text and we cannot tell a user Stop from a
 * timeout, a superseded run, a sessions_yield, or a dropped connection.
 *
 * This module gives every abort a structured reason so we can (a) show the user
 * a meaningful one-liner, (b) always fall back to "unknown" instead of a raw
 * provider string, and (c) log a consistent diagnostic line at every abort site.
 *
 * Design: `makeAbortReason()` produces an Error carrier so that
 * `AbortController.abort(makeAbortReason(...))` sets `signal.reason` to a value
 * the embedded runner already reads back (`getAbortReason(signal)`), keeping the
 * existing timeout/abort heuristics working. `readAbortReason()` recovers the
 * reason from a signal/error/cause chain (or the legacy string/`TimeoutError`
 * shapes already in the codebase) and defaults to "unknown".
 *
 * Pure except for the small log helper; easy to unit-test and reuse.
 */

export type AbortReason =
  | "user_stop" // user clicked Stop (chat.abort RPC)
  | "stop_command" // user sent a /stop style text command
  | "manager_stop" // a session above it stopped it (subagent kill, branch stop)
  | "superseded" // a newer message/run replaced this one
  | "request_timeout" // the per-run wall-clock timeout fired
  | "candidate_timeout" // a non-primary fallback model was bounded (#43)
  | "sessions_yield" // run paused to handle another task (sessions_yield)
  | "compaction_timeout" // timed out while compacting history
  | "connection_lost" // transport/socket dropped
  | "disk_safeguard" // final-capacity disk latch stopped agent-owned work
  | "engram_safety" // Engram coordinator stopped all runs after a suspicious failure
  | "voice_call_ended" // a live call ended while its prime turn still ran
  | "unknown"; // anything we did not tag

/** Every reason, for the UI's copy of the descriptions to be pinned against. */
export const ABORT_REASONS: readonly AbortReason[] = [
  "user_stop",
  "stop_command",
  "manager_stop",
  "superseded",
  "request_timeout",
  "candidate_timeout",
  "sessions_yield",
  "compaction_timeout",
  "connection_lost",
  "disk_safeguard",
  "engram_safety",
  "voice_call_ended",
  "unknown",
];

const KNOWN_REASONS: ReadonlySet<string> = new Set(ABORT_REASONS);

/** Reasons that should be treated as a timeout by the SDK/failover heuristics. */
const TIMEOUT_REASONS: ReadonlySet<AbortReason> = new Set<AbortReason>([
  "request_timeout",
  "candidate_timeout",
  "compaction_timeout",
]);

/** Error carrier set as `signal.reason` so downstream readers recover the reason. */
export interface AbortReasonError extends Error {
  abortReason: AbortReason;
  abortDetail?: string;
}

/**
 * Was the run stopped by someone, not timed out: the operator's Stop or /stop,
 * or a manager above it. Such an end is recorded as a stop on the session's row
 * and its run, never as a timeout (arc runs 1 and 5).
 */
export function isStopAbortReason(reason: AbortReason): boolean {
  return reason === "user_stop" || reason === "stop_command" || reason === "manager_stop";
}

/**
 * The operator's own stop: the Stop button or a /stop command in the chat. The
 * one place that says which reasons are a person's; the Jobs release and the
 * operator-engagement read share it. Takes any string, as a stored reason is.
 */
export function isOperatorStopAbortReason(reason: string): boolean {
  return reason === "user_stop" || reason === "stop_command";
}

export function isAbortReason(value: unknown): value is AbortReason {
  return typeof value === "string" && KNOWN_REASONS.has(value);
}

/**
 * Build an abort carrier to pass to `AbortController.abort(...)`. The carrier is
 * an Error so that `name` ("AbortError" / "TimeoutError") keeps the existing
 * `isTimeoutError` and SDK behaviours intact, while `abortReason` carries the
 * structured cause for diagnostics + UI.
 */
export function makeAbortReason(reason: AbortReason, detail?: string): AbortReasonError {
  const err = new Error(detail ? `aborted: ${reason} (${detail})` : `aborted: ${reason}`) as AbortReasonError;
  err.name = TIMEOUT_REASONS.has(reason) ? "TimeoutError" : "AbortError";
  err.abortReason = reason;
  if (detail) {
    err.abortDetail = detail;
  }
  return err;
}

/**
 * Recover a structured reason from a signal.reason / error / cause chain, the
 * legacy `"sessions_yield"` string, or a `TimeoutError`. Returns "unknown" when
 * nothing matches so the surface always has a definite value to show/log.
 */
export function readAbortReason(input: unknown, depth = 0): AbortReason {
  if (depth > 6 || input === null || input === undefined) {
    return "unknown";
  }

  // Direct structured string (e.g. signal.reason === "sessions_yield") or the
  // carrier's "aborted: <reason>" message form.
  if (typeof input === "string") {
    if (isAbortReason(input)) {
      return input;
    }
    const tagged = input.match(/^aborted:\s*([a-z_]+)/i);
    if (tagged && isAbortReason(tagged[1])) {
      return tagged[1];
    }
    return "unknown";
  }

  if (typeof input !== "object") {
    return "unknown";
  }

  const obj = input as {
    abortReason?: unknown;
    name?: unknown;
    message?: unknown;
    reason?: unknown;
    cause?: unknown;
  };

  if (isAbortReason(obj.abortReason)) {
    return obj.abortReason;
  }

  // A bare TimeoutError (e.g. makeTimeoutAbortReason) maps to request_timeout.
  if (obj.name === "TimeoutError") {
    return "request_timeout";
  }

  // Walk the nested reason/cause chain (AbortError { cause } / { reason }).
  const nestedReason = obj.reason !== undefined ? readAbortReason(obj.reason, depth + 1) : "unknown";
  if (nestedReason !== "unknown") {
    return nestedReason;
  }
  const nestedCause = obj.cause !== undefined ? readAbortReason(obj.cause, depth + 1) : "unknown";
  if (nestedCause !== "unknown") {
    return nestedCause;
  }

  // Last resort: sniff a message for transport-drop / timeout signals so a
  // connection failure does not collapse into a bare "unknown".
  if (typeof obj.message === "string") {
    const lower = obj.message.toLowerCase();
    if (/\beconnreset\b|\beconnaborted\b|socket hang up|connection (?:reset|aborted|closed)|terminated/.test(lower)) {
      return "connection_lost";
    }
    if (/timed out|timeout|deadline exceeded/.test(lower)) {
      return "request_timeout";
    }
  }

  return "unknown";
}

/** Short, user-facing one-liner for a reason. Always returns a definite string. */
export function describeAbortReason(reason: AbortReason): string {
  switch (reason) {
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

/** Consistent key=value fields for log lines at every abort site. */
export function abortLogFields(
  reason: AbortReason,
  ctx?: {
    runId?: string;
    sessionId?: string;
    sessionKey?: string;
    origin?: string;
    detail?: string;
  },
): string {
  const parts = [`reason=${reason}`];
  if (ctx?.origin) {
    parts.push(`origin=${ctx.origin}`);
  }
  if (ctx?.runId) {
    parts.push(`runId=${ctx.runId}`);
  }
  if (ctx?.sessionId) {
    parts.push(`sessionId=${ctx.sessionId}`);
  }
  if (ctx?.sessionKey) {
    parts.push(`sessionKey=${ctx.sessionKey}`);
  }
  if (ctx?.detail) {
    parts.push(`detail=${ctx.detail}`);
  }
  return parts.join(" ");
}
