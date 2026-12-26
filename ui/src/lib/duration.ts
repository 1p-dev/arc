/**
 * The one humaniser for every meter that shows a time.
 *
 * Operator: "for the ui meters, shouldnt they really recieve the full utc times
 * and humanise the time themselves, so they update naturally?" -- yes, and the
 * second half is the part that had been missing. A label rendered from a
 * pre-computed string, or from a `Date.now()` read at render time, is correct
 * once and then quietly ages: "Resets in 3h" stays "3h" for three hours unless
 * something else happens to re-render it.
 *
 * So every function here takes an absolute instant AND an explicit `now`. The
 * caller supplies `now` from a shared tick (see `useMinuteNow`), which makes
 * the label a pure function of two numbers: testable without mocking the clock,
 * timezone-independent, and re-rendered by the tick rather than by luck.
 *
 * WHY ONE FILE. There were four implementations of this rule when it was
 * written -- `formatCooldownRemaining`, `compactDuration`, its countdown twin,
 * and `formatResetTime` -- and they disagreed. Three emitted a bare "1d" for
 * anything from 24 to 47 hours, which is what the operator saw on a weekly
 * limit; one had just been fixed and the others had not. Four copies of a rule
 * is how a rule drifts, and the drift is invisible because each copy passes its
 * own tests.
 */

/**
 * What a duration is FOR, which decides how much precision it earns.
 *
 * `countdown` -- time remaining, something the reader acts on ("wait, or go and
 * do something else"). Two units, and never a bare "1d" while hours remain: at
 * that boundary a single unit stops answering the question and then says the
 * same thing for twenty-three more hours.
 *
 * `elapsed` -- time since something happened ("Updated 3d ago"). Nobody acts on
 * the hours in that, so a second unit is noise dressed as detail.
 */
export type DurationStyle = "countdown" | "elapsed";

const MINUTE_MS = 60_000;

/**
 * Rounding: a countdown rounds UP, an elapsed time rounds DOWN.
 *
 * This was briefly floor in both directions, changed to satisfy a pre-existing
 * `retrying in 3m` expectation. That was the wrong way round -- I let a failing
 * test change a behaviour instead of asking whether the test was right -- and a
 * fifth assertion site said so: a nine-minute cooldown rendered "Cooling 8m".
 *
 * The decisive case is not the arithmetic but what the label can never say. Any
 * measurable moment after a nine-minute cooldown starts, floor shows "8m", so a
 * meter can never display the value it was configured with, and understates the
 * wait by up to fifty-nine seconds. Ceil shows "9m" for the whole ninth minute:
 * "no more than nine minutes", which is what a countdown means. Overstating a
 * wait costs a reader some patience; understating it sends them back early to
 * something that is not ready.
 *
 * The `retrying in 3m05s -> 4m` case is the price, and it is the right price:
 * "up to 4 minutes" is true. That expectation was written against
 * `compactDuration`, an ELAPSED formatter reused for a countdown, so it encoded
 * elapsed semantics on a value that is counting down.
 */
function totalMinutes(ms: number, style: DurationStyle): number {
  return style === "countdown" ? Math.ceil(ms / MINUTE_MS) : Math.floor(ms / MINUTE_MS);
}

/**
 * A span of milliseconds as a compact label: "45s", "9m", "1h 30m", "23h",
 * "1d 2h". At most two units.
 *
 * Negative or zero spans return "" -- the caller decides what a finished
 * countdown says, because "expiring", "Now" and "just now" are three different
 * sentences and only the call site knows which it is in.
 */
export function formatDurationSpan(ms: number, style: DurationStyle): string {
  if (ms <= 0) return "";
  const seconds = Math.floor(ms / 1000);
  // Sub-minute: a countdown says "1m" (it is still ticking and "0m" would read
  // as done); an elapsed time can say the seconds honestly.
  if (seconds < 60) return style === "countdown" ? "1m" : `${seconds}s`;
  const minutes = totalMinutes(ms, style);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rem = minutes % 60;
    return style === "countdown" && rem ? `${hours}h ${rem}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  if (style !== "countdown") return `${days}d`;
  // Precision decays with distance, because usefulness does. Operator, on
  // seeing "5d 19h": "which is a bit silly, that should just say 5d - this is
  // for anything below 2d."
  //
  // Under two days the hours still change what you do -- "1d 0h" versus
  // "1d 14h" is the difference between waiting up and going to bed. Past that
  // they are decoration on a number nobody is going to sit out, so one unit.
  // Note "1d 0h" rather than "1d": inside the two-day band the second unit is
  // kept even at zero, so the label's SHAPE does not flicker as the hours tick
  // down through a day boundary.
  if (days >= 2) return `${days}d`;
  return `${days}d ${hours % 24}h`;
}

/** Time remaining until an absolute instant. `""` once it has passed. */
export function formatTimeUntil(instant: number, now: number): string {
  return formatDurationSpan(instant - now, "countdown");
}

/** Time since an absolute instant. `""` for an instant in the future. */
export function formatTimeSince(instant: number, now: number): string {
  return formatDurationSpan(now - instant, "elapsed");
}

/**
 * The same instant in the viewer's LOCAL time, for a hover title.
 *
 * Operator: "I guess on hover they could show the times in local time also."
 * The humanised label answers "how long"; this answers "when", which is the
 * question you ask when you are deciding whether to wait up for it. Same owner
 * as the label, so the two can never describe different instants.
 *
 * Deliberately local and NOT UTC: the wire carries UTC so the two ends agree,
 * but a person reading "resets at 09:00" wants their own 09:00. The zone
 * abbreviation is included so a screenshot in a thread is still unambiguous.
 */
export function formatLocalInstant(instant: number): string {
  const date = new Date(instant);
  const day = date.toLocaleDateString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
  });
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return `${day}, ${time}`;
}

/**
 * The same instant as a short local day and time, e.g. "Thu 08:00", for the
 * face of a label rather than its hover title.
 *
 * Operator, 2026-09-18, on the usage meters: "where it says the time till
 * expire also put (Thu 8.00am) etc after it ... the day/time when it renews".
 * A countdown answers "how long"; with a day or more to run, "when" is the
 * more useful half and should not need a hover to find. Locale-driven like its
 * long sibling, so the clock reads 8:00 AM or 08:00 as the viewer expects, and
 * without the date or the zone, which the hover title still carries.
 */
export function formatLocalDayTime(instant: number): string {
  const date = new Date(instant);
  const day = date.toLocaleDateString(undefined, { weekday: "short" });
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${day} ${time}`;
}

