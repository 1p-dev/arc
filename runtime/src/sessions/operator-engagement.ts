// Operator engagement detection.
//
// "Engaged" means: a real human posted a message into this session's
// transcript recently. Used by the orchestrator's recovery paths and
// the silent-exit reminder to back off while the operator is driving a
// worker session directly.
//
// Signal source: session_index.lastExternalUserAt. Runtime operator-ingress
// paths record it directly for typed external_user turns; inter-session and
// internal-system deliveries never touch it. Engagement checks are therefore
// O(1) exact-session lookups and never scan a transcript. The older text-prefix
// helpers remain only as delivery guards for legacy synthetic injection sites.
//
// Why a timestamp rather than a stored boolean: the operator's signal of
// engagement is the act of typing into the worker session. The index records
// when that happened and callers derive the current boolean from the sliding
// window. Failure modes are fail-open (returning false on any error -> the gate
// doesn't block normal recovery).
//
// The UI side (team-panel "Talk to worker" button) is purely cosmetic:
// it gates the input field but the engagement signal lands when the
// operator's message reaches the normal persistence path. So a malformed UI or
// stale browser state never desynchronises from the backend's view.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { easyStatePath as statePath, resolveEasyStateDir as getStateDir } from "../canon/paths.js";
import { sessionIndexGetLastExternalUserAt } from "../chat-catalog/session-index.js";
import { SessionStore } from "../config/sessions.js";
import { textFromUnknown } from "../shared/unknown-text.js";

/**
 * Legacy list of prefixes that mark a user-role entry as a synthetic server
 * injection. Engagement no longer depends on these strings; it depends on
 * typed provenance. The list remains for delivery-site format guards.
 *
 * Maintenance rule: legacy server-injected user-role messages should reuse one
 * of these prefixes or add their marker here. New message paths must also carry
 * typed provenance, which is the authoritative classification.
 */
export const SYNTHETIC_USER_MESSAGE_PREFIXES: readonly string[] = [
  "[Job complete]", // orchestrator.ts completion nudges
  "[[oc:tools-loaded]]", // tools_load auto-bump continuation
  "[[oc:silent-exit-reminder]]", // silent-exit-reminder hook
  "[[oc:worker-task-init]]", // task_spawn_worker boot header
  "[[oc:task-event]]", // task_complete/fail/drop wake nudge
  "[[e:job-needs-input]]", // coordinator asking the operator a question
  "[[oc:hidden-kickoff]]", // Legacy/UI hidden kickoff; ui/src/lib/hiddenKickoff.ts
  // Add new prefixes here when new self-injections land.
];

/**
 * Does this text use one of the legacy server-injection markers?
 */
