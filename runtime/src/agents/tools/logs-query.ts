// logs_query -- query the same bounded Player One JSONL log source that backs
// the System Logs page. Player One owns file discovery and rollover reads; this
// tool only parses records, applies diagnostic filters, and bounds its output.

import { textFromUnknown } from "../../shared/unknown-text.js";
import { toolErrorResult } from "./registry/tool-result.js";
import { LogsQueryInput } from "./registry/tool-schemas.js";

const DEFAULT_SINCE = "1h";
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
/**
 * Byte budget for a recent window (no `until`, at most two hours back). The
 * reader walks the file backwards from its end, so this is how far into the
 * past a query can see: at 2 MB a busy tenant's `since: "30m"` by-job query
 * ended a few minutes back with `rangeStartReached: false` on every call
 * (0.3.230 shakedown, abnormality 11), while a `since: "3h"` query on the same
 * file was already allowed the historical 200 MB. The budget is read in 64 KB
 * chunks with the loop yielded between them; the matching records are what
 * is kept, so a filtered query costs I/O and parsing, not memory.
 */
const RECENT_SOURCE_MAX_BYTES = 32_000_000;
const HISTORICAL_SOURCE_MAX_BYTES = 200_000_000;
const SOURCE_MAX_LINES = 20_000;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_MESSAGE_CHARS = 4_096;
const MAX_RAW_CHARS = 2_048;
const MAX_FIELD_VALUE_CHARS = 1_024;
const MAX_CUSTOM_FIELDS = 24;

type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "unknown";

export type RecentLogLinesResult = {
  available: boolean;
  lines: Array<{ time: string; line: string }>;
  scannedBytes: number;
  filesScanned: number;
  candidateFiles: number;
  scanTruncated: boolean;
  readErrors: number;
  rangeStartReached: boolean;
};

export type LogsQueryDependencies = {
  readRecentLines: (params: {
    sinceMs: number;
    untilMs?: number;
    maxBytes?: number;
    maxLines?: number;
    selectLine?: (line: { time: string; line: string }) => boolean;
  }) => Promise<RecentLogLinesResult>;
  now?: () => number | Date;
};

interface ParsedLine {
  ts: string;
  level: LogLevel;
  subsystem?: string;
  component?: string;
  evt?: string;
  job?: string;
  run?: string;
  task?: string;
  session?: string;
  fields: Record<string, string>;
  message?: string;
  raw: string;
}

interface Filters {
  job?: string;
  run?: string;
  task?: string;
  component?: string;
  evt?: string;
  level?: "info" | "warn" | "error";
}

const LEVEL_ORDER: Record<LogLevel, number> = {
  unknown: 0,
  trace: 1,
  debug: 2,
  info: 3,
  warn: 4,
  error: 5,
  fatal: 6,
};

