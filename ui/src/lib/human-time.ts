/**
 * Human time: a moment as a person says it, in the viewer's own time zone (Frank, 25 Nov 2026: "use 'human time' in
 * general"), never ISO or UTC:
 *
 * - under a minute, or after `now` (a clock out of step): "just now"
 * - under an hour: "1 min ago" to "59 min ago"
 * - under two hours: "an hour ago"
 * - the same day: "today 14:21"; the day before: "yesterday 09:40"
 * - earlier this year: "Mon 23 Nov"; another year: "23 Nov 2025"
 *
 * The exact moment goes on hover, as the title: `humanStamp`, "Tue 25 Nov 2026, 14:21:05".
 *
 * The live arc app is plain script that cannot import this, so it holds a twin (`when` and `stamp` in
 * `runtime/assets/apps/arc-live/dom.js`). `src/test/human-time-parity.test.ts` runs both on one table of moments.
 */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MINUTE_MS = 60_000;

/** Whether `ms` is a moment a Date can hold. */
function valid(ms: unknown): ms is number {
  return typeof ms === "number" && Number.isFinite(ms) && !Number.isNaN(new Date(ms).getTime());
}

const pad = (n: number): string => String(n).padStart(2, "0");

const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

const sameDay = (a: Date, b: Date): boolean => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** A moment as a person says it, in the viewer's own time. "" for anything that is not a moment. */
export function humanTime(ms: number, now: number = Date.now()): string {
  if (!valid(ms)) return "";
  const at = valid(now) ? now : Date.now();
  const minutes = (at - ms) / MINUTE_MS;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.floor(minutes)} min ago`;
  if (minutes < 120) return "an hour ago";
  const d = new Date(ms);
  const today = new Date(at);
  if (sameDay(d, today)) return `today ${clock(d)}`;
  if (sameDay(d, new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1))) return `yesterday ${clock(d)}`;
  if (d.getFullYear() === today.getFullYear()) return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** The exact moment, for a hover: "Tue 25 Nov 2026, 14:21:05", in the viewer's own time. "" for no moment. */
export function humanStamp(ms: number): string {
  if (!valid(ms)) return "";
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${clock(d)}:${pad(d.getSeconds())}`;
}

/** The machine-readable moment for a `<time datetime>`. "" for no moment. */
export function humanDateTime(ms: number): string {
  return valid(ms) ? new Date(ms).toISOString() : "";
}
