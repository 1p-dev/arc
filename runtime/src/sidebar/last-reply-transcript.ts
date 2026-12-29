import type { FileHandle } from "node:fs/promises";
import { openTranscript } from "../sessions/transcript-file.js";
import { evaluateTranscriptMessageVisibility } from "../sessions/unread-visible-text-runtime.js";
import { lastReplyLineOf } from "./last-reply.js";

/**
 * How far back from a transcript's end the last reply is looked for: a small
 * window first, which nearly always holds it, then larger ones for a chat that
 * ended on large tool results. Never more, whatever the transcript's size.
 */
const TAIL_WINDOWS_BYTES = [64 * 1024, 256 * 1024, 1024 * 1024] as const;

export type TranscriptLastReply = { line: string; at: string | null };

type ChatRef = { sessionKey: string; agentId: string };

function isoTime(...values: unknown[]): string | null {
  for (const value of values) {
    const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(ms) && ms > 0) {
      return new Date(ms).toISOString();
    }
  }
  return null;
}

function replyOfLine(chat: ChatRef, line: string): TranscriptLastReply | null {
  // Tool results are the bulk of a transcript: they are passed over unparsed.
  if (!line.includes('"assistant"')) {
    return null;
  }
  let entry: { type?: unknown; message?: Record<string, unknown>; timestamp?: unknown } | null;
  try {
    entry = JSON.parse(line) as typeof entry;
  } catch {
    return null;
  }
  const message = entry?.message;
  if (entry?.type !== "message" || message?.role !== "assistant") {
    return null;
  }
  const visibility = evaluateTranscriptMessageVisibility({ ...chat, message });
  const text = lastReplyLineOf({ message, agentId: chat.agentId, visibility });
  return text ? { line: text, at: isoTime(message.timestamp, entry.timestamp) } : null;
}

/** Reads until the buffer is full or the file ends: one read may answer with less, and would lose the newest lines. */
async function fillFrom(handle: FileHandle, buffer: Buffer, start: number): Promise<number> {
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, start + length);
    if (bytesRead <= 0) {
      break;
    }
    length += bytesRead;
  }
  return length;
}

/**
 * The last reply of the chat's own agent in this transcript, by the rule the
 * live write uses, or null when the bounded tail holds none. Reads
 * asynchronously and never through a link in the transcript's place. Throws
 * when the file cannot be read.
 */
export async function readLastReplyFromTranscript(
  chat: ChatRef,
  transcriptPath: string,
): Promise<TranscriptLastReply | null> {
  const handle = await openTranscript(transcriptPath);
  try {
    const size = (await handle.stat()).size;
    for (const window of TAIL_WINDOWS_BYTES) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      const length = await fillFrom(handle, buffer, start);
      const lines = buffer.toString("utf8", 0, length).split("\n");
      if (start > 0) {
        // The window began inside this line.
        lines.shift();
      }
      for (const line of lines.toReversed()) {
        const reply = replyOfLine(chat, line);
        if (reply) {
          return reply;
        }
      }
      if (start === 0) {
        return null;
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}
