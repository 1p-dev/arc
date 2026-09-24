import { type TimeFormatPreference, formatUserTime, resolveUserTimeFormat } from "./date-time.js";

const AGENT_REQUEST_TIME_BUCKET_MS = 60_000;
const AGENT_TIME_CONTEXT_MINUTE_PATTERN =
  /\[system\] time: (\d{1,2}:\d{2})(?::\d{2})?(am|pm) (\d{1,2}\/[A-Z][a-z]{2}\/\d{4} [A-Za-z0-9_+\-/]+) \[\/system\]/;
const SHORT_UTC_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export type CronStyleNow = {
  /** The zone the time is in: the one the caller passed, else UTC. */
  timeZone: string;
  formattedTime: string;
  timeLine: string;
};

type TimeConfigLike = {
  agents?: {
    defaults?: {
      timeFormat?: TimeFormatPreference;
    };
  };
};

function resolveAgentRequestTimeBucket(nowMs: number): number {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError(`Invalid agent request time: ${nowMs}`);
  }
  return Math.floor(nowMs / AGENT_REQUEST_TIME_BUCKET_MS) * AGENT_REQUEST_TIME_BUCKET_MS;
}

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of `date` in `timeZone`, or undefined when Intl refuses the zone. */
function zonedFields(
  date: Date,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } | undefined {
  let formatter = zonedFormatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
    } catch {
      return undefined;
    }
    zonedFormatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/**
 * Compact time with second precision, in `timeZone` when given and in UTC
 * otherwise, named at the end either way. Never the host's zone. Callers pass
 * `operatorTimeZoneForTurn` (`prompt/operator-section.ts`), which is the
 * operator's zone for a turn that may know it and undefined for a sandboxed
 * agent or a chat another instance started.
 */
export function formatAgentRequestTime(nowMs: number, timeZone?: string): string {
  const date = new Date(nowMs);
  if (!Number.isFinite(nowMs) || Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid agent request time: ${nowMs}`);
  }

  const zoned = timeZone && timeZone !== "UTC" ? zonedFields(date, timeZone) : undefined;
  const fields = zoned ?? {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
  const zoneName = zoned && timeZone ? timeZone : "UTC";
  const hour12 = fields.hour % 12 || 12;
  const minute = String(fields.minute).padStart(2, "0");
  const second = String(fields.second).padStart(2, "0");
  const meridiem = fields.hour < 12 ? "am" : "pm";
  return `${hour12}:${minute}:${second}${meridiem} ${fields.day}/${SHORT_UTC_MONTHS[fields.month - 1]}/${fields.year} ${zoneName}`;
}

/** Hidden suffix context for a turn. Keep this out of every base/system prompt. */
export function buildAgentRequestTimeContext(nowMs: number, timeZone?: string): string {
  return `[system] time: ${formatAgentRequestTime(nowMs, timeZone)} [/system]`;
}

/**
 * Hidden context for an agent reply. Opening replies are always dated; later
 * replies add a new suffix only after the minute changes.
 */
export function buildAgentReplyTimeContext(params: {
  previousTimestampMs: number;
  replyTimestampMs: number;
  force?: boolean;
  timeZone?: string;
}): string | undefined {
  const isSameMinute =
    resolveAgentRequestTimeBucket(params.previousTimestampMs) ===
    resolveAgentRequestTimeBucket(params.replyTimestampMs);
  const reply = buildAgentRequestTimeContext(params.replyTimestampMs, params.timeZone);
  return params.force === true || !isSameMinute ? reply : undefined;
}

/** Compare old or second-precision hidden time blocks by their minute and zone. */
export function areAgentTimeContextsInSameMinute(first: string | undefined, second: string): boolean {
  const firstMatch = first?.match(AGENT_TIME_CONTEXT_MINUTE_PATTERN);
  const secondMatch = second.match(AGENT_TIME_CONTEXT_MINUTE_PATTERN);
  if (!firstMatch || !secondMatch) {
    return false;
  }
  return `${firstMatch[1]}${firstMatch[2]} ${firstMatch[3]}` === `${secondMatch[1]}${secondMatch[2]} ${secondMatch[3]}`;
}

/** Assemble the newest non-base prompt suffix for CLI and ACP backends. */
export function buildAgentTurnPromptWithTimeContext(params: {
  requestSystemContext?: string;
  prompt: string;
  requestTimestampMs: number;
  replyTimestampMs: number;
  forceReplyTimestamp?: boolean;
  /** The zone the reply's time is printed in (`operatorTimeZoneForTurn`); UTC when absent. */
  timeZone?: string;
}): string {
  const replySystemContext = buildAgentReplyTimeContext({
    previousTimestampMs: params.requestTimestampMs,
    replyTimestampMs: params.replyTimestampMs,
    force: params.forceReplyTimestamp,
    timeZone: params.timeZone,
  });
  return [params.requestSystemContext, params.prompt, replySystemContext].filter(Boolean).join("\n\n");
}

/**
 * The `Current time:` line a scheduled or unattended run starts with, in
 * `timeZone` and naming it. Callers pass `operatorTimeZoneForTurn`
 * (`prompt/operator-section.ts`): the operator's zone for their own agents,
 * nothing for a sandboxed agent or a chat another instance started, which
 * prints UTC. Never the host's zone.
 */
export function resolveCronStyleNow(cfg: TimeConfigLike, nowMs: number, timeZone?: string): CronStyleNow {
  const zone = timeZone ?? "UTC";
  const userTimeFormat = resolveUserTimeFormat(cfg.agents?.defaults?.timeFormat);
  const formattedTime = formatUserTime(new Date(nowMs), zone, userTimeFormat) ?? new Date(nowMs).toISOString();
  const utcTime = new Date(nowMs).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const timeLine = `Current time: ${formattedTime} (${zone}) / ${utcTime}`;
  return { timeZone: zone, formattedTime, timeLine };
}

/** `text` with the `Current time:` line appended, in `timeZone` (see `resolveCronStyleNow`). */
export function appendCronStyleCurrentTimeLine(text: string, cfg: TimeConfigLike, nowMs: number, timeZone?: string) {
  const base = text.trimEnd();
  if (!base || base.includes("Current time:")) {
    return base;
  }
  const { timeLine } = resolveCronStyleNow(cfg, nowMs, timeZone);
  return `${base}\n${timeLine}`;
}
