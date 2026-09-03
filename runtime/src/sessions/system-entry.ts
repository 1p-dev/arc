import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { truncateForModel } from "../infra/truncate-for-model.js";

/**
 * System transcript entries.
 *
 * A "system entry" is a first-class, non-conversational event recorded in line
 * with the conversation: API errors, rate/usage limits, provider overload,
 * runtime restarts, compaction, model fallback, and generic notices. It is the
 * single, typed shape every such event flows through, so the model-context
 * adapter and UI can apply their explicit policies independently.
 *
 * Storage: a system entry is persisted as a normal `role: "user"` transcript
 * message (so it joins the parentId chain via SessionManager.appendMessage and
 * needs no new record type), carrying:
 *   - `provenance.kind = "internal_system"` so readers never treat it as an
 *     end-user instruction (mirrors the inter_session provenance mechanism);
 *   - `openclawSystem: SystemEntryMeta` -- the typed metadata below.
 *
 * The stored text lives in the message content (prefixed with
 * SYSTEM_EVENT_TEXT_PREFIX). The model adapter rewrites entries as labelled
 * user-role context in transcript order. Selected keyed entries can opt into a
 * bounded model-context history while every occurrence remains durable in the
 * transcript.
 *
 * This module is pure (no IO): types, compatibility policy, and validation.
 * The writer lives in `gateway/system-entry.ts`; the reader surfaces the meta
 * under `__openclaw.kind === "system"` in `gateway/session-utils.fs.ts`; the
 * wire adapter lives in `agents/system-message-context.ts`.
 */

