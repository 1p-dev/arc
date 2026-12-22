import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { previousLogPartPath } from "./log-file-parts.js";
import { getResolvedLoggerSettings } from "./logger.js";
import { parseLogLine } from "./parse-log-line.js";

// A day's file and the `.1` part it is moved to when it reaches maxFileBytes.
const ROLLING_LOG_RE = /^player-one-\d{4}-\d{2}-\d{2}(?:\.1)?\.log$/;
const DEFAULT_MAX_BYTES = 1_000_000;
const MAX_BYTES = 200_000_000;
const DEFAULT_MAX_LINES = 500;
const MAX_LINES = 20_000;
const READ_CHUNK_BYTES = 64 * 1024;

export type RecentLogLine = {
  time: string;
  line: string;
};

export type ReadRecentLogLinesParams = {
  sinceMs: number;
  untilMs?: number;
  maxBytes?: number;
  maxLines?: number;
  /** Trusted in-process selector; rejected records do not consume maxLines. */
  selectLine?: (line: RecentLogLine) => boolean;
};

export type ReadRecentLogLinesResult = {
  available: boolean;
  lines: RecentLogLine[];
  scannedBytes: number;
  filesScanned: number;
  candidateFiles: number;
  scanTruncated: boolean;
  readErrors: number;
  rangeStartReached: boolean;
};

export type ResolvedLogFileCandidate = {
  file: string;
  size: number;
  mtimeMs: number;
};

export type ResolvedLogFileCandidates = {
  configured?: ResolvedLogFileCandidate;
  candidates: ResolvedLogFileCandidate[];
  readErrors: number;
};

type CollectedLogLine = RecentLogLine & {
  timeMs: number;
  scanOrder: number;
};

type ReadBudget = {
  remaining: number;
  noteRead: (bytes: number) => void;
};

type TimestampProbe = {
  timeMs: number;
  lineStart: number;
  lineEnd: number;
};

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function resolveBoundedLimit(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(maximum, Math.max(1, Math.floor(value)));
}

async function statCandidate(file: string): Promise<ResolvedLogFileCandidate | null> {
  const stat = await fs.stat(file);
  if (!stat.isFile()) {
    return null;
  }
  return { file, size: stat.size, mtimeMs: stat.mtimeMs };
}

export async function resolveConfiguredLogFileCandidates(configuredFile: string): Promise<ResolvedLogFileCandidates> {
  let configured: ResolvedLogFileCandidate | undefined;
  let readErrors = 0;
  try {
    configured = (await statCandidate(configuredFile)) ?? undefined;
  } catch (error) {
    if (!isMissingFileError(error)) {
      readErrors += 1;
    }
  }

  if (!ROLLING_LOG_RE.test(path.basename(configuredFile))) {
    const candidates = configured ? [configured] : [];
    try {
      const previousPart = await statCandidate(previousLogPartPath(configuredFile));
      if (previousPart) {
        candidates.push(previousPart);
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        readErrors += 1;
      }
    }
    return { configured, candidates, readErrors };
  }

  const directory = path.dirname(configuredFile);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!isMissingFileError(error)) {
      readErrors += 1;
    }
    return {
      configured,
      candidates: configured ? [configured] : [],
      readErrors,
    };
  }

  const candidatesByFile = new Map<string, ResolvedLogFileCandidate>();
  if (configured) {
    candidatesByFile.set(path.normalize(configured.file), configured);
  }
  for (const entry of entries) {
    if (!entry.isFile() || !ROLLING_LOG_RE.test(entry.name)) {
      continue;
    }
    const entryFile = path.join(directory, entry.name);
    const entryKey = path.normalize(entryFile);
    if (candidatesByFile.has(entryKey)) {
      continue;
    }
    try {
      const candidate = await statCandidate(entryFile);
      if (candidate) {
        candidatesByFile.set(entryKey, candidate);
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        readErrors += 1;
      }
    }
  }

  const candidates = [...candidatesByFile.values()];
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  return { configured, candidates, readErrors };
}

function decodeLogLine(bytes: Buffer): string {
  const decoded = bytes.toString("utf8");
  return decoded.endsWith("\r") ? decoded.slice(0, -1) : decoded;
}

async function readBounded(
  handle: Awaited<ReturnType<typeof fs.open>>,
  position: number,
  requestedBytes: number,
  budget: ReadBudget,
): Promise<Buffer> {
  const length = Math.min(requestedBytes, budget.remaining);
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const buffer = Buffer.allocUnsafe(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const read = await handle.read(buffer, bytesRead, length - bytesRead, position + bytesRead);
    if (read.bytesRead === 0) {
      break;
    }
    bytesRead += read.bytesRead;
    budget.noteRead(read.bytesRead);
  }
  return buffer.subarray(0, bytesRead);
}

