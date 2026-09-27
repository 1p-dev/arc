import { isValidTimeZone } from "../logging/timestamps.js";

/**
 * The `times` schedule: one job that runs at fixed clock times, by rules. Each
 * rule names its weekdays and its times, so "Monday at 14:00 and 16:00, and
 * Thursday at 13:00 and 20:00" is one job with two rules, not two jobs.
 *
 * This module owns the vocabulary and the one canonical form:
 * - `rules`: 1 to 24 of them, in the order given, with exact duplicates dropped;
 * - a rule's `times`: 1 to 24 zero-padded 24-hour `HH:MM`, unique and sorted;
 * - a rule's `days`: `mon`..`sun` in week order, absent for every day;
 * - `tz`: an IANA name, absent for the runtime's own zone (as for `cron`).
 *
 * The wire schema, the normalizer, the service and the evaluator all read the
 * rules from here. A flat `{times, days}` (one rule written inline) is accepted
 * on input and becomes one rule; it is never stored.
 */

export const CRON_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type CronWeekday = (typeof CRON_WEEKDAYS)[number];

/** Times in one rule: at most one per hour on average. */
export const CRON_TIMES_MAX = 24;
/** Rules in one schedule. */
export const CRON_TIMES_RULES_MAX = 24;

/** A 24-hour time of day, `00:00` to `23:59`. */
export const CRON_TIME_OF_DAY_PATTERN = "^([01][0-9]|2[0-3]):[0-5][0-9]$";

export type CronTimesRule = {
  /** The weekdays this rule runs on; absent means every day. */
  days?: CronWeekday[];
  /** `HH:MM`, 24-hour, unique and sorted. */
  times: string[];
};

export type CronTimesSchedule = {
  kind: "times";
  rules: CronTimesRule[];
  /** IANA timezone; absent means the runtime's timezone. */
  tz?: string;
};

const TIME_OF_DAY_RE = new RegExp(CRON_TIME_OF_DAY_PATTERN);
const LOOSE_TIME_OF_DAY_RE = /^(\d{1,2}):(\d{2})$/;
const WEEKDAYS_HINT = "mon, tue, wed, thu, fri, sat or sun (or 1 to 7, Monday = 1)";
const EXAMPLE = '{"rules":[{"days":["mon"],"times":["14:00","16:00"]},{"days":["thu"],"times":["13:00"]}]}';

export function isCronWeekday(value: unknown): value is CronWeekday {
  return typeof value === "string" && (CRON_WEEKDAYS as readonly string[]).includes(value);
}

