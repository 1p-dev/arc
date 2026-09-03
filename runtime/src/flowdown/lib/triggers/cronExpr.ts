/**
 * Minimal 5-field cron expression parser.
 *
 * Format: "minute hour day-of-month month day-of-week"
 *   minute       0-59
 *   hour         0-23
 *   day-of-month 1-31
 *   month        1-12 or JAN-DEC (case-insensitive)
 *   day-of-week  0-6 (0 = Sunday) or SUN-SAT
 *
 * Supported value syntaxes per field:
 *   *            any
 *   N            literal
 *   N,M,O        list
 *   N-M          range (inclusive)
 *   *\/N          step from min
 *   N/M          step M starting at N
 *   JAN-FRI etc  named aliases (months + weekdays)
 *
 * Not supported: L, W, #, ? (quartz extensions). Out of scope for v1.
 *
 * The parser returns a `CronSchedule` object; call `nextFireMs(schedule, afterMs)`
 * to get the next fire time in epoch milliseconds. Implementation is a
 * direct "does this minute match the mask" scan -- simple and correct.
 */

export interface CronSchedule {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>; // 1-12
  dow: Set<number>; // 0-6 (Sunday = 0)
  /** Original string for debug + UI. */
  source: string;
  /** Optional IANA timezone name; null means host local. */
  timezone?: string | null;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

/**
 * Parse a cron expression. Throws on syntax errors so the caller can
 * surface a lint/registration error with a useful message.
 */
export function parseCron(source: string, timezone?: string | null): CronSchedule {
  const fields = source.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields (got ${fields.length}): "${source}"`);
  }
  const [minute, hour, dom, month, dow] = fields;
  return {
    minute: parseField(minute, 0, 59),
    hour: parseField(hour, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(month, 1, 12, MONTH_NAMES),
    dow: parseField(dow, 0, 6, DOW_NAMES),
    source,
    timezone: timezone ?? null,
  };
}

function parseField(field: string, min: number, max: number, aliases: Record<string, number> = {}): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    addPart(part.trim(), min, max, aliases, out);
  }
  return out;
}

function addPart(part: string, min: number, max: number, aliases: Record<string, number>, out: Set<number>): void {
  // Step: x/N or */N or N-M/N
  let step = 1;
  let base = part;
  const slashIdx = part.indexOf("/");
  if (slashIdx >= 0) {
    base = part.slice(0, slashIdx);
    step = parseInt(part.slice(slashIdx + 1), 10);
    if (!Number.isFinite(step) || step <= 0) {
      throw new Error(`invalid step in cron field "${part}"`);
    }
  }

  let start: number, end: number;
  if (base === "*") {
    start = min;
    end = max;
  } else if (base.includes("-")) {
    const [a, b] = base.split("-");
    start = resolveValue(a, aliases);
    end = resolveValue(b, aliases);
  } else {
    start = end = resolveValue(base, aliases);
  }

  if (start < min || end > max || start > end) {
    throw new Error(`cron field "${part}" outside range ${min}-${max}`);
  }

  for (let v = start; v <= end; v += step) {
    out.add(v);
  }
}

function resolveValue(token: string, aliases: Record<string, number>): number {
  const key = token.trim().toUpperCase();
  if (aliases[key] !== undefined) {
    return aliases[key];
  }
  const n = parseInt(token, 10);
  if (!Number.isFinite(n)) {
    throw new Error(`cron value "${token}" is not a number or known alias`);
  }
  return n;
}

/**
 * Return the next fire time strictly after `afterMs` (default: now).
 * Scans minute-by-minute; bounded to a year of attempts so a malformed
 * schedule that never matches throws rather than looping forever.
 *
 * Timezone handling: we use host-local time for now. IANA timezones can
 * be added later via Intl.DateTimeFormat; MVP keeps the implementation
 * small.
 */
export function nextFireMs(schedule: CronSchedule, afterMs: number = Date.now()): number {
  // Round up to the next minute so we always fire strictly after `afterMs`.
  let cursor = new Date(afterMs);
  cursor.setMilliseconds(0);
  cursor.setSeconds(0);
  cursor = new Date(cursor.getTime() + 60_000);

  // Upper bound: 366 * 24 * 60 minutes from the start. If we haven't
  // matched by then, the schedule is unsatisfiable.
  const maxIter = 366 * 24 * 60;
  for (let i = 0; i < maxIter; i++) {
    if (matches(schedule, cursor)) {
      return cursor.getTime();
    }
    cursor = new Date(cursor.getTime() + 60_000);
  }
  throw new Error(`cron schedule "${schedule.source}" did not match any minute in the next year`);
}

function matches(s: CronSchedule, d: Date): boolean {
  if (!s.minute.has(d.getMinutes())) {
    return false;
  }
  if (!s.hour.has(d.getHours())) {
    return false;
  }
  if (!s.month.has(d.getMonth() + 1)) {
    return false;
  }
  // cron DOM/DOW have an OR semantic when both are restricted: a
  // match on either counts. If one is "*" (full set), use only the
  // other. Follows POSIX crontab spec.
  const domStar = isFull(s.dom, 1, 31);
  const dowStar = isFull(s.dow, 0, 6);
  const domMatch = s.dom.has(d.getDate());
  const dowMatch = s.dow.has(d.getDay());
  if (domStar && dowStar) {
    return true;
  }
  if (domStar) {
    return dowMatch;
  }
  if (dowStar) {
    return domMatch;
  }
  return domMatch || dowMatch;
}

function isFull(set: Set<number>, min: number, max: number): boolean {
  for (let i = min; i <= max; i++) {
    if (!set.has(i)) {
      return false;
    }
  }
  return true;
}