export function isSyntheticUserMessage(text: string): boolean {
  const trimmed = text.trim();
  for (const prefix of SYNTHETIC_USER_MESSAGE_PREFIXES) {
    if (trimmed.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Legacy deliver-site guard. Logs rather than throwing so a missed marker does
 * not break delivery. Engagement remains safe because it uses provenance.
 */
export function assertSyntheticUserMessagePrefix(text: string, source: string): void {
  if (!isSyntheticUserMessage(text)) {
    console.warn(
      `[operator-engagement] synthetic message from ${source} does not start with a known legacy prefix. Add the prefix to SYNTHETIC_USER_MESSAGE_PREFIXES in operator-engagement.ts. First 80 chars: ${text.slice(0, 80)}`,
    );
  }
}

/**
 * Default engagement window. An operator who hasn't posted within this
 * window is treated as no longer driving. Sliding (each new message
 * resets the clock), so a back-and-forth conversation keeps the
 * window fresh for as long as the operator keeps typing.
 */
export const ENGAGEMENT_WINDOW_MS = 10 * 60_000;

function resolveTranscriptPathForSession(sessionKey: string): string | null {
  // sessionKey shape: "agent:<agentId>:..." or bare "<agentId>"
  const m = sessionKey.match(/^agent:([^:]+)/);
  const agentId = m ? m[1] : sessionKey.includes(":") ? null : sessionKey;
  if (!agentId) {
    return null;
  }
  const sessionsDir = statePath("agents", agentId, "sessions");
  const storePath = join(sessionsDir, "sessions.json");
  try {
    const entry = SessionStore.get(storePath, sessionKey) as { sessionFile?: string; sessionId?: string } | undefined;
    if (!entry) {
      return null;
    }
    const sessionFile =
      entry.sessionFile ?? (entry.sessionId ? join(sessionsDir, `${entry.sessionId}.jsonl`) : undefined);
    if (!sessionFile) {
      return null;
    }
    return isAbsolute(sessionFile) ? sessionFile : join(getStateDir(), sessionFile);
  } catch {
    return null;
  }
}

function messageFromTranscriptLine(
  parsed: unknown,
): { role?: unknown; content?: unknown; timestamp?: unknown; createdAt?: unknown } | null {
  if (!parsed || typeof parsed !== "object") {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.message;
  if (nested && typeof nested === "object") {
    return nested as { role?: unknown; content?: unknown; timestamp?: unknown; createdAt?: unknown };
  }
  return record as { role?: unknown; content?: unknown; timestamp?: unknown; createdAt?: unknown };
}

function timestampMsFromTranscriptLine(
  parsed: unknown,
  msg?: { timestamp?: unknown; createdAt?: unknown } | null,
): number | null {
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const ts = msg?.timestamp ?? msg?.createdAt ?? record.timestamp ?? record.createdAt;
  const tsMs = typeof ts === "number" ? ts : ts ? new Date(textFromUnknown(ts)).getTime() : NaN;
  return Number.isNaN(tsMs) ? null : tsMs;
}

function isAbortTranscriptLine(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") {
    return false;
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === "custom" && record.customType === "openclaw:prompt-error") {
    const data = record.data;
    if (!data || typeof data !== "object") {
      return false;
    }
    const fields = data as Record<string, unknown>;
    if (fields.error !== "aborted") {
      return false;
    }
    // "aborted" alone does not say who. A runtime takedown writes the same
    // word as the operator pressing stop, and reading it as the operator made
    // a deploy restart pause an orchestrated job with "Operator interrupted
    // task X" against someone who did nothing (#547).
    //
    // `abortReason` attributes it positively, from the vocabulary in
    // runtime's abort-reason module. Only the two operator reasons count.
    // Anything else -- a takedown, a timeout, a superseded run, or an honest
    // "unknown" -- is not the operator's, and an older record with no
    // abortReason keeps the previous meaning so nothing reclassifies
    // retroactively.
    const abortReason = fields.abortReason;
    if (typeof abortReason === "string") {
      return abortReason === "user_stop" || abortReason === "stop_command";
    }
    return true;
  }
  const msg = messageFromTranscriptLine(parsed);
  if (!msg || msg.role !== "toolResult") {
    return false;
  }
  const content = msg.content;
  if (!Array.isArray(content)) {
    return false;
  }
  return content.some(
    (part) =>
      part &&
      typeof part === "object" &&
      typeof (part as { text?: unknown }).text === "string" &&
      /\bAborted\b/.test((part as { text: string }).text),
  );
}

interface CachedScan {
  mtimeMs: number;
  size: number;
  lastAbortMs: number | null;
}

const SCAN_CACHE: Map<string, CachedScan> = ((globalThis as Record<string, unknown>).__g1_operatorEngagementCache ??=
  new Map<string, CachedScan>()) as Map<string, CachedScan>;

/**
 * Timestamp (ms) of the most recent indexed external-user turn in the exact
 * session, or null if none. This is a primary-key point lookup and never reads
 * the transcript.
 *
 * Fail-open: missing or invalid index data returns null. Existing sessions are
 * not backfilled by scanning history; their next real operator turn seeds the
 * field through the normal message-index write.
 */
export function lastOperatorMessageMs(sessionKey: string): number | null {
  if (!sessionKey) {
    return null;
  }
  const value = sessionIndexGetLastExternalUserAt(sessionKey);
  if (!value) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function lastAbortMs(sessionKey: string): number | null {
  return scanLastAbort(sessionKey);
}

const ABORT_SCAN_TAIL_BYTES = 1024 * 1024;

function readTranscriptTail(transcriptPath: string, size: number): string {
  const length = Math.min(size, ABORT_SCAN_TAIL_BYTES);
  if (length <= 0) {
    return "";
  }
  const offset = Math.max(0, size - length);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(transcriptPath, "r");
  try {
    const bytesRead = readSync(fd, buffer, 0, length, offset);
    let raw = buffer.toString("utf8", 0, bytesRead);
    if (offset > 0) {
      const firstNewline = raw.indexOf("\n");
      raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
    }
    return raw;
  } finally {
    closeSync(fd);
  }
}

/** Bounded legacy interruption lookup; never reads more than the final 1 MiB. */
function scanLastAbort(sessionKey: string): number | null {
  if (!sessionKey) {
    return null;
  }
  const transcriptPath = resolveTranscriptPathForSession(sessionKey);
  if (!transcriptPath) {
    return null;
  }

  let stats;
  try {
    stats = statSync(transcriptPath);
  } catch {
    return null;
  }

  const cached = SCAN_CACHE.get(transcriptPath);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.lastAbortMs;
  }

  let raw: string;
  try {
    raw = readTranscriptTail(transcriptPath, stats.size);
  } catch {
    return null;
  }

  const lines = raw.split("\n");
  let latestAbort: number | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isAbortTranscriptLine(parsed)) {
      latestAbort = timestampMsFromTranscriptLine(parsed);
      break;
    }
  }

  SCAN_CACHE.set(transcriptPath, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    lastAbortMs: latestAbort,
  });
  return latestAbort;
}

/**
 * Is the operator actively driving this session? True when an indexed external
 * user turn has landed within `windowMs`. Defaults to
 * {@link ENGAGEMENT_WINDOW_MS}. Each fresh external user turn extends the
 * sliding window.
 */
export function isOperatorEngaged(sessionKey: string, windowMs: number = ENGAGEMENT_WINDOW_MS): boolean {
  const latest = lastOperatorMessageMs(sessionKey);
  if (latest === null) {
    return false;
  }
  return Date.now() - latest < windowMs;
}

export function wasSessionInterruptedByOperator(sessionKey: string): boolean {
  const latestAbort = lastAbortMs(sessionKey);
  if (latestAbort === null) {
    return false;
  }
  const latestOperator = lastOperatorMessageMs(sessionKey);
  return latestOperator === null || latestAbort >= latestOperator;
}
