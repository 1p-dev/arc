import fs from "node:fs";
import path from "node:path";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { resolveSessionFilePath } from "../config/sessions.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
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

/**
 * Tail window scanned for the idempotency check. Every appendSystemEntry caller
 * uses a run-scoped key (`${runId}:system-error` / `:model-fallback` /
 * `:gateway-restart`, `tool-guard:${runId}`), so a *duplicate* of the same key
 * is always written by the same run that is retrying or double-firing -- it sits
 * within the last few entries, never a megabyte back. Scanning only the tail
 * avoids parsing a multi-MB transcript on every run failure (which, in a failure
 * loop, would otherwise be one whole-file read per failed run).
 */
const IDEMPOTENCY_TAIL_BYTES = 1024 * 1024;

/** True if the transcript already contains a message with this idempotency key.
 *  Reads only the trailing IDEMPOTENCY_TAIL_BYTES of large transcripts (whole
 *  file when smaller) -- safe because dedup only guards same-run duplicates,
 *  which are always recent. Exported for direct testing. */
export function transcriptHasIdempotencyKey(
  transcriptPath: string,
  idempotencyKey: string,
): boolean {
  try {
    let content: string;
    const size = fs.statSync(transcriptPath).size;
    if (size <= IDEMPOTENCY_TAIL_BYTES) {
      content = fs.readFileSync(transcriptPath, "utf-8");
    } else {
      const fd = fs.openSync(transcriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(IDEMPOTENCY_TAIL_BYTES);
        const bytesRead = fs.readSync(
          fd,
          buf,
          0,
          IDEMPOTENCY_TAIL_BYTES,
          size - IDEMPOTENCY_TAIL_BYTES,
        );
        content = buf.toString("utf-8", 0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      // We seeked into the middle of an entry; drop the leading partial line.
      const firstNewline = content.indexOf("\n");
      if (firstNewline >= 0) {
        content = content.slice(firstNewline + 1);
      }
    }
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      try {
        const parsed = JSON.parse(trimmed) as { message?: { idempotencyKey?: unknown } };
        if (parsed?.message?.idempotencyKey === idempotencyKey) {
          return true;
        }
      } catch {
        // A malformed/partial line is not the entry we're looking for; keep scanning.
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

export type AppendSystemEntryParams = {
  sessionKey: string;
  type: SystemEntryType;
  text: string;
  severity?: SystemSeverity;
  rollupKey?: string;
  modelContextLimit?: number;
  data?: Record<string, unknown>;
  idempotencyKey?: string;
  now?: number;
  /**
   * @deprecated System entries always reach the model. This input remains only
   * for source compatibility and is ignored.
   */
  forwardToModel?: boolean;
};

/**
 * Append a system entry to a session's transcript: a typed, in-line record of a
 * system event (error, limit, restart, notice). The single, canonical way to
 * write one -- every emitter (chat error path, abort, model fallback, gateway
 * restart) goes through here so the shape, provenance, and forwarding policy
 * stay consistent.
 *
 * Stored as a `role: "user"` message with `internal_system` provenance and the
 * typed `openclawSystem` metadata. Entries reach the model as labelled user-role
 * context in transcript order unless a keyed group explicitly opts into bounded
 * model history; UI visibility and durable storage are independent.
 *
 * No-ops (returning ok:false) when the session has no resolvable transcript on
 * disk yet -- a stray system event should not fabricate an empty conversation.
 */
export function appendSystemEntry(params: AppendSystemEntryParams): AppendSystemEntryResult {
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
    forwardToModel: systemForwardingPolicy(params.type).forwardToModel,
    ...(params.rollupKey ? { rollupKey: params.rollupKey } : {}),
    ...(params.modelContextLimit !== undefined
      ? { modelContextLimit: params.modelContextLimit }
      : {}),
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

/**
 * Queue a system entry behind any active work for the same session before
 * appending it through the canonical writer. Use this at asynchronous gateway
 * boundaries where another turn may still hold a live SessionManager. Callers
 * that already execute inside the session lane must use appendSystemEntry()
 * directly to avoid queueing behind themselves.
 */
export function appendSystemEntryInSessionLane(
  params: AppendSystemEntryParams,
): Promise<AppendSystemEntryResult> {
  return enqueueCommandInLane(resolveSessionLane(params.sessionKey), async () =>
    appendSystemEntry(params),
  );
}
