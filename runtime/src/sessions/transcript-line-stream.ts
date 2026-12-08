import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { openTranscript } from "./transcript-file.js";
import type { TranscriptFileSnapshot } from "./transcript-mutations.js";

/**
 * Read a session transcript line by line without holding the event loop for the
 * length of the file.
 *
 * A transcript is JSONL and everything that reads one whole -- pi's
 * `loadEntriesFromFile`, the session-file repair scan -- does it with a
 * synchronous read loop or a `readFile` followed by a `split`, then a
 * `JSON.parse` per line. All of that is one macrotask, and it is linear in the
 * transcript, so on a session of any age it is charged to the loop as a single
 * indivisible block. Measured on this box against a 96 MB transcript, warm page
 * cache: pi's loader 459 ms, and the repair scan's
 * `readFile` + `split` + parse 1554 ms wall of which 1221 ms was one block.
 *
 * This reads the same bytes in 64 KB chunks through `fs.promises` and awaits
 * between them, yielding via `setImmediate` whenever a synchronous line-parse
 * slice reaches 10 ms so timers and readiness probes interleave even on hot
 * page cache or dense chunks. The cost per slice stops growing with the
 * transcript because each slice is bounded in time and chunk size.
 *
 * Sixty-four kilobytes keeps every decoded chunk string well below V8's Large
 * Object Space threshold (~256 KB) so transient strings stay in young
 * generation and are reclaimed by minor GC instead of accumulating in LOS and
 * spiking RSS across 100 MB+ scans (matching `session-manager-open.ts`).
 *
 * The decoder is carried across chunks: a read boundary that lands inside a
 * multi-byte character must not corrupt the line, which is the one thing a naive
 * `toString()` per chunk gets wrong and a fixture of pure ASCII never catches.
 */
const READ_CHUNK_BYTES = 64 * 1024;
const DEFAULT_SLICE_YIELD_BUDGET_MS = 10;
const NEWLINE_BYTE = 0x0a;

type BigIntStatLike = {
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  birthtimeNs: bigint;
  dev: bigint;
  ino: bigint;
};

function toTranscriptSnapshot(stat: BigIntStatLike): TranscriptFileSnapshot | undefined {
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    birthtimeNs: stat.birthtimeNs.toString(),
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
  };
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export type TranscriptLineScanOptions = {
  /** Byte offset to begin reading from (default 0). */
  startOffset?: number;
  /** Maximum synchronous line-processing slice before yielding via `setImmediate` (default 10 ms). */
  sliceBudgetMs?: number;
};

export type TranscriptLineScan = {
  /** The file's size when the read started. */
  sizeBytes: number;
  /** Total bytes pulled from disk during this scan. */
  bytesRead: number;
  /** True when the last byte read was `\n` (false for empty reads). */
  endsWithNewline: boolean;
  /** Longest synchronous line-processing slice observed during this scan (ms). */
  maxSliceMs: number;
  /** Exact file identity before the read started, when representable. */
  snapshotBefore?: TranscriptFileSnapshot;
  /** Exact file identity after the read ended, when representable. */
  snapshotAfter?: TranscriptFileSnapshot;
  /**
   * True when the file's size or mtime moved between the first byte read and the
   * last. The read spans awaits, so a writer can change the file under it; what
   * that means is the caller's to decide, and every caller here treats it as a
   * reason to defer to a synchronous reader rather than to answer from a file
   * that no longer exists in the shape it was read in.
   */
  changedUnderRead: boolean;
};

/**
 * Call `onLine` for every line in the transcript (or starting at
 * `options.startOffset`), blank lines included, exactly as a `split` on the
 * newline would produce them, minus the empty tail after a trailing newline.
 * Errors from `fs` propagate: the caller decides what a missing or unreadable
 * transcript means.
 */