function truncate(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, Math.max(0, maxChars - 1))}…` : value;
}

function resolveNow(now: LogsQueryDependencies["now"]): number {
  const value = now?.() ?? Date.now();
  return value instanceof Date ? value.getTime() : value;
}

function parseTimePoint(input: unknown, nowMs: number): number | null {
  if (typeof input !== "string" || !input.trim()) {
    return null;
  }
  const value = input.trim();
  const relative = value.match(/^(\d+)\s*(s|sec|m|min|h|hour|d|day)s?$/i);
  let sinceMs: number;

  if (relative) {
    const count = Number(relative[1]);
    const unit = relative[2]?.toLowerCase() ?? "";
    const multiplier = unit.startsWith("s")
      ? 1_000
      : unit.startsWith("m")
        ? 60_000
        : unit.startsWith("h")
          ? 3_600_000
          : 86_400_000;
    sinceMs = nowMs - count * multiplier;
  } else {
    // Require an explicit timezone so the same query means the same instant
    // regardless of the host's locale.
    if (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      return null;
    }
    sinceMs = Date.parse(value);
  }

  if (!Number.isFinite(sinceMs) || sinceMs < 0 || sinceMs > nowMs) {
    return null;
  }
  return sinceMs;
}

/** Parse the key=value shape emitted by createTaggedLogger. */
function parseKv(body: string): { kv: Record<string, string>; trailing: string } {
  const kv: Record<string, string> = {};
  let i = 0;
  while (i < body.length) {
    while (i < body.length && body[i] === " ") {
      i += 1;
    }
    const keyStart = i;
    while (i < body.length && body[i] !== "=" && body[i] !== " ") {
      i += 1;
    }
    if (i >= body.length || body[i] !== "=") {
      return { kv, trailing: body.slice(keyStart).trim() };
    }
    const key = body.slice(keyStart, i);
    i += 1;
    let value = "";
    if (body[i] === '"') {
      i += 1;
      while (i < body.length && body[i] !== '"') {
        if (body[i] === "\\" && i + 1 < body.length) {
          value += body[i + 1];
          i += 2;
        } else {
          value += body[i] ?? "";
          i += 1;
        }
      }
      if (body[i] === '"') {
        i += 1;
      }
    } else {
      const valueStart = i;
      while (i < body.length && body[i] !== " ") {
        i += 1;
      }
      value = body.slice(valueStart, i);
    }
    if (key) {
      kv[key] = value;
    }
  }
  return { kv, trailing: "" };
}

function parseContext(value: unknown): { subsystem?: string; module?: string } {
  if (typeof value !== "string") {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return {
      subsystem: typeof parsed.subsystem === "string" ? parsed.subsystem : undefined,
      module: typeof parsed.module === "string" ? parsed.module : undefined,
    };
  } catch {
    return {};
  }
}

function normaliseLevel(value: unknown): LogLevel {
  if (typeof value !== "string") {
    return "unknown";
  }
  const level = value.toLowerCase() as LogLevel;
  return level in LEVEL_ORDER ? level : "unknown";
}

function renderArgument(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return null;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return textFromUnknown(value);
  }
}

function parseOuterLine(rawOuter: string, readerTime: string): ParsedLine | null {
  let outer: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawOuter) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    outer = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const meta = outer._meta && typeof outer._meta === "object" ? (outer._meta as Record<string, unknown>) : undefined;
  const timestamp =
    typeof outer.time === "string" ? outer.time : typeof meta?.date === "string" ? meta.date : readerTime;
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return null;
  }

  const contextFromZero = parseContext(outer["0"]);
  const contextFromMeta = parseContext(meta?.name);
  const subsystem =
    contextFromZero.subsystem ?? contextFromZero.module ?? contextFromMeta.subsystem ?? contextFromMeta.module;

  const numericKeys = Object.keys(outer)
    .filter((key) => /^\d+$/.test(key))
    .toSorted((a, b) => Number(a) - Number(b));
  const rendered: string[] = [];
  let taggedRaw: string | undefined;
  for (const key of numericKeys) {
    const value = outer[key];
    if (key === "0" && (contextFromZero.subsystem || contextFromZero.module)) {
      continue;
    }
    const part = renderArgument(value);
    if (!part) {
      continue;
    }
    rendered.push(part);
    if (!taggedRaw && /^\[[^\]]+\]\s+lvl=/.test(part)) {
      taggedRaw = part;
    }
  }

  const generalMessage = rendered.length > 0 ? rendered.join(" ") : undefined;
  let level = normaliseLevel(meta?.logLevelName ?? meta?.level);
  let component: string | undefined;
  let evt: string | undefined;
  let job: string | undefined;
  let run: string | undefined;
  let task: string | undefined;
  let session: string | undefined;
  let fields: Record<string, string> = {};
  let message = generalMessage;

  if (taggedRaw) {
    const match = taggedRaw.match(/^\[([^\]]+)\]\s+(.*)$/);
    if (match) {
      component = match[1];
      const { kv, trailing } = parseKv(match[2] ?? "");
      if (kv.evt) {
        evt = kv.evt;
        job = kv.job;
        run = kv.run;
        task = kv.task;
        session = kv.session;
        const taggedLevel = normaliseLevel(kv.lvl);
        if (taggedLevel !== "unknown") {
          level = taggedLevel;
        }
        const wellKnown = new Set(["lvl", "evt", "job", "run", "task", "session"]);
        fields = Object.fromEntries(
          Object.entries(kv)
            .filter(([key]) => !wellKnown.has(key))
            .slice(0, MAX_CUSTOM_FIELDS)
            .map(([key, value]) => [key, truncate(value, MAX_FIELD_VALUE_CHARS)]),
        );
        message = trailing || generalMessage;
      } else {
        component = undefined;
      }
    }
  }

  const raw = taggedRaw ?? generalMessage ?? rawOuter;
  return {
    ts: new Date(timestampMs).toISOString(),
    level,
    subsystem,
    component,
    evt,
    job,
    run,
    task,
    session,
    fields,
    message: message ? truncate(message, MAX_MESSAGE_CHARS) : undefined,
    raw: truncate(raw, MAX_RAW_CHARS),
  };
}

/** Match a full id against the 8-character form emitted by the logger, or vice versa. */
function matchesId(filter: string | undefined, value: string | undefined): boolean {
  if (!filter) {
    return true;
  }
  if (!value) {
    return false;
  }
  const wanted = filter.toLowerCase();
  const actual = value.toLowerCase();
  return wanted === actual || (wanted.length >= 8 && actual.length >= 8 && wanted.slice(0, 8) === actual.slice(0, 8));
}

function applyFilters(line: ParsedLine, filters: Filters): boolean {
  if (filters.component && line.component !== filters.component && line.subsystem !== filters.component) {
    return false;
  }
  if (filters.evt && line.evt !== filters.evt) {
    return false;
  }
  if (!matchesId(filters.job, line.job)) {
    return false;
  }
  if (!matchesId(filters.run, line.run)) {
    return false;
  }
  if (!matchesId(filters.task, line.task)) {
    return false;
  }
  if (filters.level && LEVEL_ORDER[line.level] < LEVEL_ORDER[filters.level]) {
    return false;
  }
  return true;
}

function clampLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_LIMIT;
  }
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(value)));
}

export function createLogsQueryTool(dependencies: LogsQueryDependencies) {
  return {
    name: "logs_query",
    label: "Query System Logs",
    description:
      "Query current or historical ranges from the same bounded Player One runtime and plugin log source shown on the System Logs page. Filter by level or subsystem/component, and narrow tagged plugin records by job, run, task, or event. The scan is bounded: when scan.rangeStartReached is false the read stopped short of since, note says where (scan.reachedBackTo), and setting until there pages further back.",
    parameters: LogsQueryInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const nowMs = resolveNow(dependencies.now);
      const sinceMs = parseTimePoint(
        typeof params.since === "string" && params.since.trim() ? params.since : DEFAULT_SINCE,
        nowMs,
      );
      const untilMs = params.until === undefined ? nowMs : parseTimePoint(params.until, nowMs);
      if (sinceMs === null || untilMs === null || sinceMs >= untilMs) {
        return toolErrorResult(
          "invalid_time_range",
          "since and until must form a non-empty range. Each accepts a relative point such as 30m, 12h, or 1d ago, or a timezone-bearing ISO 8601 timestamp; until defaults to now.",
        );
      }

      const filters: Filters = {
        job: typeof params.job === "string" ? params.job : undefined,
        run: typeof params.run === "string" ? params.run : undefined,
        task: typeof params.task === "string" ? params.task : undefined,
        component: typeof params.component === "string" ? params.component : undefined,
        evt: typeof params.evt === "string" ? params.evt : undefined,
        level:
          params.level === "info" || params.level === "warn" || params.level === "error" ? params.level : undefined,
      };
      const limit = clampLimit(params.limit);
      const historicalRange = params.until !== undefined || nowMs - sinceMs > 2 * 60 * 60 * 1_000;
      const budgetBytes = historicalRange ? HISTORICAL_SOURCE_MAX_BYTES : RECENT_SOURCE_MAX_BYTES;
      // How far back the scan actually got: the oldest in-window record it
      // parsed, whether or not the filters kept it. When the budget runs out
      // before `since`, this is the point the caller pages back from.
      let reachedBackMs = Number.POSITIVE_INFINITY;
      const noteReached = (timestamp: number) => {
        if (timestamp >= sinceMs && timestamp < untilMs && timestamp < reachedBackMs) {
          reachedBackMs = timestamp;
        }
      };
      const selectLine = (item: { time: string; line: string }) => {
        const parsed = parseOuterLine(item.line, item.time);
        if (!parsed) {
          return false;
        }
        const timestamp = Date.parse(parsed.ts);
        noteReached(timestamp);
        return timestamp >= sinceMs && timestamp < untilMs && applyFilters(parsed, filters);
      };

      let source: RecentLogLinesResult;
      try {
        source = await dependencies.readRecentLines({
          sinceMs,
          untilMs: params.until === undefined ? undefined : untilMs,
          maxBytes: budgetBytes,
          maxLines: SOURCE_MAX_LINES,
          selectLine,
        });
      } catch {
        return toolErrorResult("logs_unavailable", "The Player One log source could not be read.");
      }
      if (!source.available) {
        return toolErrorResult("logs_unavailable", "No Player One log file is currently available.");
      }

      let totalMatched = 0;
      const entries: ParsedLine[] = [];
      for (const item of source.lines) {
        const parsed = parseOuterLine(item.line, item.time);
        const timestamp = parsed ? Date.parse(parsed.ts) : Number.NaN;
        if (parsed) {
          noteReached(timestamp);
        }
        if (!parsed || timestamp < sinceMs || timestamp >= untilMs || !applyFilters(parsed, filters)) {
          continue;
        }
        totalMatched += 1;
        entries.push(parsed);
        if (entries.length > limit) {
          entries.shift();
        }
      }

      const scanIncomplete = source.scanTruncated || source.readErrors > 0 || !source.rangeStartReached;
      const since = new Date(sinceMs).toISOString();
      const reachedBackTo = Number.isFinite(reachedBackMs) ? new Date(reachedBackMs).toISOString() : null;
      const scan = {
        scannedBytes: source.scannedBytes,
        filesScanned: source.filesScanned,
        candidateFiles: source.candidateFiles,
        readErrors: source.readErrors,
        truncated: source.scanTruncated,
        rangeStartReached: source.rangeStartReached,
        budgetBytes,
        reachedBackTo,
      };
      // When the scan stopped short of `since`, say so in words, say WHY, and
      // say where, so the caller pages back from that point rather than reading
      // an empty tail as "no such records". The why is the part that has to be
      // earned: a window reaching before the log's own first record is the
      // source running out, not a limit cutting the read, and saying "the
      // budget or the cap ran out" there sent the 0.3.231 tenant read hunting
      // for a limit that had spent 1.3 MB of 32 and 1,866 records of 20,000
      // (delta-231 abnormality A1). A limit is named only when it was reached.
      const budgetMb = Math.round(budgetBytes / 1_000_000);
      const stoppedAt = reachedBackTo ? `at ${reachedBackTo}` : "before any record in the window was parsed";
      let note: string | undefined;
      if (source.rangeStartReached) {
        note = undefined;
      } else if (!source.scanTruncated && source.readErrors === 0) {
        // Every candidate file was read to its start and no record older than
        // `since` exists: the window simply begins before the log does. On a
        // rolling log that is the ordinary case after a restart, because the
        // current file starts at the last boot and the previous process's file
        // is not a candidate.
        note = `The scan reached the start of the log source ${stoppedAt}, short of since=${since}: the log begins there, so there are no older records to read (a rolling log file starts at the last boot, and an earlier process's file is not a candidate). The ${budgetMb} MB read budget and the ${SOURCE_MAX_LINES} record cap did not cut this read (${source.scannedBytes} bytes, ${source.lines.length} records scanned). Paging further back with until will not return more.`;
      } else {
        const budgetSpent = source.scannedBytes >= budgetBytes;
        const capSpent = source.lines.length >= SOURCE_MAX_LINES;
        let cause: string;
        if (!source.scanTruncated) {
          cause = `the log source could not be fully read (${source.readErrors} read error${source.readErrors === 1 ? "" : "s"})`;
        } else if (budgetSpent && capSpent) {
          cause = `the ${budgetMb} MB read budget and the ${SOURCE_MAX_LINES} record cap were both reached`;
        } else if (budgetSpent) {
          cause = `the ${budgetMb} MB read budget ran out first`;
        } else if (capSpent) {
          cause = `the ${SOURCE_MAX_LINES} record cap ran out first`;
        } else {
          cause = `the ${budgetMb} MB read budget or the ${SOURCE_MAX_LINES} record cap ran out first`;
        }
        if (source.scanTruncated && source.readErrors > 0) {
          cause += `, and ${source.readErrors} file${source.readErrors === 1 ? "" : "s"} could not be read`;
        }
        note = `The scan stopped ${stoppedAt}, short of since=${since}: ${cause}. Records older than that were not read; set until to ${reachedBackTo ?? "the earliest time seen"} to page further back.`;
      }
      const payload = {
        source: "runtime-jsonl",
        since,
        until: new Date(untilMs).toISOString(),
        filters,
        totalMatched,
        returned: entries.length,
        complete: !scanIncomplete && totalMatched === entries.length,
        truncated: scanIncomplete || totalMatched > entries.length,
        scan,
        ...(note ? { note } : {}),
        entries,
      };

      let text = JSON.stringify(payload, null, 2);
      if (Buffer.byteLength(text, "utf8") > MAX_RESULT_BYTES) {
        const allEntries = payload.entries;
        let low = 0;
        let high = allEntries.length;
        let bestText = "";
        let bestEntries: ParsedLine[] = [];
        while (low <= high) {
          const count = Math.floor((low + high) / 2);
          const candidateEntries = count > 0 ? allEntries.slice(-count) : [];
          payload.entries = candidateEntries;
          payload.returned = candidateEntries.length;
          payload.complete = false;
          payload.truncated = true;
          const candidateText = JSON.stringify(payload, null, 2);
          if (Buffer.byteLength(candidateText, "utf8") <= MAX_RESULT_BYTES) {
            bestText = candidateText;
            bestEntries = candidateEntries;
            low = count + 1;
          } else {
            high = count - 1;
          }
        }
        payload.entries = bestEntries;
        payload.returned = bestEntries.length;
        text = bestText || JSON.stringify(payload, null, 2);
      }
      return { content: [{ type: "text" as const, text }] };
    },
  };
}
