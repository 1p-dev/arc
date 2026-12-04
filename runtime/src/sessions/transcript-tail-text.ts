import fs from "node:fs";
import { openTranscriptSync } from "./transcript-file.js";

/** One backward-read chunk for transcript tail inspection (`sessions/turn-start-transcript.ts`). */
export const TRANSCRIPT_TAIL_TEXT_BYTES = 256 * 1024;

/**
 * Hard cap on how far back from EOF the post-restart turn-start verifier scans (`sessions/turn-start-transcript.ts`).
 * Large enough for multi-megabyte tool-output turns across a restart (1.37 MB hit the 256 KiB single-slice cliff on
 * 2 Dec 2026, T-7cb0618d5c38), while keeping every check bounded on huge transcripts; beyond this cap the check fails
 * closed.
 */
export const TRANSCRIPT_TURN_START_SCAN_MAX_BYTES = 8 * 1024 * 1024;

export type TranscriptTailScanResult<T> =
  | { status: "found"; value: T }
  | { status: "exhausted" }
  | { status: "cap-exceeded" }
  | { status: "unreadable" };

/**
 * Reads a transcript backwards from EOF in `chunkBytes` slices up to a hard cap of `maxBytes`, handing each chunk's
 * complete UTF-8 lines to `onChunk` (newest chunk first) and stopping as soon as `onChunk` returns a defined value.
 * Lines that cross a chunk boundary are carried whole across the seam by splitting on `\n` (0x0a, safe in UTF-8).
 * Returns `exhausted` only when BOF is reached with no match, `cap-exceeded` when `maxBytes` runs out before BOF, and
 * `unreadable` on any open/stat/read error.
 */
export function scanTranscriptTailChunks<T>(
  transcriptPath: string,
  onChunk: (wholeLinesText: string) => T | undefined,
  opts?: { chunkBytes?: number; maxBytes?: number },
): TranscriptTailScanResult<T> {
  const chunkBytes = Math.max(1, Math.floor(opts?.chunkBytes ?? TRANSCRIPT_TAIL_TEXT_BYTES));
  const maxBytes = Math.max(1, Math.floor(opts?.maxBytes ?? TRANSCRIPT_TURN_START_SCAN_MAX_BYTES));
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const size = fs.fstatSync(fd).size;
    if (size === 0) {
      return { status: "exhausted" };
    }
    let cursor = size;
    let scanned = 0;
    let carry: Buffer = Buffer.alloc(0);
    while (cursor > 0 && scanned < maxBytes) {
      const toRead = Math.min(chunkBytes, cursor, maxBytes - scanned);
      const start = cursor - toRead;
      const chunk = Buffer.alloc(toRead);
      let read = 0;
      while (read < chunk.length) {
        const n = fs.readSync(fd, chunk, read, chunk.length - read, start + read);
        if (n <= 0) {
          break;
        }
        read += n;
      }
      if (read < toRead) {
        return { status: "unreadable" };
      }
      const combined = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      cursor = start;
      scanned += read;
      let text: string;
      if (cursor > 0) {
        const firstBreak = combined.indexOf(0x0a);
        if (firstBreak < 0) {
          carry = combined;
          continue;
        }
        carry = combined.subarray(0, firstBreak);
        text = combined.subarray(firstBreak + 1).toString("utf8");
      } else {
        carry = Buffer.alloc(0);
        text = combined.toString("utf8");
      }
      const hit = onChunk(text);
      if (hit !== undefined) {
        return { status: "found", value: hit };
      }
    }
    return cursor === 0 ? { status: "exhausted" } : { status: "cap-exceeded" };
  } catch {
    return { status: "unreadable" };
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already read; nothing to do.
      }
    }
  }
}

/**
 * The last `maxBytes` of a transcript as whole lines: a window that starts mid-file drops its first, partial line.
 * Undefined for a transcript that is missing or will not read. Synchronous and bounded, for a read on the turn path.
 */
export function readTranscriptTailText(
  transcriptPath: string,
  maxBytes: number = TRANSCRIPT_TAIL_TEXT_BYTES,
): string | undefined {
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = fs.readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n <= 0) {
        break;
      }
      read += n;
    }
    const text = buffer.subarray(0, read).toString("utf8");
    if (start === 0) {
      return text;
    }
    const firstBreak = text.indexOf("\n");
    return firstBreak < 0 ? "" : text.slice(firstBreak + 1);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Already read; nothing to do.
      }
    }
  }
}
