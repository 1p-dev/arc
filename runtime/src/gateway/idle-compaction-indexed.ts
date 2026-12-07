import { closeSync, statSync } from "node:fs";
import path from "node:path";
import type { CompactedSince } from "../agents/compaction-idle-timer.js";
import { isSamePath } from "../canon/paths.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { openTranscriptSync } from "../sessions/transcript-file.js";
import { readExactAt } from "./compaction-reports-store.js";

/** Maximum single-line byte read when verifying the reply timestamp at an indexed offset. */
const MAX_REPLY_LINE_BYTES = 4 * 1024 * 1024;

function readAssistantMessageTimestampAt(
  transcriptPath: string,
  byteStart: number,
  byteLen: number,
): number | undefined {
  if (byteLen <= 0 || byteLen > MAX_REPLY_LINE_BYTES) {
    return undefined;
  }
  const fd = openTranscriptSync(transcriptPath);
  try {
    const buffer = Buffer.allocUnsafe(byteLen);
    readExactAt(fd, buffer, byteStart);
    const parsed = JSON.parse(buffer.toString("utf8")) as {
      type?: unknown;
      message?: { role?: unknown; timestamp?: unknown };
    };
    return parsed?.type === "message" &&
      parsed.message?.role === "assistant" &&
      typeof parsed.message.timestamp === "number"
      ? parsed.message.timestamp
      : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * O(1) indexed fallback for `readCompactedSinceRequest` when the bounded tail
 * read returns `"unknown"` (for example, >4 MiB of entries appended after the
 * last measured request). Never walks the transcript file: consults
 * `compaction_reports` by `sessionKey` and, when `chat_history_index` matches
 * the live transcript path and byte size, `chat_history_offsets` by `(sessionId, seq)`.
 */
export function readCompactedSinceIndexed(params: {
  sessionKey: string;
  sessionId: string;
  transcriptPath: string;
  startedAt: number;
}): CompactedSince {
  const sessionKey = params.sessionKey.trim();
  const sessionId = params.sessionId.trim();
  if (!sessionKey || !sessionId || !Number.isFinite(params.startedAt)) {
    return "unknown";
  }
  try {
    const db = getPlayerOneDb();
    const reportRow = db
      .prepare("SELECT MAX(createdAt) AS latest FROM compaction_reports WHERE sessionKey = ?")
      .get(sessionKey) as { latest?: unknown } | undefined;
    if (typeof reportRow?.latest === "string") {
      const latestAt = Date.parse(reportRow.latest);
      if (Number.isFinite(latestAt) && latestAt >= params.startedAt) {
        return true;
      }
    }

    const indexRow = db
      .prepare("SELECT transcriptPath, fileSize FROM chat_history_index WHERE sessionId = ?")
      .get(sessionId) as { transcriptPath?: unknown; fileSize?: unknown } | undefined;
    if (typeof indexRow?.transcriptPath !== "string" || typeof indexRow.fileSize !== "number") {
      return "unknown";
    }
    const resolvedPath = path.resolve(params.transcriptPath);
    if (!isSamePath(indexRow.transcriptPath, resolvedPath)) {
      return "unknown";
    }
    if (statSync(resolvedPath).size !== indexRow.fileSize) {
      return "unknown";
    }

    const latestCompaction = db
      .prepare(
        `SELECT timestampMs FROM chat_history_offsets
          WHERE sessionId = ? AND kind = 'compaction'
          ORDER BY seq DESC
          LIMIT 1`,
      )
      .get(sessionId) as { timestampMs?: unknown } | undefined;
    if (typeof latestCompaction?.timestampMs === "number" && latestCompaction.timestampMs >= params.startedAt) {
      return true;
    }

    const replyAtOrBefore = db
      .prepare(
        `SELECT 1 AS found FROM chat_history_offsets
          WHERE sessionId = ? AND kind = 'message' AND role = 'assistant' AND timestampMs <= ?
          ORDER BY seq DESC
          LIMIT 1`,
      )
      .get(sessionId, params.startedAt) as { found?: unknown } | undefined;
    if (replyAtOrBefore?.found === 1) {
      return false;
    }

    // The wrapper entry timestamp is written when the assistant finishes, which
    // can be a few seconds after `message.timestamp` (`lastRequest.startedAt`).
    // Check the earliest assistant line after `startedAt` by exact byte range.
    const nextAssistant = db
      .prepare(
        `SELECT byteStart, byteLen FROM chat_history_offsets
          WHERE sessionId = ? AND kind = 'message' AND role = 'assistant' AND timestampMs > ?
          ORDER BY seq ASC
          LIMIT 1`,
      )
      .get(sessionId, params.startedAt) as { byteStart?: unknown; byteLen?: unknown } | undefined;
    if (typeof nextAssistant?.byteStart === "number" && typeof nextAssistant.byteLen === "number") {
      const replyAt = readAssistantMessageTimestampAt(resolvedPath, nextAssistant.byteStart, nextAssistant.byteLen);
      if (replyAt !== undefined && replyAt <= params.startedAt) {
        return false;
      }
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}
