import { isValidTimeZone } from "../logging/timestamps.js";

/**
 * The `times` schedule: one job that runs at several fixed clock times a day,
 * optionally only on chosen weekdays, in a timezone.
 *
 * "At 08:00 and 17:30 on weekdays" used to take either a cron expression per
 * minute value or one job per time. This kind says it directly, and this module
 * owns its vocabulary and its one canonical form: times as zero-padded 24-hour
 * `HH:MM`, unique and sorted; weekdays as `mon`..`sun` in week order, absent for
 * every day; `tz` an IANA name, absent for the runtime's own zone (as for
 * `cron`). The wire schema, the normalizer, the service and the evaluator all
 * read the rules from here.
 */

export const CRON_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type CronWeekday = (typeof CRON_WEEKDAYS)[number];

/** At most one per hour on average; more than that is an `every` or `cron` job. */
export const CRON_TIMES_MAX = 24;

/** A 24-hour time of day, `00:00` to `23:59`. */
export const CRON_TIME_OF_DAY_PATTERN = "^([01][0-9]|2[0-3]):[0-5][0-9]$";

export type CronTimesSchedule = {
  kind: "times";
  /** `HH:MM`, 24-hour, unique and sorted. */
  times: string[];
  /** The weekdays it runs on; absent means every day. */
  days?: CronWeekday[];
  /** IANA timezone; absent means the runtime's timezone. */
  tz?: string;
};

const TIME_OF_DAY_RE = new RegExp(CRON_TIME_OF_DAY_PATTERN);
const LOOSE_TIME_OF_DAY_RE = /^(\d{1,2}):(\d{2})$/;

export function isCronWeekday(value: unknown): value is CronWeekday {
  return typeof value === "string" && (CRON_WEEKDAYS as readonly string[]).includes(value);
}

function isTimeOfDay(value: unknown): value is string {
  return typeof value === "string" && TIME_OF_DAY_RE.test(value);
}

/** `"8:00"` becomes `"08:00"`; anything that is not a time is returned as given. */
function coerceTimeOfDay(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  const match = LOOSE_TIME_OF_DAY_RE.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const padded = `${match[1]?.padStart(2, "0")}:${match[2]}`;
  return isTimeOfDay(padded) ? padded : trimmed;
}

/** ISO weekday numbers, 1 (Monday) to 7 (Sunday), and any case of `mon`..`sun`. */
function coerceWeekday(value: unknown): unknown {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 7) {
    return CRON_WEEKDAYS[value - 1];
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return /^[1-7]$/.test(trimmed) ? CRON_WEEKDAYS[Number(trimmed) - 1] : trimmed;
  }
  return value;
}

/**
 * The lenient half: what a caller meant, in canonical form. Values that cannot
 * be read are passed through untouched, so the refusal names what was sent.
 * A string of times (`"08:00, 17:30"`) is read as a list.
 */
export function coerceCronTimesSchedule(schedule: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...schedule, kind: "times" };

  const rawTimes = typeof schedule.times === "string" ? schedule.times.split(/[\s,]+/).filter(Boolean) : schedule.times;
  if (Array.isArray(rawTimes)) {
    const times = rawTimes.map(coerceTimeOfDay);
    next.times = times.every(isTimeOfDay) ? [...new Set(times)].toSorted() : times;
  }

  if ("days" in schedule) {
    if (schedule.days === undefined || schedule.days === null) {
      delete next.days;
    } else if (Array.isArray(schedule.days)) {
      const days = schedule.days.map(coerceWeekday);
      if (days.length > 0 && days.every(isCronWeekday)) {
        const chosen = new Set(days);
        const ordered = CRON_WEEKDAYS.filter((day) => chosen.has(day));
        // Every day is no filter at all, and has one spelling: none.
        if (ordered.length === CRON_WEEKDAYS.length) {
          delete next.days;
        } else {
          next.days = ordered;
        }
      } else {
        next.days = days;
      }
    }
  }

  if (typeof schedule.tz === "string") {
    const tz = schedule.tz.trim();
    if (tz) {
      next.tz = tz;
    } else {
      delete next.tz;
    }
  }
  return next;
}

/**
 * The strict half: why a `times` schedule cannot be accepted, in one sentence
 * that names the fix, or undefined when it can. Reads the schedule as sent;
 * run `coerceCronTimesSchedule` first to accept the lenient spellings.
 */
