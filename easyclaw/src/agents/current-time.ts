import {
  type TimeFormatPreference,
  formatUserTime,
  resolveUserTimeFormat,
  resolveUserTimezone,
} from "./date-time.js";

const AGENT_REQUEST_TIME_BUCKET_MS = 60_000;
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

/** Compact UTC time that is byte-stable for one wall-clock minute. */
export function formatAgentRequestTime(nowMs: number): string {
  const bucketedMs =
    Math.floor(nowMs / AGENT_REQUEST_TIME_BUCKET_MS) * AGENT_REQUEST_TIME_BUCKET_MS;
  const date = new Date(bucketedMs);
  if (!Number.isFinite(nowMs) || Number.isNaN(date.getTime())) {
    throw new RangeError(`Invalid agent request time: ${nowMs}`);
  }

  const hour24 = date.getUTCHours();
  const hour12 = hour24 % 12 || 12;
  const minute = String(date.getUTCMinutes()).padStart(2, "0");
  const meridiem = hour24 < 12 ? "am" : "pm";
  return `${hour12}:${minute}${meridiem} ${date.getUTCDate()}/${SHORT_UTC_MONTHS[date.getUTCMonth()]}/${date.getUTCFullYear()} UTC`;
}

/** Hidden suffix context for a turn. Keep this out of every base/system prompt. */
export function buildAgentRequestTimeContext(nowMs: number): string {
  return `[system] time: ${formatAgentRequestTime(nowMs)} [/system]`;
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
