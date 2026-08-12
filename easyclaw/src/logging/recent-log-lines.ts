import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getResolvedLoggerSettings } from "./logger.js";
import { parseLogLine } from "./parse-log-line.js";

const ROLLING_LOG_RE = /^openclaw-\d{4}-\d{2}-\d{2}\.log$/;
const DEFAULT_MAX_BYTES = 1_000_000;
const MAX_BYTES = 20_000_000;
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

export async function resolveConfiguredLogFileCandidates(
  configuredFile: string,
): Promise<ResolvedLogFileCandidates> {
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
    return { configured, candidates: configured ? [configured] : [], readErrors };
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

export async function readRecentLogLines(
  params: ReadRecentLogLinesParams,
): Promise<ReadRecentLogLinesResult> {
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
    (params.untilMs !== undefined && (!Number.isFinite(params.untilMs) || params.untilMs < 0))
    || untilMs < params.sinceMs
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
  const collected: CollectedLogLine[] = [];
  let scanOrder = 0;
  let remainingBytes = maxBytes;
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
    collected.push({ time: parsed.time, line, timeMs, scanOrder });
    scanOrder += 1;
    return collected.length >= maxLines ? "limit" : "continue";
  };

  for (let candidateIndex = 0; candidateIndex < discovery.candidates.length; candidateIndex += 1) {
    const candidate = discovery.candidates[candidateIndex];
    if (!candidate) {
      continue;
    }
    if (remainingBytes <= 0 || collected.length >= maxLines) {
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
      while (position > 0 && remainingBytes > 0 && collected.length < maxLines) {
        const readSize = Math.min(READ_CHUNK_BYTES, position, remainingBytes);
        const readPosition = position - readSize;
        const chunk = Buffer.allocUnsafe(readSize);
        let bytesRead = 0;
        while (bytesRead < readSize) {
          const read = await handle.read(
            chunk,
            bytesRead,
            readSize - bytesRead,
            readPosition + bytesRead,
          );
          if (read.bytesRead === 0) {
            throw new Error("log file changed while it was being read");
          }
          bytesRead += read.bytesRead;
          result.scannedBytes += read.bytesRead;
          remainingBytes -= read.bytesRead;
        }
        position = readPosition;

        const block = Buffer.concat([chunk, leadingFragment]);
        let segmentEnd = block.length;
        let newlineIndex = block.lastIndexOf(0x0a, segmentEnd - 1);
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
          newlineIndex = block.lastIndexOf(0x0a, segmentEnd - 1);
        }
        leadingFragment = Buffer.from(block.subarray(0, segmentEnd));
        if (stoppedAtLineLimit || stoppedBeforeRange) {
          break;
        }
      }

      if (
        position === 0
        && !stoppedAtLineLimit
        && !stoppedBeforeRange
        && collected.length < maxLines
      ) {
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
    .sort((a, b) => a.timeMs - b.timeMs || b.scanOrder - a.scanOrder)
    .map(({ time, line }) => ({ time, line }));
  return result;
}
