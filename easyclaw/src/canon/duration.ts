/**
 * The one rule for saying how long is left, in words.
 *
 * There were three implementations of this rule and they disagreed about the
 * same instant. On mai, 2026-08-31, one account's usage window had 571.56 hours
 * left on it and the platform described that to the operator twice:
 *
 *   the trace card   "rate-limited, about 572 hours to go"
 *   the failover error   "usable again in about 24 days (05:00 UTC)"
 *
 * 572 hours is a number nobody converts while reading an error, and 24 days is
 * a day further out than the third copy (the UI's meter) would have said,
 * because that copy rounded days where the others floored them. Two surfaces,
 * one fact, two answers, neither obviously wrong on its own -- which is the
 * shape every drift in this repository has had.
 *
 * The rules are the UI's (`ui/src/lib/duration.ts`, `formatDurationSpan` with
 * style "countdown"), adopted rather than re-derived, because that file already
 * paid for them: it exists because FOUR copies of this rule once disagreed, and
 * three of them rendered a bare "1d" for anything from 24 to 47 hours.
 *
 *   - Round UP to the minute. "No more than N" is what a wait means; a rounded-
 *     down wait sends the reader back before the thing is ready.
 *   - Two units below a day -- at that range the smaller unit still changes
 *     what you do.
 *   - Plain days above two days. Past that the hours are decoration on a number
 *     nobody is going to sit out.
 *   - The hours reappear only inside the FINAL day, where "a day and 14 hours"
 *     is the difference between waiting up and going to bed.
 *
 * The UI cannot import this (separate package, no import path across the wire),
 * so `displacement.duration-parity.test.ts` runs both implementations over the
 * same spans and compares the units they name.
 */

const MINUTE_MS = 60_000;

/**
 * A remaining span as a phrase that can follow "is" or precede "to go":
 * "under a minute", "about 9 minutes", "about an hour and 30 minutes",
 * "about a day", "about a day and 1 hour", "about 23 days".
 *
 * The "about" is carried here rather than by callers so that the one case
 * without it -- a span too short to name -- cannot come out as "about under a
 * minute" at one call site and "under a minute" at another.
 */
export function formatApproxDuration(ms: number): string {
  const minutes = Math.ceil(ms / MINUTE_MS);
  if (minutes < 1) {
    return "under a minute";
  }
  if (minutes < 60) {
    return minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const remainingMinutes = minutes % 60;
    const hourPart = hours === 1 ? "an hour" : `${hours} hours`;
    if (remainingMinutes === 0) {
      return `about ${hourPart}`;
    }
    return `about ${hourPart} and ${remainingMinutes} minute${remainingMinutes === 1 ? "" : "s"}`;
  }
  const days = Math.floor(hours / 24);
  if (days >= 2) {
    return `about ${days} days`;
  }
  const remainingHours = hours % 24;
  if (remainingHours === 0) {
    return "about a day";
  }
  return `about a day and ${remainingHours} hour${remainingHours === 1 ? "" : "s"}`;
}