function isTimeOfDay(value: unknown): value is string {
  return typeof value === "string" && TIME_OF_DAY_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** One rule in canonical form where it can be read; what cannot be read is kept for the refusal. */
function coerceRule(rule: unknown): unknown {
  if (!isRecord(rule)) {
    return rule;
  }
  const next: Record<string, unknown> = { ...rule };
  const rawTimes = typeof rule.times === "string" ? rule.times.split(/[\s,]+/).filter(Boolean) : rule.times;
  if (Array.isArray(rawTimes)) {
    const times = rawTimes.map(coerceTimeOfDay);
    next.times = times.every(isTimeOfDay) ? [...new Set(times)].toSorted() : times;
  }
  if ("days" in rule) {
    if (rule.days === undefined || rule.days === null) {
      delete next.days;
    } else if (Array.isArray(rule.days)) {
      const days = rule.days.map(coerceWeekday);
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
  return next;
}

/**
 * The lenient half: what a caller meant, in canonical form. Values that cannot
 * be read are passed through untouched, so the refusal names what was sent.
 * A flat `{times, days}` becomes one rule; a string of times (`"08:00, 17:30"`)
 * is read as a list.
 */
export function coerceCronTimesSchedule(schedule: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...schedule, kind: "times" };

  if (!("rules" in schedule) && "times" in schedule) {
    next.rules = [{ times: schedule.times, ...("days" in schedule ? { days: schedule.days } : {}) }];
    delete next.times;
    delete next.days;
  }

  if (Array.isArray(next.rules)) {
    const rules = next.rules.map(coerceRule);
    // An exact repeat of a rule adds nothing; a rule that overlaps another is
    // harmless (a time listed twice still runs once) and is left as written.
    const seen = new Set<string>();
    next.rules = rules.filter((rule) => {
      const key = JSON.stringify(rule);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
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

function describeRuleProblem(rule: unknown, path: string): string | undefined {
  if (!isRecord(rule)) {
    return `${path} is a rule: {"days":["mon"],"times":["14:00"]}, days optional`;
  }
  const extra = Object.keys(rule).filter((key) => key !== "days" && key !== "times");
  if (extra.length > 0) {
    return `${path} takes only days and times, not ${extra.join(", ")}`;
  }
  const { times, days } = rule;
  if (!Array.isArray(times) || times.length === 0) {
    return `${path}.times needs 1 to ${CRON_TIMES_MAX} times of day in 24-hour HH:MM, e.g. ["14:00","16:00"]`;
  }
  const badTime = times.find((entry) => !isTimeOfDay(entry));
  if (badTime !== undefined) {
    return `${path}.times: ${JSON.stringify(badTime)} is not a time of day; use 24-hour HH:MM from 00:00 to 23:59`;
  }
  if (times.length > CRON_TIMES_MAX) {
    return `${path}.times has ${times.length} times, and at most ${CRON_TIMES_MAX} are allowed; for a regular interval use kind "every", or a cron expression`;
  }
  if (new Set(times).size !== times.length) {
    return `${path}.times lists the same time twice; give each time once`;
  }
  for (let index = 1; index < times.length; index += 1) {
    if (String(times[index - 1]) > String(times[index])) {
      return `${path}.times must be in time order, earliest first`;
    }
  }
  if (days !== undefined) {
    if (!Array.isArray(days) || days.length === 0) {
      return `${path}.days lists the weekdays it runs on as ${WEEKDAYS_HINT}; leave it out to run every day`;
    }
    const badDay = days.find((entry) => !isCronWeekday(entry));
    if (badDay !== undefined) {
      return `${path}.days: ${JSON.stringify(badDay)} is not a weekday; use ${WEEKDAYS_HINT}`;
    }
    if (new Set(days).size !== days.length) {
      return `${path}.days lists the same weekday twice; give each day once`;
    }
  }
  return undefined;
}

/**
 * The strict half: why a `times` schedule cannot be accepted, in one sentence
 * that names the fix, or undefined when it can. Reads the schedule as sent;
 * run `coerceCronTimesSchedule` first to accept the lenient spellings.
 */
export function describeCronTimesScheduleProblem(schedule: Record<string, unknown>): string | undefined {
  const extra = Object.keys(schedule).filter((key) => !["kind", "rules", "tz"].includes(key));
  if (extra.length > 0) {
    return `schedule kind "times" takes only rules and tz, not ${extra.join(", ")}; the times are exact, so there is no stagger or anchor. e.g. ${EXAMPLE}`;
  }
  const { rules, tz } = schedule;
  if (!Array.isArray(rules) || rules.length === 0) {
    return `schedule.rules needs 1 to ${CRON_TIMES_RULES_MAX} rules, each with its times and optional weekdays, e.g. ${EXAMPLE}`;
  }
  if (rules.length > CRON_TIMES_RULES_MAX) {
    return `schedule.rules has ${rules.length} rules, and at most ${CRON_TIMES_RULES_MAX} are allowed`;
  }
  for (const [index, rule] of rules.entries()) {
    const problem = describeRuleProblem(rule, `schedule.rules[${index}]`);
    if (problem) {
      return problem;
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
 * gateway (a backup restore, an in-process tool) meets the same rules; the
 * evaluator reads stored schedules through it too.
 */
export function normalizeCronTimesSchedule(
  schedule: Record<string, unknown>,
): { ok: true; schedule: CronTimesSchedule } | { ok: false; message: string } {
  const coerced = coerceCronTimesSchedule(schedule);
  const problem = describeCronTimesScheduleProblem(coerced);
  if (problem) {
    return { ok: false, message: problem };
  }
  const rules = (coerced.rules as CronTimesRule[]).map((rule) => ({
    ...(rule.days ? { days: rule.days } : {}),
    times: rule.times,
  }));
  return {
    ok: true,
    schedule: { kind: "times", rules, ...(typeof coerced.tz === "string" ? { tz: coerced.tz } : {}) },
  };
}

/**
 * The croner patterns that together fire at exactly these times: per rule, one
 * pattern per distinct minute carrying every hour that minute is used in, so a
 * Monday rule of 14:00 and 16:00 is `0 14,16 * * 1`. Croner owns the calendar
 * arithmetic, DST included: a time that does not exist on a spring-forward day
 * fires once, an hour later, and a time that happens twice on a fall-back day
 * fires once.
 */
export function cronTimesPatterns(schedule: Pick<CronTimesSchedule, "rules">): string[] {
  const patterns = new Set<string>();
  for (const rule of schedule.rules) {
    // croner counts Sunday as 0; ISO puts it last.
    const dayOfWeek = rule.days?.length ? rule.days.map((day) => (CRON_WEEKDAYS.indexOf(day) + 1) % 7).join(",") : "*";
    const hoursByMinute = new Map<number, number[]>();
    for (const time of rule.times) {
      const [hour = 0, minute = 0] = time.split(":").map(Number);
      hoursByMinute.set(minute, [...(hoursByMinute.get(minute) ?? []), hour]);
    }
    for (const [minute, hours] of hoursByMinute) {
      patterns.add(`${minute} ${hours.join(",")} * * ${dayOfWeek}`);
    }
  }
  return [...patterns];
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

/** Weekdays as runs: three or more in a row read as a range ("Mon to Fri"). */
function describeWeekdays(days: CronWeekday[]): string {
  const chosen = new Set(days);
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
  return joinWithAnd(parts);
}

/**
 * A summary for the CLI and the fallback job name, one clause per rule:
 * `Mon 14:00 and 16:00; Thu 13:00 and 20:00`. A rule for every day is its times
 * alone. The dashboard builds its own in the browser's locale; this one is for
 * surfaces that are English already.
 */
export function describeCronTimesSchedule(schedule: Pick<CronTimesSchedule, "rules">): string {
  return schedule.rules
    .map((rule) => {
      const times = joinWithAnd(rule.times);
      return rule.days?.length ? `${describeWeekdays(rule.days)} ${times}` : times;
    })
    .join("; ");
}
