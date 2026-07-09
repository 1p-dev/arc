/**
 * System transcript entries.
 *
 * A "system entry" is a first-class, non-conversational event recorded in line
 * with the conversation: API errors, rate/usage limits, provider overload,
 * gateway restarts, compaction, model fallback, and generic notices. It is the
 * single, typed shape every such event flows through, so the UI can render it
 * as its own thing and the model can (optionally) reason about it.
 *
 * Storage: a system entry is persisted as a normal `role: "user"` transcript
 * message (so it joins the parentId chain via SessionManager.appendMessage and
 * needs no new record type), carrying:
 *   - `provenance.kind = "internal_system"` so readers never treat it as an
 *     end-user instruction (mirrors the inter_session provenance mechanism);
 *   - `openclawSystem: SystemEntryMeta` -- the typed metadata below.
 *
 * The human-facing text lives in the message content (prefixed with
 * SYSTEM_EVENT_TEXT_PREFIX). The model sees forwarded entries as ordinary
 * user-role provenance lines, in transcript order, as they happened.
 *
 * This module is pure (no IO): types, the forwarding policy, and validation.
 * The writer lives in `gateway/system-entry.ts`; the reader surfaces the meta
 * under `__openclaw.kind === "system"` in `gateway/session-utils.fs.ts`; the
 * wire filter lives in `agents/pi-embedded-runner/google.ts`.
 */

/**
 * The classification of a system event. `type` is the extensibility axis: a new
 * event is a new value here plus (optionally) a row in SYSTEM_FORWARDING_POLICY.
 * Adding a value should not require touching readers, the renderer, or the wire
 * filter -- they switch on the typed field, not on guesses.
 */
export const SYSTEM_ENTRY_TYPE_VALUES = [
  "api-error", // generic provider/API failure not covered by a sharper type
  "rate-limit", // 429 / rate limited
  "usage-limit", // periodic usage / quota exhausted
  "overloaded", // provider temporarily overloaded (retryable)
  "billing", // out of credit / insufficient balance
  "auth", // auth / permission failure
  "timeout", // request timed out
  "context-overflow", // context window exceeded
  "transport", // econnreset / socket hang up / cloudflare html, etc.
  "run-incomplete", // run ended failed but no detailed error was captured (UI offers "continue")
  "model-fallback", // switched to a fallback model
  "compaction", // history compacted
  "abort", // run interrupted
  "gateway-restart", // gateway went down / came back
  "system-notice", // catch-all operator/system message
  "tool-guard", // a tool-failure guard stepped in (loop STOP / circuit-breaker abort / auto-load cap)
  "resource-pressure", // container memory pressure changed (resource monitor, #138)
] as const;

export type SystemEntryType = (typeof SYSTEM_ENTRY_TYPE_VALUES)[number];

export const SYSTEM_SEVERITY_VALUES = ["info", "warn", "error"] as const;
export type SystemSeverity = (typeof SYSTEM_SEVERITY_VALUES)[number];

/**
 * The typed metadata stored on a system entry under `message.openclawSystem`
 * and surfaced on read under `message.__openclaw.system`.
 */
export type SystemEntryMeta = {
  type: SystemEntryType;
  severity: SystemSeverity;
  /**
   * Whether the entry reaches the model. Derived from the type via
   * systemForwardingPolicy at write time and stored on the entry so the wire
   * filter does not need to recompute policy (and so policy changes do not
   * retroactively alter already-written history).
   */
  forwardToModel: boolean;
  /**
   * Grouping key for related events (e.g. "anthropic:rate-limit"). Recorded for
   * future aggregation; not consumed in v1.
   */
  rollupKey?: string;
  /**
   * Open key-value store for miscellaneous per-event context: provider, model,
   * httpStatus, retryAfter, rawError, fallbackTo, counts, etc. Deliberately
   * untyped so new facts never require a schema change. Keep it
   * JSON-serializable and modest in size -- it lands in the transcript.
   */
  data?: Record<string, unknown>;
};

/** The decision of how a system event of a given type is handled. */
export type SystemForwardingPolicy = {
  /** Does this entry reach the model at all. */
  forwardToModel: boolean;
};

/**
 * Per-type forwarding policy. v1 answers a single question (does the model see
 * it). The return is an object, not a bare boolean, so the policy can grow
 * (e.g. an `onCompaction` disposition, severity gating) without changing call
 * sites. Defaults below; types not listed forward to the model.
 */
const SYSTEM_FORWARDING_POLICY: Partial<Record<SystemEntryType, SystemForwardingPolicy>> = {
  // Compaction already handles the overflow path; the inline notice is UI-only.
  "context-overflow": { forwardToModel: false },
  // A detail-less "the run didn't finish" notice carries nothing the model can
  // act on; it's a UI affordance (offer the user a "continue"). Don't forward it.
  "run-incomplete": { forwardToModel: false },
  // The model already learns about pressure through its per-turn system-prompt
  // section (system-prompt.ts); the transcript card is for the human timeline.
  "resource-pressure": { forwardToModel: false },
};

export function systemForwardingPolicy(type: SystemEntryType): SystemForwardingPolicy {
  return SYSTEM_FORWARDING_POLICY[type] ?? { forwardToModel: true };
}

/** Prefix on the human-facing message content so the model reads it as a system annotation. */
export const SYSTEM_EVENT_TEXT_PREFIX = "[system]";

/** Build the stored message content for a system entry: "[system] <text>". */
export function formatSystemEntryText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith(SYSTEM_EVENT_TEXT_PREFIX)
    ? trimmed
    : `${SYSTEM_EVENT_TEXT_PREFIX} ${trimmed}`;
}

function isSystemEntryType(value: unknown): value is SystemEntryType {
  return (
    typeof value === "string" && (SYSTEM_ENTRY_TYPE_VALUES as readonly string[]).includes(value)
  );
}

function isSystemSeverity(value: unknown): value is SystemSeverity {
  return typeof value === "string" && (SYSTEM_SEVERITY_VALUES as readonly string[]).includes(value);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Validate and normalize a raw `openclawSystem` value read off a transcript
 * message. Returns undefined if it is not a well-formed system entry, so an
 * unrecognized or malformed value is simply ignored (treated as a normal
 * message) rather than crashing a reader. Mirrors normalizeInputProvenance.
 */
export function normalizeSystemEntryMeta(value: unknown): SystemEntryMeta | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (!isSystemEntryType(record.type)) {
    return undefined;
  }
  const severity = isSystemSeverity(record.severity) ? record.severity : "info";
  const data =
    record.data && typeof record.data === "object" && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : undefined;
  return {
    type: record.type,
    severity,
    // Default to the policy when absent (e.g. an entry written before the field
    // existed), so the wire filter has a definite answer.
    forwardToModel:
      typeof record.forwardToModel === "boolean"
        ? record.forwardToModel
        : systemForwardingPolicy(record.type).forwardToModel,
    rollupKey: normalizeOptionalString(record.rollupKey),
    ...(data ? { data } : {}),
  };
}
