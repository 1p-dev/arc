/**
 * How long ago something happened, in its short form: "just now", "5m ago", "3h ago", "2d ago". A time ahead of this
 * browser's clock reads "just now"; no time at all is "". `lib/human-time.ts` is the longer form ("today 14:21").
 */
export function timeAgo(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs)) return "";
  return elapsedMs < MINUTE_MS ? "just now" : `${span(elapsedMs)} ago`;
}

export function relativeTime(at: string | number | null | undefined): string {
  return at ? timeAgo(elapsedSince(at)) : "";
}

/** A time either side of now, such as a trigger's last and next: "5m ago", "in 12s", "in 3h". No time is a dash. */
export function relativeToNow(at: number | null | undefined): string {
  if (!at) return "—";
  const ahead = -elapsedSince(at);
  if (ahead <= 0) return timeAgo(-ahead);
  return `in ${ahead < MINUTE_MS ? `${Math.floor(ahead / 1000)}s` : span(ahead)}`;
}

const MINUTE_MS = 60_000;

const elapsedSince = (at: string | number): number => Date.now() - new Date(at).getTime();

/** A minute or more, in its largest whole unit. */
function span(ms: number): string {
  const mins = Math.floor(ms / MINUTE_MS);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
