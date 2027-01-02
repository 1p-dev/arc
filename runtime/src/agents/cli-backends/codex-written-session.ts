import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../utils.js";
import type { CliWrittenSessionProof } from "../cli-backends.js";

const DEFAULT_POLL_INTERVAL_MS = 50;
const MAX_LINE_BUFFER_CHARS = 65_536;
const MAX_HEADER_READ_BYTES = 2 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60_000;

const CODEX_BOILERPLATE_USER_PREFIXES = [
  "<environment_context>",
  "<user_instructions>",
  "<permissions instructions>",
  "<collaboration_mode>",
  "# AGENTS.md instructions for ",
] as const;

function isSafeThreadId(threadId: string): boolean {
  return Boolean(threadId && !threadId.includes("/") && !threadId.includes("\\") && !threadId.includes(".."));
}

export function resolveCodexHomeDir(env: Record<string, string>): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured) {
    return configured;
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return path.join(home, ".codex");
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function candidateSessionDayDirs(sessionsDir: string, nowMs: number): string[] {
  const dirs = new Set<string>();
  for (const offsetMs of [0, -DAY_MS, DAY_MS]) {
    const date = new Date(nowMs + offsetMs);
    dirs.add(path.join(sessionsDir, String(date.getFullYear()), pad2(date.getMonth() + 1), pad2(date.getDate())));
    dirs.add(
      path.join(sessionsDir, String(date.getUTCFullYear()), pad2(date.getUTCMonth() + 1), pad2(date.getUTCDate())),
    );
  }
  return Array.from(dirs);
}

/**
 * Extract the thread id from Codex CLI's opening `{"type":"thread.started","thread_id":"..."}`
 * JSONL stdout event.
 */
export function extractCodexThreadStartedId(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isRecord(parsed) || parsed.type !== "thread.started") {
      return undefined;
    }
    if (typeof parsed.thread_id === "string") {
      const id = parsed.thread_id.trim();
      return isSafeThreadId(id) ? id : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isCodexTurnStartedLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) && parsed.type === "turn.started";
  } catch {
    return false;
  }
}

/**
 * Locate Codex's rollout JSONL (`<codexHome>/sessions/YYYY/MM/DD/rollout-*-<threadId>.jsonl`).
 */
export async function findCodexRolloutFile(params: {
  codexHome: string;
  threadId: string;
  nowMs?: number;
}): Promise<string | undefined> {
  if (!isSafeThreadId(params.threadId)) {
    return undefined;
  }
  const sessionsDir = path.join(params.codexHome, "sessions");
  const suffix = `-${params.threadId}.jsonl`;
  const exact = `${params.threadId}.jsonl`;
  for (const dayDir of candidateSessionDayDirs(sessionsDir, params.nowMs ?? Date.now())) {
    let names: string[];
    try {
      // whole-scan: allowed because candidateSessionDayDirs is a fixed +/-1-day local/UTC window (at most 4
      // YYYY/MM/DD day dirs, no recursion) and runs only while proving a fresh codex-cli turn's rollout file.
      names = await fs.promises.readdir(dayDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === exact || name.endsWith(suffix)) {
        return path.join(dayDir, name);
      }
    }
  }
  return undefined;
}

async function readRolloutPrefixLines(filePath: string): Promise<string[] | undefined> {
  let content: string;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return undefined;
    }
    if (stat.size <= MAX_HEADER_READ_BYTES) {
      content = await fs.promises.readFile(filePath, "utf8");
    } else {
      const handle = await fs.promises.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_HEADER_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        content = buf.toString("utf8", 0, bytesRead);
      } finally {
        await handle.close();
      }
    }
  } catch {
    return undefined;
  }
  const lastNewline = content.lastIndexOf("\n");
  if (lastNewline === -1) {
    return undefined;
  }
  return content.slice(0, lastNewline).split(/\r?\n/);
}

function isMatchingCodexSessionMeta(parsed: Record<string, unknown>, expectedThreadId: string): boolean {
  if (parsed.type !== "session_meta") {
    return false;
  }
  const payload = isRecord(parsed.payload) ? parsed.payload : undefined;
  const payloadId =
    typeof payload?.id === "string"
      ? payload.id.trim()
      : typeof payload?.session_id === "string"
        ? payload.session_id.trim()
        : undefined;
  return !payloadId || payloadId === expectedThreadId;
}

