import { closeSync, fstatSync, readSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { openTranscriptSync } from "./transcript-file.js";

/**
 * The last N entries of a session transcript's active branch, read from the end
 * of the file.
 *
 * WHY. `stampExternalUserMessageTurn` walks the leaf's parent chain for at most
 * `TURN_TAIL_ENTRY_LIMIT` entries (`sessions/turn-stamping.ts`) -- it wants the
 * highest turn number near the leaf and whether this idempotency key is already
 * there. That is a bounded question about the END of the transcript, and the
 * only reason it cost a whole-file read is that the only object able to answer
 * it was a `SessionManager`, whose constructor parses every line
 * (`_setSessionFile` -> `loadEntriesFromFile`). On the 0.3.197 tenant that
 * constructor was 459 ms warm at 96 MB and 12,848 ms cold, charged to the
 * session's own lane as one indivisible block, and `chat-transcript-inject.ts`
 * paid it on every keyed inject -- which, after the fix that made every writer
 * name its session (5724c1779), is every inject.
 *
 * WHAT THIS IS. A read-only stand-in with the two methods the walk uses,
 * `getLeafEntry` and `getEntry`, over entries parsed from a bounded tail window.
 * The records it hands back are the raw parsed transcript lines, which is what
 * `readStampedTurnNo` and `readExternalUserIdempotencyKey` already accept: both
 * take `unknown` and read `message` / `details` off the record, so a parsed line
 * and a pi entry are the same object to them.
 *
 * WHAT IT REFUSES, and this is the part that matters. A tail window that does
 * not reach far enough back would let the walk end early, and an early end is
 * INVISIBLE: `getEntry` returning undefined is exactly how the walk terminates
 * at the root. A truncated walk under-reports the turn floor and, worse, misses
 * an idempotency key that is really there, which turns a duplicate send into a
 * second turn. So the window grows until the walk can be proved complete --
 * either `maxEntries` hops resolved, or an ancestor reached whose `parentId` is
 * null -- and refuses at the ceiling rather than answering from a short chain.
 * The caller then opens a `SessionManager`, which is always correct and only
 * slow. Same discipline as `transcript-tail-append.ts`, for the same reason:
 * being wrong here is worse than being slow here.
 *
 * Branching is why the window is grown rather than sized once. A rewrite
 * (`pi-embedded-runner/transcript-rewrite.ts`) forks the chain and re-appends
 * the suffix, so the abandoned entries sit in the file between the live ones,
 * and N entries of file order can be fewer than N hops of branch.
 */

/**
 * The header is one JSON object of a few hundred bytes, so read a small chunk
 * and grow only when it has no line terminator. `transcript-tail-append.ts`
 * takes its 64 KB ceiling in one read; this path runs on every keyed inject and
 * the difference is 64 KB of the budget per turn against about four.
 */
const HEADER_FIRST_CHUNK_BYTES = 4 * 1024;
/** Ceiling for the first line. Pi bounds its own header discovery at 1 MB. */
const HEADER_SCAN_BYTES = 64 * 1024;
/** First tail window. One entry is normally a few kilobytes. */
const TAIL_SCAN_BYTES = 64 * 1024;
/**
 * Headroom on the window estimated from the first scan. Entry sizes vary --
 * a tool result is orders of magnitude larger than a "/model" -- so the
 * estimate is deliberately generous rather than exact: overshooting costs one
 * larger read, undershooting costs another whole round trip.
 */
const WINDOW_ESTIMATE_HEADROOM = 1.3;
/** Give up (and fall back) rather than read the file into memory line by line. */
const MAX_TAIL_SCAN_BYTES = 4 * 1024 * 1024;

/**
 * Why the bounded branch could not be read, and the caller must open a
 * `SessionManager` over the whole file instead. Deliberately the same
 * vocabulary as `TailAppendFallbackReason`, so one inject that falls back on
 * both halves logs one word for both.
 */
export type TailBranchFallbackReason =
  /** The file changed between the two reads of it: another writer is active. */
  | "file_changed_under_read"
  /** Zero bytes on disk. */
  | "empty_transcript_file"
  /** Open or read failed (missing, unreadable, a directory). */
  | "transcript_unreadable"
  /** The session header is absent or written by a version this reader cannot mirror. */
  | "header_not_current"
  /** The last line has no terminator: the file is mid-write or truncated. */
  | "partial_last_line"
  /** The scan reached its ceiling with the branch walk still unresolved. */
  | "tail_scan_window_exhausted";

type TranscriptRecord = Record<string, unknown>;

/** The two methods `scanTurnTail` calls. Structural, so the real
 *  `SessionManager` satisfies it and this reader can stand in for one. */
export type TranscriptBranchReader = {
  getLeafEntry: () => unknown;
  getEntry: (entryId: string) => unknown;
};

export type TranscriptTailBranchResult = { reader: TranscriptBranchReader } | { refused: TailBranchFallbackReason };

function readAt(fd: number, length: number, position: number): Buffer | undefined {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = readSync(fd, buffer, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      break;
    }
    offset += bytesRead;
  }
  return offset === length ? buffer : undefined;
}