async function probeTimestampAtOrAfter(
  handle: Awaited<ReturnType<typeof fs.open>>,
  fileSize: number,
  offset: number,
  budget: ReadBudget,
): Promise<TimestampProbe | null> {
  const buffer = await readBounded(handle, offset, Math.min(READ_CHUNK_BYTES, fileSize - offset), budget);
  if (buffer.length === 0) {
    return null;
  }

  let lineStart = 0;
  if (offset > 0) {
    const firstNewline = buffer.indexOf(0x0a);
    if (firstNewline < 0) {
      return null;
    }
    lineStart = firstNewline + 1;
  }

  while (lineStart < buffer.length) {
    const newline = buffer.indexOf(0x0a, lineStart);
    if (newline < 0 && offset + buffer.length < fileSize) {
      return null;
    }
    const lineEnd = newline >= 0 ? newline : buffer.length;
    const parsed = parseLogLine(decodeLogLine(buffer.subarray(lineStart, lineEnd)));
    const timeMs = parsed?.time ? Date.parse(parsed.time) : Number.NaN;
    if (Number.isFinite(timeMs)) {
      return {
        timeMs,
        lineStart: offset + lineStart,
        lineEnd: offset + lineEnd + (newline >= 0 ? 1 : 0),
      };
    }
    if (newline < 0) {
      return null;
    }
    lineStart = newline + 1;
  }
  return null;
}

/**
 * Locate the end of the half-open range without reading every newer record.
 * Player One JSONL files are append-ordered by timestamp, so a sparse binary
 * probe followed by a short forward scan can seek a historical upper bound.
 */
async function findHistoricalReadEnd(
  handle: Awaited<ReturnType<typeof fs.open>>,
  fileSize: number,
  untilMs: number,
  budget: ReadBudget,
): Promise<{ position: number; complete: boolean }> {
  let low = 0;
  let high = fileSize;
  let bestEnd = 0;

  for (let iteration = 0; iteration < 32 && low < high && budget.remaining > 0; iteration += 1) {
    const midpoint = Math.floor((low + high) / 2);
    const probe = await probeTimestampAtOrAfter(handle, fileSize, midpoint, budget);
    if (!probe) {
      high = midpoint;
      continue;
    }
    if (probe.timeMs < untilMs) {
      bestEnd = Math.max(bestEnd, probe.lineEnd);
      low = Math.max(midpoint + 1, probe.lineEnd);
    } else {
      high = midpoint;
    }
  }

  let readPosition = bestEnd;
  let committedEnd = bestEnd;
  let carry = Buffer.alloc(0);
  while (readPosition < fileSize && budget.remaining > 0) {
    const chunk = await readBounded(handle, readPosition, Math.min(READ_CHUNK_BYTES, fileSize - readPosition), budget);
    if (chunk.length === 0) {
      break;
    }
    const blockStart = readPosition - carry.length;
    const block = Buffer.concat([carry, chunk]);
    let cursor = 0;
    let newline = block.indexOf(0x0a, cursor);
    while (newline >= 0) {
      const parsed = parseLogLine(decodeLogLine(block.subarray(cursor, newline)));
      const timeMs = parsed?.time ? Date.parse(parsed.time) : Number.NaN;
      if (Number.isFinite(timeMs)) {
        if (timeMs >= untilMs) {
          return { position: blockStart + cursor, complete: true };
        }
        committedEnd = blockStart + newline + 1;
      }
      cursor = newline + 1;
      newline = block.indexOf(0x0a, cursor);
    }
    carry = Buffer.from(block.subarray(cursor));
    readPosition += chunk.length;
  }

  if (readPosition >= fileSize && carry.length > 0) {
    const parsed = parseLogLine(decodeLogLine(carry));
    const timeMs = parsed?.time ? Date.parse(parsed.time) : Number.NaN;
    if (Number.isFinite(timeMs)) {
      if (timeMs >= untilMs) {
        return { position: fileSize - carry.length, complete: true };
      }
      committedEnd = fileSize;
    }
  }
  return { position: committedEnd, complete: readPosition >= fileSize };
}

