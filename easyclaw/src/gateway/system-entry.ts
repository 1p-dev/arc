import path from "node:path";
import fs from "node:fs";
import { resolveSessionFilePath } from "../config/sessions.js";
import {
  formatSystemEntryText,
  type SystemEntryMeta,
  type SystemEntryType,
  type SystemSeverity,
  systemForwardingPolicy,
} from "../sessions/system-entry.js";
import { appendInjectedUserMessageToTranscript } from "./server-methods/chat-transcript-inject.js";
import { loadSessionEntry } from "./session-utils.js";

/** Provenance stamped on system entries so readers never treat them as end-user input. */
const SYSTEM_ENTRY_PROVENANCE = { kind: "internal_system" as const };

/** True if the transcript already contains a message with this idempotency key. */
function transcriptHasIdempotencyKey(transcriptPath: string, idempotencyKey: string): boolean {
  try {
    const lines = fs.readFileSync(transcriptPath, "utf-8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const parsed = JSON.parse(line) as { message?: { idempotencyKey?: unknown } };
      if (parsed?.message?.idempotencyKey === idempotencyKey) {
        return true;
      }
    }
  } catch {
    // unreadable transcript -> treat as not-present (best effort)
  }
  return false;
}

export type AppendSystemEntryResult = {
  ok: boolean;
  messageId?: string;
  error?: string;
};

/**
 * Append a system entry to a session's transcript: a typed, in-line record of a
 * system event (error, limit, restart, notice). The single, canonical way to
 * write one -- every emitter (chat error path, abort, model fallback, gateway
 * restart) goes through here so the shape, provenance, and forwarding policy
 * stay consistent.
 *
 * Stored as a `role: "user"` message with `internal_system` provenance and the
 * typed `openclawSystem` metadata. Forwarded entries (per policy) reach the
 * model as ordinary user-role provenance lines in transcript order; non-
 * forwarded entries are dropped at the wire by sanitizeSessionHistory.
 *
 * No-ops (returning ok:false) when the session has no resolvable transcript on
 * disk yet -- a stray system event should not fabricate an empty conversation.
 */
export function appendSystemEntry(params: {
  sessionKey: string;
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  data?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
  /**
   * Per-entry override of the type-level forwarding policy. Use sparingly --
   * the policy table is the default answer; an override is for emitters whose
   * events share a type but differ in model relevance (e.g. a `system-notice`
   * that is purely a UI timeline record).
   */
  forwardToModel?: boolean;
}): AppendSystemEntryResult {
  const { storePath, entry } = loadSessionEntry(params.sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return { ok: false, error: "session id not resolved" };
  }

  let transcriptPath: string | null = null;
  try {
    const sessionsDir = storePath ? path.dirname(storePath) : undefined;
    transcriptPath = resolveSessionFilePath(
      sessionId,
      entry?.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
      sessionsDir ? { sessionsDir } : undefined,
    );
  } catch {
    transcriptPath = null;
  }
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return { ok: false, error: "transcript file not found" };
  }

  // Idempotency: the same error can surface more than once per run (retries, and
  // both the lifecycle and exception error paths). Skip if an entry with this key
  // is already in the transcript so a run yields a single system entry.
  if (params.idempotencyKey && transcriptHasIdempotencyKey(transcriptPath, params.idempotencyKey)) {
    return { ok: true };
  }

  const meta: SystemEntryMeta = {
    type: params.type,
    severity: params.severity ?? "info",
    forwardToModel: params.forwardToModel ?? systemForwardingPolicy(params.type).forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.data ? { data: params.data } : {}),
  };

  return appendInjectedUserMessageToTranscript({
    transcriptPath,
    message: formatSystemEntryText(params.text),
    provenance: SYSTEM_ENTRY_PROVENANCE,
    system: meta,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });
}
