import fs from "node:fs";
import { openTranscriptSync } from "./transcript-file.js";

/** How much of a transcript's end the turn-start check reads (`sessions/turn-start-transcript.ts`). */
export const TRANSCRIPT_TAIL_TEXT_BYTES = 256 * 1024;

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