/** A date and time on the face of a label, in the viewer's own zone: "Sun 10 Jan, 23:59". The zone stays in the hover title. */
export function formatLocalDateTime(instant: number): string {
  const date = new Date(instant);
  const day = date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return `${day}, ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

/** A coming instant inside a sentence: "today at 18:50", "tomorrow at 09:00", "on Sat 26 Dec at 09:00". */
export function formatLocalDayAtTime(instant: number, now: number): string {
  const date = new Date(instant);
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = calendarDaysBefore(date, new Date(now));
  if (days === 0) return `today at ${time}`;
  if (days === -1) return `tomorrow at ${time}`;
  return `on ${date.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })} at ${time}`;
}

/** Label plus hover title for one instant, so a meter cannot show one and
 *  forget the other. `title` is always the absolute local time; `label` is
 *  empty once a countdown has passed, which the caller words itself. */
export function describeInstant(
  instant: number,
  now: number,
  style: DurationStyle,
): { label: string; title: string } {
  return {
    label:
      style === "countdown" ? formatTimeUntil(instant, now) : formatTimeSince(instant, now),
    title: formatLocalInstant(instant),
  };
}

const HOUR_MS = 60 * MINUTE_MS;

/** The words a relative time chooses, at the start of a line or in the middle of a sentence. */
const RELATIVE_WORDS = {
  start: { justNow: "Just now", yesterday: "Yesterday", tomorrow: "Tomorrow", in: "In" },
  middle: { justNow: "just now", yesterday: "yesterday", tomorrow: "tomorrow", in: "in" },
} as const;

function count(value: number, unit: string): string {
  return `${value} ${unit}${value === 1 ? "" : "s"}`;
}

/** Whole calendar days from `at` to `now` in the viewer's zone: 1 is yesterday, -1 tomorrow. */
function calendarDaysBefore(at: Date, now: Date): number {
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  // Rounded, because a day across a clock change is 23 or 25 hours long.
  return Math.round((day(now) - day(at)) / (24 * HOUR_MS));
}

/**
 * When something happened, or will, as a person says it: "Just now", "5 minutes
 * ago", "3 hours ago" (earlier today), "Yesterday at 19:08", "Tuesday at 19:08"
 * (in the last week), "3 Nov at 19:08" (this year), "3 Nov 2025". A later
 * instant reads the same way forwards: "In 5 minutes", "Tomorrow at 10:00". The
 * viewer's own zone and clock (24-hour or not, by their locale).
 *
 * Operator, 2026-11-15, on the Vault's Activity: "human readable time". The
 * exact instant goes beside it, in a tooltip (`formatExactInstant`), because
 * "Yesterday at 19:08" answers "when, roughly" and an audit sometimes needs
 * the second. `midSentence` lowercases the words this function chose ("expires
 * tomorrow at 10:00"), never a day or a month name.
 */
export function formatRelativeInstant(instant: number, now: number, { midSentence = false } = {}): string {
  const words = RELATIVE_WORDS[midSentence ? "middle" : "start"];
  const diff = now - instant;
  if (Math.abs(diff) < MINUTE_MS) return words.justNow;
  if (Math.abs(diff) < HOUR_MS) {
    const minutes = Math.floor(Math.abs(diff) / MINUTE_MS);
    return diff > 0 ? `${count(minutes, "minute")} ago` : `${words.in} ${count(minutes, "minute")}`;
  }
  const at = new Date(instant);
  const today = new Date(now);
  const days = calendarDaysBefore(at, today);
  if (days === 0) {
    const hours = Math.floor(Math.abs(diff) / HOUR_MS);
    return diff > 0 ? `${count(hours, "hour")} ago` : `${words.in} ${count(hours, "hour")}`;
  }
  const clock = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days === 1) return `${words.yesterday} at ${clock}`;
  if (days === -1) return `${words.tomorrow} at ${clock}`;
  if (Math.abs(days) < 7) return `${at.toLocaleDateString(undefined, { weekday: "long" })} at ${clock}`;
  if (at.getFullYear() === today.getFullYear()) {
    return `${at.toLocaleDateString(undefined, { day: "numeric", month: "short" })} at ${clock}`;
  }
  return at.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/**
 * The exact instant, to the second and with its zone, for the tooltip beside a
 * relative time and for a record's full details: "Sunday 15 November 2026 at
 * 19:08:08 CET". The viewer's locale and zone.
 */
export function formatExactInstant(instant: number): string {
  return new Date(instant).toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" });
}
