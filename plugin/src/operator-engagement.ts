// Operator engagement detection.
//
// "Engaged" means: a real human posted a message into this session's
// transcript recently. Used by the orchestrator's recovery paths and
// the silent-exit reminder to back off while the operator is driving a
// worker session directly.
//
// Signal source: the worker session's transcript file (.jsonl). We scan
// backwards looking for user-role messages, filtering out our own
// server-side injections (which carry one of the prefixes in
// `SYNTHETIC_USER_MESSAGE_PREFIXES`). The newest non-synthetic user
// message wins.
//
// Why "implicit" rather than a stored flag: the operator's signal of
// engagement is the act of typing into the worker session. No extra
// click required. The transcript is the source of truth; we derive
// engagement from it on demand. Failure modes are fail-open (returning
// false on any error -> the gate doesn't block normal recovery).
//
// The UI side (team-panel "Talk to worker" button) is purely cosmetic:
// it gates the input field but the engagement signal lands when the
// operator's message actually hits the transcript. So a malformed UI
// or stale browser state never desync from the backend's view.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";

/**
 * Whitelist of prefixes that mark a user-role transcript entry as a
 * SYNTHETIC server injection (not a real operator message). Anything
 * starting with one of these is treated as "the system talking to the
 * agent on the operator's behalf", not as engagement.
 *
 * Maintenance rule: every new server-injected user-role message must
 * either reuse one of these prefixes or add itself to this list.
 * Forgetting will cause the engagement detector to misclassify the
 * injection as a real operator message, falsely engaging the gate.
 *
 * The deliver-site assertion `assertSyntheticUserMessagePrefix` exists
 * to catch this at write time rather than waiting for a confused
 * engagement signal at read time.
 */
export const SYNTHETIC_USER_MESSAGE_PREFIXES: readonly string[] = [
  "[Job complete]",            // orchestrator.ts completion nudges
  "[[oc:tools-loaded]]",       // tools_load auto-bump continuation
  "[[oc:silent-exit-reminder]]", // silent-exit-reminder hook
  "[[oc:worker-task-init]]",   // task_spawn_worker boot header
  "[[oc:task-event]]",         // task_complete/fail/drop wake nudge
  "[[e:job-needs-input]]",     // coordinator asking the operator a question
  "[[oc:hidden-kickoff]]",     // UI hidden kickoff (onboarding etc.; ui/src/lib/hiddenKickoff.ts)
  // Add new prefixes here when new self-injections land.
];

/**
 * Does this text look like a server-side synthetic message? Used to
 * filter the transcript scan so we only count REAL operator typing.
 */