function parseLine(line: string): TranscriptRecord | undefined {
  if (!line.trim()) {
    return undefined; // blank: pi skips it too
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined; // malformed: pi skips it too
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as TranscriptRecord) : undefined;
}

/**
 * True when the first line is a pi session header at the version pi would NOT
 * migrate. A lower version makes `_setSessionFile` rewrite the whole file, and
 * a file pi is about to rewrite is not one to answer from a window of.
 */
function headerIsCurrent(fd: number, size: number): boolean {
  for (let window = HEADER_FIRST_CHUNK_BYTES; ; window = HEADER_SCAN_BYTES) {
    const length = Math.min(window, size);
    const buffer = readAt(fd, length, 0);
    if (!buffer) {
      return false;
    }
    const newlineIndex = buffer.indexOf(0x0a);
    if (newlineIndex === -1) {
      if (length >= size || length >= HEADER_SCAN_BYTES) {
        return false; // header longer than the scan ceiling
      }
      continue;
    }
    const header = parseLine(buffer.toString("utf8", 0, newlineIndex));
    return Boolean(
      header &&
      header.type === "session" &&
      typeof header.id === "string" &&
      header.version === CURRENT_SESSION_VERSION,
    );
  }
}

type WindowScan = {
  /** Every non-header entry in the window that carries an id, by id. */
  byId: Map<string, TranscriptRecord>;
  /** The last non-header entry in file order -- pi's `_buildIndex` leaf. */
  leaf: TranscriptRecord | undefined;
  /** True when the window started at byte 0, so nothing precedes it. */
  wholeFile: boolean;
};

function scanWindow(fd: number, size: number, length: number): WindowScan | TailBranchFallbackReason {
  const start = size - length;
  const buffer = readAt(fd, length, start);
  if (!buffer) {
    return "transcript_unreadable";
  }
  let text: string;
  if (start === 0) {
    text = buffer.toString("utf8");
  } else {
    // Drop the leading partial entry: it may also start mid-character.
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline === -1) {
      return "tail_scan_window_exhausted";
    }
    text = buffer.toString("utf8", firstNewline + 1);
  }

  const byId = new Map<string, TranscriptRecord>();
  let leaf: TranscriptRecord | undefined;
  for (const line of text.split("\n")) {
    const entry = parseLine(line);
    if (!entry || entry.type === "session") {
      // `_buildIndex` skips the header and any stray duplicate of it.
      continue;
    }
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
    }
    leaf = entry;
  }
  return { byId, leaf, wholeFile: start === 0 };
}

/**
 * How far the parent chain from `leaf` can be followed using only what the
 * window holds, and whether that is the whole of the caller's walk.
 *
 * `complete: false` means the answer depends on bytes we did not read, and
 * `hops` is then how much of the walk one window's worth of file bought --
 * which is what sizes the next one.
 */
function walkBranch(
  scan: WindowScan,
  maxEntries: number,
  stopWhen?: (entry: TranscriptRecord) => boolean,
): { complete: boolean; hops: number } {
  let entry = scan.leaf;
  const limit = Math.min(maxEntries, scan.byId.size + 1);
  const visited = stopWhen ? new Set<string>() : undefined;
  for (let seen = 0; seen < limit; seen += 1) {
    if (!entry) {
      // Only a window covering the whole file can honestly report an end of
      // chain it did not see an explicit root for.
      return { complete: scan.wholeFile, hops: seen };
    }
    if (visited && typeof entry.id === "string") {
      if (visited.has(entry.id)) {
        return { complete: true, hops: seen };
      }
      visited.add(entry.id);
    }
    if (stopWhen?.(entry)) {
      return { complete: true, hops: seen + 1 };
    }
    const parentId = entry.parentId;
    if (parentId === null || parentId === undefined) {
      return { complete: true, hops: seen + 1 }; // the root: the walk really does stop here
    }
    if (typeof parentId !== "string") {
      return { complete: true, hops: seen + 1 }; // not a chain we can follow; pi's walk stops here too
    }
    entry = scan.byId.get(parentId);
    if (!entry) {
      return { complete: scan.wholeFile, hops: seen + 1 };
    }
  }
  return { complete: true, hops: limit }; // the caller's own limit reached inside the window
}