/**
 * The classification of a system event. `type` is the extensibility axis: a new
 * event is a new value here. Adding one should not require touching readers,
 * the renderer, or the model adapter because they use the typed metadata rather
 * than guessing from the text.
 *
 * If a new type can start an agent turn through `InputSystemEntry`, also
 * classify its tool access in `engram/runtime-policy.ts`. Work-bearing
 * callbacks need an explicit type and allowlist entry; passive notices remain
 * tool-free by default.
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
  "inline-user-turn-rejected", // inline user text exceeded the runtime byte limit
  "audio-transcript-ready", // a large uploaded audio transcript was saved for agent processing
  "transport", // econnreset / socket hang up / cloudflare html, etc.
  "run-incomplete", // run ended failed but no detailed error was captured (UI offers "continue")
  "model-fallback", // switched to a fallback model
  "model-refused", // requested model switch was rejected by the context-fit guard
  "compaction", // history compacted
  "compaction-warning", // context is approaching the platform-managed compaction trigger
  "abort", // run interrupted
  "gateway-restart", // runtime went down / came back
  "mode-change", // a conversation mode was enabled or disabled
  // A telephone caller's words on a live phone call, and the input of the turn
  // that answers them. Never a plain user message: the caller is not the
  // operator and carries no operator authority, and the typed entry is what
  // keeps the two apart in the transcript, in model context (rendered as
  // "Caller (<number>): ...", user role, never promoted to a system role) and
  // in the UI. Tool-capable in engram/runtime-policy.ts so the agent can act
  // for the caller with its ordinary role-scoped tools on a non-owner turn.
  // Data: { callId, from }; the words are the entry text.
  "caller",
  "team-chat-guidance", // hidden delivery guidance paired with an incoming teammate message
  "engram-session-context", // context and admitted work injected for an Engram turn
  // Per-turn agent context (today: a coordinator's job counters) appended to the
  // MODEL-bound message array only. Never persisted, so it never reaches the
  // transcript, the UI, or a later compaction sizing pass; it exists so volatile
  // per-turn text stays out of the cached system prompt. See
  // `agents/pi-embedded-runner/trailing-model-context.ts`. Cannot start a turn,
  // so it needs no `engram/runtime-policy.ts` tool classification.
  "agent-turn-context",
  "system-notice", // catch-all operator/system message
  "tool-guard", // a tool-failure guard stepped in (loop STOP / circuit-breaker abort / auto-load cap)
  "resource-pressure", // container memory pressure changed (resource monitor, #138)
  "disk-safeguard", // final-capacity disk latch stopped agent-owned work
  "connection-status", // an adapter/account connection changed state
  "connection-setup", // a trusted connection setup workflow requested action in its chat
  "session-input-failed", // durable automatic input was dropped after bounded retries
  "job-completion", // a delegated job finished and its originating chat should resume
  "job-cancelled", // a delegated job was cancelled and its originating chat should resume
  // A job was cancelled and its coordinator and workers must stop. Absent from
  // ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES, so a turn STARTED by this entry
  // is tool-free. That is not a guarantee the agent cannot act: cancellation
  // delivers it with steerMode "interrupt", which joins an already-running turn
  // and keeps that turn's tools. Measured on mai (2026-08-16): an interrupted
  // worker made two more tool calls, an idle coordinator made none. Treat this
  // as an instruction to stop, never as a lock -- see dev-skills/system-entry-turns.
  "job-cancelled-stop",
  "timer-callback", // a scheduled callback injected into its originating chat
  "browser-handback", // a person returned a managed browser profile to the agent
  "browser-control-request", // an operator requested input control of a visible browser
  "exec-approval", // a command approval was requested, resolved or completed
  // A Vault access request was raised or decided. The requested entry is
  // passive; the decision is delivered back into the requesting chat so the
  // agent can retry the operation the missing grant blocked, which is why it
  // is listed in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.
  "vault-approval",
  "exec-event", // a background command changed state and its originating chat should resume
  "notification-event", // a device notification changed and its originating chat should resume
  "cli-watchdog", // a CLI-backed run stalled and its originating chat should recover
  "acp-progress", // an ACP child emitted progress or completed and its parent chat should resume
  "tool-call-recovery", // retry a provider-rejected malformed tool call through a fresh turn
  "prepared-agent-attachment", // bounded untrusted source staged for a prepared worker turn
  "prepared-agent-task", // trusted bounded instructions that start a prepared worker turn
  "prepared-agent-result", // completed hidden worker result resumes the originating chat
  "onboarding-kickoff", // start or recover the fixed first-run onboarding chat
  "storage-cleanup-requested", // the operator asked, from Resources, for a guided storage cleanup
] as const;

export type SystemEntryType = (typeof SYSTEM_ENTRY_TYPE_VALUES)[number];

export const SYSTEM_SEVERITY_VALUES = ["info", "warn", "error"] as const;
export type SystemSeverity = (typeof SYSTEM_SEVERITY_VALUES)[number];

/**
 * A typed system entry used as the input for an internal agent turn. The
 * idempotency key is required at this boundary so a repeated internal request
 * can be discarded before it reaches the provider.
 */
export type InputSystemEntry = {
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey: string;
};

/**
 * The typed metadata stored on a system entry under `message.openclawSystem`
 * and surfaced on read under `message.__openclaw.system`.
 */
export type SystemEntryMeta = {
  type: SystemEntryType;
  severity: SystemSeverity;
  /**
   * Legacy forwarding flag retained for transcript and plugin compatibility.
   * It never suppresses an entry, including old records that stored this as
   * false. The model adapter may separately roll up superseded keyed entries.
   */
  forwardToModel: boolean;
  /**
   * Grouping key for related events (e.g. "anthropic:rate-limit"). This does not
   * activate model-context rollup by itself; `modelContextLimit` is the opt-in.
   */
  rollupKey?: string;
  /**
   * Maximum number of entries with this `rollupKey` to include in model context.
   * The durable transcript is never rewritten. Must be a positive safe integer.
   */
  modelContextLimit?: number;
  /**
   * Open key-value store for miscellaneous per-event context: provider, model,
   * httpStatus, retryAfter, rawError, fallbackTo, counts, etc. Deliberately
   * untyped so new facts never require a schema change. Keep it
   * JSON-serializable and modest in size -- it lands in the transcript.
   */
  data?: Record<string, unknown>;
};

/** Compatibility shape for callers of the former per-type forwarding policy. */
export type SystemForwardingPolicy = {
  /** The legacy per-entry flag stays true; the central adapter owns filtering. */
  forwardToModel: boolean;
};