export function isSyntheticUserMessage(text: string): boolean {
  const trimmed = text.trim();
  for (const prefix of SYNTHETIC_USER_MESSAGE_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Deliver-site guard: call this before posting a synthetic user-role
 * message so we catch any new injection that forgot to use a known
 * prefix. Logs a warning rather than throwing so a missed update
 * doesn't break delivery -- but the engagement detector will then
 * misclassify it, so the log is the trail to follow.
 */
export function assertSyntheticUserMessagePrefix(text: string, source: string): void {
  if (!isSyntheticUserMessage(text)) {
    console.warn(
      `[operator-engagement] synthetic message from ${source} does not start with a known prefix; engagement detection will misfire. Add the prefix to SYNTHETIC_USER_MESSAGE_PREFIXES in operator-engagement.ts. First 80 chars: ${text.slice(0, 80)}`,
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
  const agentId = m ? m[1] : (sessionKey.includes(":") ? null : sessionKey);
  if (!agentId) return null;
  const storePath = join(homedir(), ".openclaw", "agents", agentId, "sessions", "sessions.json");
  try {
    const entry = SessionStore.get(storePath, sessionKey) as
      | { sessionFile?: string; sessionId?: string }
      | undefined;
    if (!entry) return null;
    const sessionFile = entry.sessionFile
      ?? (entry.sessionId ? join(homedir(), ".openclaw", "agents", agentId, "sessions", `${entry.sessionId}.jsonl`) : undefined);
    if (!sessionFile) return null;
    return isAbsolute(sessionFile) ? sessionFile : join(homedir(), ".openclaw", sessionFile);
  } catch {
    return null;
  }
}

function extractUserText(msg: { role?: unknown; content?: unknown }): string | null {
  if (msg.role !== "user") return null;
  const c = msg.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    let text = "";
    for (const part of c) {
      if (typeof part === "string") text += part;
      else if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        text += (part as { text: string }).text;
      }
    }
    return text;
  }
  return null;
}

function messageFromTranscriptLine(parsed: unknown): { role?: unknown; content?: unknown; timestamp?: unknown; createdAt?: unknown } | null {
  if (!parsed || typeof parsed !== "object") return null;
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
  const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  const ts = msg?.timestamp ?? msg?.createdAt ?? record.timestamp ?? record.createdAt;
  const tsMs = typeof ts === "number" ? ts : ts ? new Date(String(ts)).getTime() : NaN;
  return Number.isNaN(tsMs) ? null : tsMs;
}

function isAbortTranscriptLine(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const record = parsed as Record<string, unknown>;
  if (record.type === "custom" && record.customType === "openclaw:prompt-error") {
    const data = record.data;
    return Boolean(data && typeof data === "object" && (data as Record<string, unknown>).error === "aborted");
  }
  const msg = messageFromTranscriptLine(parsed);
  if (!msg || msg.role !== "toolResult") return false;
  const content = msg.content;
  if (!Array.isArray(content)) return false;
  return content.some((part) =>
    part &&
    typeof part === "object" &&
    typeof (part as { text?: unknown }).text === "string" &&
    /\bAborted\b/.test((part as { text: string }).text)
  );
}

interface CachedScan {
  mtimeMs: number;
  size: number;
  lastOperatorMessageMs: number | null;
  lastAbortMs: number | null;
}

const SCAN_CACHE: Map<string, CachedScan> =
  ((globalThis as Record<string, unknown>).__g1_operatorEngagementCache ??=
    new Map<string, CachedScan>()) as Map<string, CachedScan>;

/**
 * Timestamp (ms) of the most recent non-synthetic user message in the
 * session's transcript, or null if none / unreadable. Cached per
 * transcript file by mtime+size so the orchestrator's 30s tick doesn't
 * re-parse the whole file every poll on busy sessions.
 *
 * Fail-open: any error path returns null. The caller's gate then
 * treats the session as "not engaged" and falls back to default
 * recovery behaviour. We never block recovery on a scan failure.
 */
export function lastOperatorMessageMs(sessionKey: string): number | null {
  return scanSessionActivity(sessionKey).lastOperatorMessageMs;
}

export function lastAbortMs(sessionKey: string): number | null {
  return scanSessionActivity(sessionKey).lastAbortMs;
}

function scanSessionActivity(sessionKey: string): Pick<CachedScan, "lastOperatorMessageMs" | "lastAbortMs"> {
  const empty = { lastOperatorMessageMs: null, lastAbortMs: null };
  if (!sessionKey) return empty;
  const transcriptPath = resolveTranscriptPathForSession(sessionKey);
  if (!transcriptPath) return empty;

  let stats;
  try {
    stats = statSync(transcriptPath);
  } catch {
    return empty;
  }

  const cached = SCAN_CACHE.get(transcriptPath);
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return {
      lastOperatorMessageMs: cached.lastOperatorMessageMs,
      lastAbortMs: cached.lastAbortMs,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(transcriptPath, "utf-8");
  } catch {
    return empty;
  }

  const lines = raw.split("\n");
  let latestOperator: number | null = null;
  let latestAbort: number | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (latestAbort === null && isAbortTranscriptLine(parsed)) {
      latestAbort = timestampMsFromTranscriptLine(parsed);
    }
    const msg = messageFromTranscriptLine(parsed);
    if (!msg) continue;
    const text = extractUserText(msg);
    if (latestOperator === null && text !== null && !isSyntheticUserMessage(text)) {
      latestOperator = timestampMsFromTranscriptLine(parsed, msg);
    }
    if (latestOperator !== null && latestAbort !== null) break;
  }

  SCAN_CACHE.set(transcriptPath, {
    mtimeMs: stats.mtimeMs,
    size: stats.size,
    lastOperatorMessageMs: latestOperator,
    lastAbortMs: latestAbort,
  });
  return { lastOperatorMessageMs: latestOperator, lastAbortMs: latestAbort };
}

/**
 * Is the operator actively driving this session? True when a genuine
 * (non-synthetic) user message has landed within `windowMs`. Defaults
 * to {@link ENGAGEMENT_WINDOW_MS}. Sliding window: each fresh operator
 * message extends the deadline.
 */
export function isOperatorEngaged(sessionKey: string, windowMs: number = ENGAGEMENT_WINDOW_MS): boolean {
  const latest = lastOperatorMessageMs(sessionKey);
  if (latest === null) return false;
  return Date.now() - latest < windowMs;
}

export function wasSessionInterruptedByOperator(sessionKey: string): boolean {
  const latestAbort = lastAbortMs(sessionKey);
  if (latestAbort === null) return false;
  const latestOperator = lastOperatorMessageMs(sessionKey);
  return latestOperator === null || latestAbort >= latestOperator;
}
