import {
  type TimeFormatPreference,
  formatUserTime,
  resolveUserTimeFormat,
  resolveUserTimezone,
} from "./date-time.js";

const AGENT_REQUEST_TIME_BUCKET_MS = 60_000;
const AGENT_TIME_CONTEXT_MINUTE_PATTERN =
  /\[system\] time: (\d{1,2}:\d{2})(?::\d{2})?(am|pm) (\d{1,2}\/[A-Z][a-z]{2}\/\d{4} UTC) \[\/system\]/;
const SHORT_UTC_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export type CronStyleNow = {
  userTimezone: string;
  formattedTime: string;
  timeLine: string;
};

type TimeConfigLike = {
  agents?: {
    defaults?: {
      userTimezone?: string;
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

/** Compact UTC time with second precision. */
export function formatAgentRequestTime(nowMs: number): string {
  const date = new Date(nowMs);
  if (!Number.isFinite(nowMs) || Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid agent request time: ${nowMs}`);
  }

  const hour24 = date.getUTCHours();
  const hour12 = hour24 % 12 || 12;
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  const second = String(date.getUTCSeconds()).padStart(2, "0");
  const meridiem = hour24 < 12 ? "am" : "pm";
  return `${hour12}:${minute}:${second}${meridiem} ${date.getUTCDate()}/${SHORT_UTC_MONTHS[date.getUTCMonth()]}/${date.getUTCFullYear()} UTC`;
}

/** Hidden suffix context for a turn. Keep this out of every base/system prompt. */
export function buildAgentRequestTimeContext(nowMs: number): string {
  return `[system] time: ${formatAgentRequestTime(nowMs)} [/system]`;
}

/**
 * Hidden context for an agent reply. Opening replies are always dated; later
 * replies add a new suffix only after the UTC minute changes.
 */
export function buildAgentReplyTimeContext(params: {
  previousTimestampMs: number;
  replyTimestampMs: number;
  force?: boolean;
}): string | undefined {
  const isSameMinute =
    resolveAgentRequestTimeBucket(params.previousTimestampMs) ===
    resolveAgentRequestTimeBucket(params.replyTimestampMs);
  const reply = buildAgentRequestTimeContext(params.replyTimestampMs);
  return params.force === true || !isSameMinute ? reply : undefined;
}

/** Compare old or second-precision hidden time blocks by their UTC minute. */
export function areAgentTimeContextsInSameMinute(
  first: string | undefined,
  second: string,
): boolean {
  const firstMatch = first?.match(AGENT_TIME_CONTEXT_MINUTE_PATTERN);
  const secondMatch = second.match(AGENT_TIME_CONTEXT_MINUTE_PATTERN);
  if (!firstMatch || !secondMatch) {
    return false;
  }
  return (
    `${firstMatch[1]}${firstMatch[2]} ${firstMatch[3]}` ===
    `${secondMatch[1]}${secondMatch[2]} ${secondMatch[3]}`
  );
}

/** Assemble the newest non-base prompt suffix for CLI and ACP backends. */
export function buildAgentTurnPromptWithTimeContext(params: {
  requestSystemContext?: string;
  prompt: string;
  requestTimestampMs: number;
  replyTimestampMs: number;
  forceReplyTimestamp?: boolean;
}): string {
  const replySystemContext = buildAgentReplyTimeContext({
    previousTimestampMs: params.requestTimestampMs,
    replyTimestampMs: params.replyTimestampMs,
    force: params.forceReplyTimestamp,
  });
  return [params.requestSystemContext, params.prompt, replySystemContext]
    .filter(Boolean)
    .join("\n\n");
}

export function resolveCronStyleNow(cfg: TimeConfigLike, nowMs: number): CronStyleNow {
  const userTimezone = resolveUserTimezone(cfg.agents?.defaults?.userTimezone);
  const userTimeFormat = resolveUserTimeFormat(cfg.agents?.defaults?.timeFormat);
  const formattedTime =
    formatUserTime(new Date(nowMs), userTimezone, userTimeFormat) ?? new Date(nowMs).toISOString();
  const utcTime = new Date(nowMs).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const timeLine = `Current time: ${formattedTime} (${userTimezone}) / ${utcTime}`;
  return { userTimezone, formattedTime, timeLine };
}

export function appendCronStyleCurrentTimeLine(text: string, cfg: TimeConfigLike, nowMs: number) {
  const base = text.trimEnd();
  if (!base || base.includes("Current time:")) {
    return base;
  }
  const { timeLine } = resolveCronStyleNow(cfg, nowMs);
  return `${base}\n${timeLine}`;
}