export function describeCronTimesScheduleProblem(schedule: Record<string, unknown>): string | undefined {
  const { times, days, tz } = schedule;
  const example = 'e.g. ["08:00","17:30"]';
  if (!Array.isArray(times) || times.length === 0) {
    return `schedule.times needs 1 to ${CRON_TIMES_MAX} times of day in 24-hour HH:MM, ${example}`;
  }
  const badTime = times.find((entry) => !isTimeOfDay(entry));
  if (badTime !== undefined) {
    return `schedule.times: ${JSON.stringify(badTime)} is not a time of day; use 24-hour HH:MM from 00:00 to 23:59, ${example}`;
  }
  if (times.length > CRON_TIMES_MAX) {
    return `schedule.times has ${times.length} times, and at most ${CRON_TIMES_MAX} are allowed; for a regular interval use kind "every", or a cron expression`;
  }
  if (new Set(times).size !== times.length) {
    return "schedule.times lists the same time twice; give each time once";
  }
  for (let index = 1; index < times.length; index += 1) {
    if (String(times[index - 1]) > String(times[index])) {
      return "schedule.times must be in time order, earliest first";
    }
  }
  if (days !== undefined) {
    const weekdays = "mon, tue, wed, thu, fri, sat or sun (or 1 to 7, Monday = 1)";
    if (!Array.isArray(days) || days.length === 0) {
      return `schedule.days lists the weekdays it runs on as ${weekdays}; leave it out to run every day`;
    }
    const badDay = days.find((entry) => !isCronWeekday(entry));
    if (badDay !== undefined) {
      return `schedule.days: ${JSON.stringify(badDay)} is not a weekday; use ${weekdays}`;
    }
    if (new Set(days).size !== days.length) {
      return "schedule.days lists the same weekday twice; give each day once";
    }
  }
  if (tz !== undefined && (typeof tz !== "string" || !tz.trim() || !isValidTimeZone(tz.trim()))) {
    return `schedule.tz: ${JSON.stringify(tz)} is not a timezone; use an IANA name such as "Europe/London", or leave it out for the runtime's timezone`;
  }
  return undefined;
}

/**
 * A `times` schedule in canonical form, or the sentence refusing it. The
 * service calls this wherever a schedule is set, so a caller that skips the
 * gateway (a backup restore, an in-process tool) meets the same rules.
 */
export function normalizeCronTimesSchedule(
  schedule: Record<string, unknown>,
): { ok: true; schedule: CronTimesSchedule } | { ok: false; message: string } {
  const coerced = coerceCronTimesSchedule(schedule);
  const problem = describeCronTimesScheduleProblem(coerced);
  if (problem) {
    return { ok: false, message: problem };
  }
  const extra = Object.keys(coerced).filter((key) => !["kind", "times", "days", "tz"].includes(key));
  if (extra.length > 0) {
    return {
      ok: false,
      message: `schedule kind "times" takes only times, days and tz, not ${extra.join(", ")}; the times are exact, so there is no stagger or anchor`,
    };
  }
  return {
    ok: true,
    schedule: {
      kind: "times",
      times: coerced.times as string[],
      ...(coerced.days ? { days: coerced.days as CronWeekday[] } : {}),
      ...(typeof coerced.tz === "string" ? { tz: coerced.tz } : {}),
    },
  };
}

/**
 * The croner patterns that together fire at exactly these times: one per
 * distinct minute, carrying every hour that minute is used in, so 08:00, 12:00
 * and 17:30 are `0 8,12 * * *` and `30 17 * * *`. Croner owns the calendar
 * arithmetic, DST included: a time that does not exist on a spring-forward day
 * fires once, an hour later, and a time that happens twice on a fall-back day
 * fires once.
 */
export function cronTimesPatterns(schedule: Pick<CronTimesSchedule, "times" | "days">): string[] {
  // croner counts Sunday as 0; ISO puts it last.
  const dayOfWeek = schedule.days?.length
    ? schedule.days.map((day) => (CRON_WEEKDAYS.indexOf(day) + 1) % 7).join(",")
    : "*";
  const hoursByMinute = new Map<number, number[]>();
  for (const time of schedule.times) {
    const [hour = 0, minute = 0] = time.split(":").map(Number);
    hoursByMinute.set(minute, [...(hoursByMinute.get(minute) ?? []), hour]);
  }
  return [...hoursByMinute].map(([minute, hours]) => `${minute} ${hours.join(",")} * * ${dayOfWeek}`);
}

const WEEKDAY_LABELS: Record<CronWeekday, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

function joinWithAnd(items: string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * A summary for the CLI and the fallback job name: `08:00 and 17:30, Mon to Fri`.
 * The dashboard builds its own from the schedule in the browser's locale; this
 * one is for surfaces that are English already.
 */
export function describeCronTimesSchedule(schedule: Pick<CronTimesSchedule, "times" | "days">): string {
  const times = joinWithAnd(schedule.times);
  if (!schedule.days?.length) {
    return times;
  }
  const chosen = new Set(schedule.days);
  const parts: string[] = [];
  let run: CronWeekday[] = [];
  const closeRun = () => {
    const first = run[0];
    const last = run.at(-1);
    if (first && last && run.length >= 3) {
      parts.push(`${WEEKDAY_LABELS[first]} to ${WEEKDAY_LABELS[last]}`);
    } else {
      parts.push(...run.map((day) => WEEKDAY_LABELS[day]));
    }
    run = [];
  };
  for (const day of CRON_WEEKDAYS) {
    if (chosen.has(day)) {
      run.push(day);
    } else if (run.length > 0) {
      closeRun();
    }
  }
  if (run.length > 0) {
    closeRun();
  }
  return `${times}, ${joinWithAnd(parts)}`;
}