function isCodexBoilerplateUserText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) {
    return true;
  }
  return CODEX_BOILERPLATE_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isCodexRealUserMessageRecord(parsed: Record<string, unknown>): boolean {
  const payload = isRecord(parsed.payload) ? parsed.payload : undefined;
  if (!payload) {
    return false;
  }
  if (parsed.type === "event_msg") {
    if (payload.type === "user_message") {
      return true;
    }
    return payload.type === "item_completed" && isRecord(payload.item) && payload.item.type === "UserMessage";
  }
  if (parsed.type === "response_item" && payload.type === "message" && payload.role === "user") {
    const content = payload.content;
    if (typeof content === "string") {
      return !isCodexBoilerplateUserText(content);
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === "string" && !isCodexBoilerplateUserText(part)) {
          return true;
        }
        if (!isRecord(part)) {
          continue;
        }
        if (part.type === "input_image" || part.type === "image" || part.type === "local_image") {
          return true;
        }
        if (typeof part.text === "string" && !isCodexBoilerplateUserText(part.text)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Check whether Codex's rollout file holds a complete newline-terminated
 * `session_meta` JSONL record matching `expectedThreadId`.
 */
export async function hasCodexSessionMetaRecord(filePath: string, expectedThreadId: string): Promise<boolean> {
  const lines = await readRolloutPrefixLines(filePath);
  if (!lines) {
    return false;
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && isMatchingCodexSessionMeta(parsed, expectedThreadId)) {
        return true;
      }
    } catch {
      // Ignore partial or malformed lines.
    }
  }
  return false;
}

/**
 * Codex flushes `session_meta` (and its preamble `<environment_context>` user
 * item) before flushing Turn 1's actual user message record. Stopping before
 * the user message lands leaves a resumed session without Turn 1's prompt, so
 * written-session proof requires both matching `session_meta` and a real user
 * message record.
 */
export async function hasCodexWrittenSessionRecords(filePath: string, expectedThreadId: string): Promise<boolean> {
  const lines = await readRolloutPrefixLines(filePath);
  if (!lines) {
    return false;
  }
  let hasSessionMeta = false;
  let hasUserMessage = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) {
        continue;
      }
      if (!hasSessionMeta && isMatchingCodexSessionMeta(parsed, expectedThreadId)) {
        hasSessionMeta = true;
      } else if (!hasUserMessage && isCodexRealUserMessageRecord(parsed)) {
        hasUserMessage = true;
      }
      if (hasSessionMeta && hasUserMessage) {
        return true;
      }
    } catch {
      // Ignore partial or malformed lines.
    }
  }
  return false;
}

export function createCodexWrittenSessionProof(pollIntervalMs = DEFAULT_POLL_INTERVAL_MS): CliWrittenSessionProof {
  return {
    watch({ env, onWritten }) {
      const codexHome = resolveCodexHomeDir(env);
      let stopped = false;
      let threadId: string | undefined;
      let discoveredPath: string | undefined;
      let stdoutLineBuffer = "";
      let checking = false;
      let recheckImmediate = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const clearTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };

      const scheduleNext = () => {
        if (stopped || !threadId || timer) {
          return;
        }
        timer = setTimeout(() => {
          timer = undefined;
          void checkNow();
        }, pollIntervalMs);
        timer.unref?.();
      };

      const checkNow = async () => {
        if (stopped || !threadId) {
          return;
        }
        if (checking) {
          recheckImmediate = true;
          return;
        }
        checking = true;
        clearTimer();
        try {
          if (!discoveredPath) {
            discoveredPath = await findCodexRolloutFile({ codexHome, threadId });
          }
          if (!stopped && discoveredPath && (await hasCodexWrittenSessionRecords(discoveredPath, threadId))) {
            stopped = true;
            clearTimer();
            onWritten(threadId);
            return;
          }
        } catch {
          // Transient filesystem errors leave the turn unresumable until a later poll proves the file.
        } finally {
          checking = false;
        }
        if (stopped) {
          return;
        }
        if (recheckImmediate) {
          recheckImmediate = false;
          void checkNow();
          return;
        }
        scheduleNext();
      };

      return {
        onStdoutChunk(chunk: string) {
          if (stopped) {
            return;
          }
          stdoutLineBuffer += chunk;
          let newlineIndex = stdoutLineBuffer.indexOf("\n");
          while (newlineIndex !== -1) {
            const line = stdoutLineBuffer.slice(0, newlineIndex);
            stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
            if (!threadId) {
              const extracted = extractCodexThreadStartedId(line);
              if (extracted) {
                threadId = extracted;
                void checkNow();
              }
            } else if (isCodexTurnStartedLine(line)) {
              // Codex flushes `session_meta` just before `turn.started`; re-check immediately.
              void checkNow();
            }
            newlineIndex = stdoutLineBuffer.indexOf("\n");
          }
          if (stdoutLineBuffer.length > MAX_LINE_BUFFER_CHARS) {
            stdoutLineBuffer = "";
          }
        },
        stop() {
          stopped = true;
          clearTimer();
        },
      };
    },
  };
}

export const codexCliWrittenSessionProof: CliWrittenSessionProof = createCodexWrittenSessionProof();