/**
 * Compatibility API for existing callers. Per-emitter forwarding flags no
 * longer control model visibility; the central adapter applies roll-up and the
 * narrow widget-mirrored duplicate policy.
 */
export function systemForwardingPolicy(_type: SystemEntryType): SystemForwardingPolicy {
  return { forwardToModel: true };
}

/** Prefix retained in stored transcript content for compatibility and UI conversion. */
export const SYSTEM_EVENT_TEXT_PREFIX = "[system]";

/** Provenance stamped on every system entry. */
export const SYSTEM_ENTRY_PROVENANCE = { kind: "internal_system" as const };

/** Build the stored message content for a system entry: "[system] <text>". */
export function formatSystemEntryText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith(SYSTEM_EVENT_TEXT_PREFIX) ? trimmed : `${SYSTEM_EVENT_TEXT_PREFIX} ${trimmed}`;
}

export type SystemEntryAgentMessage = AgentMessage & {
  role: "user";
  content: string;
  timestamp: number;
  provenance: typeof SYSTEM_ENTRY_PROVENANCE;
  openclawSystem: SystemEntryMeta;
  idempotencyKey?: string;
};

/**
 * Build the canonical provider-legal message shape for a typed system entry.
 * A caller can append this through an existing live SessionManager without
 * opening a competing writer on the same parent chain.
 */
export function buildSystemEntryMessage(params: {
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
}): SystemEntryAgentMessage {
  const meta: SystemEntryMeta = {
    type: params.type,
    severity: params.severity ?? "info",
    forwardToModel: systemForwardingPolicy(params.type).forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.modelContextLimit !== undefined ? { modelContextLimit: params.modelContextLimit } : {}),
    ...(params.data ? { data: params.data } : {}),
  };
  return {
    role: "user",
    content: formatSystemEntryText(params.text),
    timestamp: params.now ?? Date.now(),
    provenance: SYSTEM_ENTRY_PROVENANCE,
    openclawSystem: meta,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
  } as SystemEntryAgentMessage;
}

function isSystemEntryType(value: unknown): value is SystemEntryType {
  return typeof value === "string" && (SYSTEM_ENTRY_TYPE_VALUES as readonly string[]).includes(value);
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

function normalizeModelContextLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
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
  const modelContextLimit = normalizeModelContextLimit(record.modelContextLimit);
  return {
    type: record.type,
    severity,
    // Old transcripts can contain false. Upgrade those records at read time so
    // the forwarding flag never suppresses an entry; keyed rollup is separate.
    forwardToModel: true,
    rollupKey: normalizeOptionalString(record.rollupKey),
    ...(modelContextLimit !== undefined ? { modelContextLimit } : {}),
    ...(data ? { data } : {}),
  };
}

/** Data every `caller` entry carries: which call, and the caller ID it came from. */
export type CallerEntryData = {
  callId: string;
  from?: string;
};

export const CALLER_UNKNOWN_NUMBER = "unknown number";
/** Caller ID is a phone number or a short display name; anything longer is not one. */
const CALLER_LABEL_MAX_CHARS = 64;

/**
 * How the model is told who is speaking on a phone call: "Caller (<number>)".
 * The number is caller ID relayed by the provider, so it is kept to one line
 * and bounded before it becomes a label; a withheld number reads as unknown.
 */
export function formatCallerLabel(from: string | undefined): string {
  const cleaned = (from ?? "").replace(/\s+/g, " ").trim();
  const shown = cleaned
    ? truncateForModel(cleaned, CALLER_LABEL_MAX_CHARS, { what: "caller id" })
    : CALLER_UNKNOWN_NUMBER;
  return `Caller (${shown})`;
}

/** The typed data of a `caller` entry; undefined for any other entry, or one without its call id. */
export function readCallerEntryData(meta: Pick<SystemEntryMeta, "type" | "data">): CallerEntryData | undefined {
  if (meta.type !== "caller") {
    return undefined;
  }
  const callId = normalizeOptionalString(meta.data?.callId);
  if (!callId) {
    return undefined;
  }
  const from = normalizeOptionalString(meta.data?.from);
  return from ? { callId, from } : { callId };
}
