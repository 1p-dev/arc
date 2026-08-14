/**
 * Structured error context for tool failures.
 *
 * Today a tool error is collapsed to a bare string by the time the agent (and the
 * trackers / circuit breaker / user-facing warning) see it, and each of those
 * consumers re-classifies that string with its own regex. This is the shared,
 * machine-readable shape so a failure can carry WHAT KIND of failure it is and
 * what to do about it — produced once and read everywhere.
 *
 * Phase 1 (this change) only PRODUCES the envelope (the universal tool-error
 * boundary populates it; deliberate failures may set it via `errorResult`). No
 * consumer depends on it yet — that unification (replacing the duplicated
 * classifiers) is phase 2. See planning/tools/tool-error-context-global.md.
 */

export type ToolErrorKind =
  // genuinely absent: tool/channel/feature not loaded, not registered, unknown name.
  | "missing"
  // present, but does not support THIS action/operation (use a different action/path).
  | "unsupported"
  // exists, but the requester's role/policy forbids it (load via site_admin / ask main).
  | "policy"
  // temporary: rate limit, overload, timeout, dropped connection — safe to retry.
  | "transient"
  // not configured / not connected / no provider — needs setup, not a retry.
  | "config";

export interface ToolErrorContext {
  kind: ToolErrorKind;
  /** Short, agent-facing remedy (what to do next). Optional. */
  remedy?: string;
  /** True when an immediate retry could plausibly succeed (transient failures). */
  retriable?: boolean;
}

/**
 * The narrow "Tool X not found / is not available" message shape — quote-aware,
 * no capture group. This is the canonical easyclaw home for the regex that was
 * copy-pasted into the circuit breaker (and, across the package boundary, the
 * plugin's turn-failures / tool-not-found tracker — those keep their own copy
 * because the plugin bundle cannot import easyclaw/src). Kept deliberately
 * NARROWER than `classifyToolError`'s `missing` branch (which also matches
 * "unknown channel", "not registered", …) so a consumer can opt for the strict
 * shape when it needs parity with the old behaviour. The breaker uses this as
 * its fallback when no structured `errorContext` is present.
 */
export const TOOL_NOT_FOUND_MESSAGE_REGEX =
  /\btool\s+["'`]?[A-Za-z0-9_:.-]+["'`]?\s+(?:not found|is not available)\b/i;

/**
 * Best-effort classification of a thrown tool-error MESSAGE into a kind. Deliberately
 * CONSERVATIVE: returns `undefined` when not confident, so the catch-all boundary
 * never mislabels. A tool that knows its own kind should set it explicitly via
 * `errorResult` (that wins over this). Order is most-specific first.
 */
export function classifyToolError(message: string | undefined): ToolErrorContext | undefined {
  if (!message) {
    return undefined;
  }
  const m = message.toLowerCase();

  // policy / authorization — exists but the requester can't.
  if (
    /not available to this agent|owner[- ]only|\bnot allowed\b|\bforbidden\b|permission denied|tool policy|not authori[sz]ed/.test(
      m,
    )
  ) {
    return { kind: "policy" };
  }
  // unsupported — present, but not this action/operation.
  if (
    /does not support|not supported|\bunsupported\b|\bno handler\b|unavailable for [^.]*\baction/.test(
      m,
    )
  ) {
    return { kind: "unsupported" };
  }
  // transient — temporary; retrying could work.
  if (
    /rate ?limit|overloaded|timed out|\btimeout\b|temporarily|try again|econnreset|socket hang up|connection (?:reset|closed|refused|aborted)/.test(
      m,
    )
  ) {
    return { kind: "transient", retriable: true };
  }
  // config — needs setup / not connected / no provider.
  if (
    /not configured|not connected|no provider|no credentials|\bdisabled\b|not set up|not enabled/.test(
      m,
    )
  ) {
    return { kind: "config" };
  }
  // missing — genuinely absent / unknown / not loaded.
  if (
    /not found|unknown tool|not loaded|not registered|no such|not installed|unknown channel/.test(m)
  ) {
    return { kind: "missing" };
  }
  return undefined;
}