/**
 * The window to try next, from what this one cost per hop.
 *
 * Multiplying blindly is what a first draft did, and it was the wrong shape:
 * a factor large enough to converge in one step overshoots by megabytes on an
 * ordinary transcript, and every retry re-reads the window from its start, so
 * the overshoot is paid in full. One scan measures the bytes-per-hop of this
 * particular transcript, so the second window can be the size the walk actually
 * needs.
 */
function nextWindowBytes(length: number, hops: number, maxEntries: number): number {
  if (!Number.isFinite(maxEntries)) {
    return Math.min(length * 4, MAX_TAIL_SCAN_BYTES);
  }
  const perHop = length / Math.max(hops, 1);
  const estimate = Math.ceil(perHop * (maxEntries + 1) * WINDOW_ESTIMATE_HEADROOM);
  // Never smaller than a doubling: an estimate that does not grow cannot
  // terminate, and a transcript whose tail is unrepresentative would otherwise
  // creep.
  return Math.min(Math.max(estimate, length * 2), MAX_TAIL_SCAN_BYTES);
}

/**
 * A reader over the last entries of the active branch, or the reason the caller
 * must open a `SessionManager` instead.
 *
 * `maxEntries` is the caller's walk limit -- the number of hops it will take
 * from the leaf. The window is grown until that many hops are covered, or until
 * `stopWhen` accepts an entry on the active branch, so the reader answers
 * exactly what a whole-file manager would answer for that walk without reading
 * past the stopping entry.
 */
export function readTranscriptTailBranch(params: {
  transcriptPath: string;
  maxEntries: number;
  stopWhen?: (entry: Record<string, unknown>) => boolean;
}): TranscriptTailBranchResult {
  const transcriptPath = resolvePath(params.transcriptPath);
  let fd: number | undefined;
  try {
    fd = openTranscriptSync(transcriptPath);
    const size = Number(fstatSync(fd, { bigint: true }).size);
    if (size === 0) {
      return { refused: "empty_transcript_file" };
    }
    if (!headerIsCurrent(fd, size)) {
      return { refused: "header_not_current" };
    }
    const lastByte = readAt(fd, 1, size - 1);
    if (!lastByte || lastByte[0] !== 0x0a) {
      // A file that does not end on a line boundary is mid-write or truncated,
      // so the leaf we would read is not the leaf a writer is about to leave.
      return { refused: "partial_last_line" };
    }

    let scan: WindowScan | TailBranchFallbackReason = "tail_scan_window_exhausted";
    for (let window = TAIL_SCAN_BYTES; ; ) {
      const length = Math.min(window, size);
      scan = scanWindow(fd, size, length);
      if (typeof scan === "string") {
        if (scan === "tail_scan_window_exhausted" && length < size && length < MAX_TAIL_SCAN_BYTES) {
          window = Math.min(length * 8, MAX_TAIL_SCAN_BYTES);
          continue;
        }
        return { refused: scan };
      }
      const walk = walkBranch(scan, params.maxEntries, params.stopWhen);
      if (walk.complete) {
        break;
      }
      if (length >= size || length >= MAX_TAIL_SCAN_BYTES) {
        return { refused: "tail_scan_window_exhausted" };
      }
      window = nextWindowBytes(length, walk.hops, params.maxEntries);
    }

    // The `fstat` above is the only currency these reads have, so prove it held
    // for the length of them: a writer appending under the scan would leave us
    // answering about a leaf that is no longer the leaf.
    if (Number(fstatSync(fd, { bigint: true }).size) !== size) {
      return { refused: "file_changed_under_read" };
    }

    const { byId, leaf } = scan;
    return {
      reader: {
        getLeafEntry: () => leaf,
        getEntry: (entryId: string) => byId.get(entryId),
      },
    };
  } catch {
    return { refused: "transcript_unreadable" };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}