export async function readTranscriptLinesOffLoop(
  transcriptPath: string,
  onLine: (line: string) => void,
  options?: TranscriptLineScanOptions,
): Promise<TranscriptLineScan> {
  const startOffset = Math.max(0, Math.floor(options?.startOffset ?? 0));
  const sliceBudgetMs = Math.max(1, options?.sliceBudgetMs ?? DEFAULT_SLICE_YIELD_BUDGET_MS);
  const handle = await openTranscript(transcriptPath);
  try {
    const before = await handle.stat({ bigint: true });
    const snapshotBefore = toTranscriptSnapshot(before);
    const sizeBytes = Number(before.size);
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pending = "";
    let position = startOffset;
    let totalBytesRead = 0;
    let lastByte = -1;
    let maxSliceMs = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, startOffset > 0 ? position : null);
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      totalBytesRead += bytesRead;
      lastByte = buffer[bytesRead - 1] ?? -1;
      let sliceStart = performance.now();
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let lineStart = 0;
      let newlineIndex = pending.indexOf("\n", lineStart);
      while (newlineIndex !== -1) {
        onLine(pending.slice(lineStart, newlineIndex));
        lineStart = newlineIndex + 1;
        newlineIndex = pending.indexOf("\n", lineStart);
        const sliceElapsed = performance.now() - sliceStart;
        if (sliceElapsed > maxSliceMs) {
          maxSliceMs = sliceElapsed;
        }
        if (newlineIndex !== -1 && sliceElapsed >= sliceBudgetMs) {
          await yieldEventLoop();
          sliceStart = performance.now();
        }
      }
      pending = pending.slice(lineStart);
      const chunkElapsed = performance.now() - sliceStart;
      if (chunkElapsed > maxSliceMs) {
        maxSliceMs = chunkElapsed;
      }
      if (chunkElapsed >= sliceBudgetMs) {
        await yieldEventLoop();
      }
    }
    const tailStart = performance.now();
    pending += decoder.end();
    if (pending.length > 0) {
      // The last line of a file that does not end in a newline. A file that does
      // end in one leaves nothing here, which is the empty trailing element a
      // `split` would produce and no reader of this ever wanted.
      onLine(pending);
    }
    const tailElapsed = performance.now() - tailStart;
    if (tailElapsed > maxSliceMs) {
      maxSliceMs = tailElapsed;
    }
    const after = await handle.stat({ bigint: true });
    const snapshotAfter = toTranscriptSnapshot(after);
    return {
      sizeBytes,
      bytesRead: totalBytesRead,
      endsWithNewline: totalBytesRead > 0 && lastByte === NEWLINE_BYTE,
      maxSliceMs,
      ...(snapshotBefore ? { snapshotBefore } : {}),
      ...(snapshotAfter ? { snapshotAfter } : {}),
      changedUnderRead: after.size !== before.size || after.mtimeNs !== before.mtimeNs,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** What a bounded head read stopped on, so the caller can say what it has. */
export type TranscriptHeadScan = {
  /** Lines handed to `onLine`. */
  lines: number;
  /** Bytes read from the head of the file. */
  bytesRead: number;
  /** True when a limit stopped the read before the end of the file. */
  truncated: boolean;
};

/**
 * Read the FIRST `maxLines` lines of a transcript, or the first `maxBytes`,
 * whichever comes first.
 *
 * `readTranscriptLinesOffLoop` above is off-loop but still linear in the file:
 * it reads every byte. Some questions do not need every byte. A chat's title is
 * one -- it summarizes how the conversation opened, and the opening is at the
 * head -- so the cost of answering it must be bounded by the limits here rather
 * than by how long the chat has since become. That is the whole difference
 * between a read a run end can afford on every chat and one that grows into the
 * incidents `scripts/check-turn-path-whole-reads.mjs` exists to refuse.
 *
 * The final chunk is read whole and then cut at the line the limit falls on, so
 * `bytesRead` is the bytes pulled from disk and not the bytes delivered. Both
 * limits are honoured exactly at the line, never mid-line: a caller parsing
 * JSONL never sees half a record.
 */
export async function readTranscriptHeadLinesOffLoop(
  transcriptPath: string,
  limits: { maxLines: number; maxBytes: number },
  onLine: (line: string) => void,
): Promise<TranscriptHeadScan> {
  const maxLines = Math.max(0, Math.floor(limits.maxLines));
  const maxBytes = Math.max(0, Math.floor(limits.maxBytes));
  if (maxLines === 0 || maxBytes === 0) {
    return { lines: 0, bytesRead: 0, truncated: true };
  }
  const handle = await openTranscript(transcriptPath);
  try {
    const size = (await handle.stat()).size;
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes));
    let pending = "";
    let lines = 0;
    let bytesRead = 0;
    let hitLineLimit = false;
    while (bytesRead < maxBytes && !hitLineLimit) {
      const want = Math.min(buffer.length, maxBytes - bytesRead);
      const { bytesRead: chunk } = await handle.read(buffer, 0, want, null);
      if (chunk === 0) {
        break;
      }
      bytesRead += chunk;
      pending += decoder.write(buffer.subarray(0, chunk));
      let lineStart = 0;
      let newlineIndex = pending.indexOf("\n", lineStart);
      while (newlineIndex !== -1) {
        onLine(pending.slice(lineStart, newlineIndex));
        lineStart = newlineIndex + 1;
        lines += 1;
        if (lines >= maxLines) {
          hitLineLimit = true;
          break;
        }
        newlineIndex = pending.indexOf("\n", lineStart);
      }
      pending = pending.slice(lineStart);
    }
    // A trailing partial line is only a whole line when the file ended inside
    // the budget. Under either limit it is a record cut in half, and handing
    // that to a JSONL parser is how a bounded reader invents corruption.
    const complete = !hitLineLimit && bytesRead >= size;
    pending += decoder.end();
    if (complete && pending.length > 0 && lines < maxLines) {
      onLine(pending);
      lines += 1;
    }
    return { lines, bytesRead, truncated: !complete };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