export async function readRecentLogLines(params: ReadRecentLogLinesParams): Promise<ReadRecentLogLinesResult> {
  const result: ReadRecentLogLinesResult = {
    available: false,
    lines: [],
    scannedBytes: 0,
    filesScanned: 0,
    candidateFiles: 0,
    scanTruncated: false,
    readErrors: 0,
    rangeStartReached: false,
  };
  if (!Number.isFinite(params.sinceMs) || params.sinceMs < 0) {
    throw new TypeError("sinceMs must be a non-negative finite timestamp");
  }
  const untilMs = params.untilMs ?? Number.POSITIVE_INFINITY;
  if (
    (params.untilMs !== undefined && (!Number.isFinite(params.untilMs) || params.untilMs < 0)) ||
    untilMs < params.sinceMs
  ) {
    throw new TypeError("untilMs must be a finite timestamp at or after sinceMs");
  }

  let configuredFile: string;
  try {
    configuredFile = getResolvedLoggerSettings().file;
  } catch {
    result.readErrors = 1;
    return result;
  }

  const discovery = await resolveConfiguredLogFileCandidates(configuredFile);
  result.readErrors = discovery.readErrors;
  result.candidateFiles = discovery.candidates.length;
  result.available = result.candidateFiles > 0;
  if (!result.available) {
    return result;
  }
  result.rangeStartReached = params.sinceMs === 0;

  const maxBytes = resolveBoundedLimit(params.maxBytes, DEFAULT_MAX_BYTES, MAX_BYTES);
  const maxLines = resolveBoundedLimit(params.maxLines, DEFAULT_MAX_LINES, MAX_LINES);
  const budget: ReadBudget = {
    remaining: maxBytes,
    noteRead: (bytes) => {
      budget.remaining -= bytes;
      result.scannedBytes += bytes;
    },
  };
  const collected: CollectedLogLine[] = [];
  let scanOrder = 0;
  let stoppedAtLineLimit = false;

  const collectLine = (bytes: Buffer): "continue" | "limit" | "before-range" => {
    if (bytes.length === 0) {
      return "continue";
    }
    const line = decodeLogLine(bytes);
    const parsed = parseLogLine(line);
    if (!parsed?.time) {
      return "continue";
    }
    const timeMs = Date.parse(parsed.time);
    if (!Number.isFinite(timeMs)) {
      return "continue";
    }
    if (timeMs < params.sinceMs) {
      result.rangeStartReached = true;
      return "before-range";
    }
    if (timeMs === params.sinceMs) {
      result.rangeStartReached = true;
    }
    if (timeMs >= untilMs) {
      return "continue";
    }
    const recentLine = { time: parsed.time, line };
    if (params.selectLine && !params.selectLine(recentLine)) {
      return "continue";
    }
    collected.push({ ...recentLine, timeMs, scanOrder });
    scanOrder += 1;
    return collected.length >= maxLines ? "limit" : "continue";
  };

  for (let candidateIndex = 0; candidateIndex < discovery.candidates.length; candidateIndex += 1) {
    const candidate = discovery.candidates[candidateIndex];
    if (!candidate) {
      continue;
    }
    if (budget.remaining <= 0 || collected.length >= maxLines) {
      result.scanTruncated = true;
      break;
    }

    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(candidate.file, "r");
      result.filesScanned += 1;
    } catch {
      result.readErrors += 1;
      continue;
    }

    let position = candidate.size;
    let leadingFragment = Buffer.alloc(0);
    let stoppedBeforeRange = false;
    try {
      position = (await handle.stat()).size;
      if (params.untilMs !== undefined) {
        const seek = await findHistoricalReadEnd(handle, position, params.untilMs, budget);
        position = seek.position;
        if (!seek.complete) {
          result.scanTruncated = true;
        }
      }
      while (position > 0 && budget.remaining > 0 && collected.length < maxLines) {
        const readSize = Math.min(READ_CHUNK_BYTES, position, budget.remaining);
        const readPosition = position - readSize;
        const chunk = await readBounded(handle, readPosition, readSize, budget);
        if (chunk.length !== readSize) {
          throw new Error("log file changed while it was being read");
        }
        position = readPosition;

        const block = Buffer.concat([chunk, leadingFragment]);
        let segmentEnd = block.length;
        // Buffer#lastIndexOf treats a negative byteOffset as an offset from the
        // end of the buffer, so asking for the newline before index 0 restarts
        // the search at the end of the block instead of reporting that none is
        // left. Without this guard a block whose first byte is a newline is
        // re-descended forever, synchronously, on the event loop.
        let newlineIndex = segmentEnd > 0 ? block.lastIndexOf(0x0a, segmentEnd - 1) : -1;
        while (newlineIndex >= 0) {
          const outcome = collectLine(block.subarray(newlineIndex + 1, segmentEnd));
          if (outcome === "limit") {
            stoppedAtLineLimit = true;
            break;
          }
          if (outcome === "before-range") {
            stoppedBeforeRange = true;
            break;
          }
          segmentEnd = newlineIndex;
          newlineIndex = segmentEnd > 0 ? block.lastIndexOf(0x0a, segmentEnd - 1) : -1;
        }
        leadingFragment = Buffer.from(block.subarray(0, segmentEnd));
        if (stoppedAtLineLimit || stoppedBeforeRange) {
          break;
        }
      }

      if (position === 0 && !stoppedAtLineLimit && !stoppedBeforeRange && collected.length < maxLines) {
        if (collectLine(leadingFragment) === "limit") {
          stoppedAtLineLimit = true;
        }
      }
      if ((position > 0 && !stoppedBeforeRange) || stoppedAtLineLimit) {
        result.scanTruncated = true;
      }
    } catch {
      result.readErrors += 1;
    } finally {
      try {
        await handle.close();
      } catch {
        result.readErrors += 1;
      }
    }

    if (stoppedAtLineLimit) {
      result.scanTruncated = true;
      break;
    }
  }

  result.lines = collected
    .toSorted((a, b) => a.timeMs - b.timeMs || b.scanOrder - a.scanOrder)
    .map(({ time, line }) => ({ time, line }));
  return result;
}
