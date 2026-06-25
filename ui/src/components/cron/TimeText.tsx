import { formatRelative, formatClock, formatAbsolute } from "./cron-utils";

type Props = {
  ms?: number;
  /** Also show the local clock alongside the relative text ("in 5 min · 14:30"). Default true. */
  showClock?: boolean;
  className?: string;
};

/**
 * Renders a timestamp the way an operator wants to read it: the relative
 * distance ("in 5 min" / "2 min ago") plus the local clock, with the full
 * local date+time on hover. Time is load-bearing on the cron UI -- people need
 * to know at a glance when a job will fire and when it last ran.
 */
export default function TimeText({ ms, showClock = true, className }: Props) {
  if (!ms) return <span className={className}>—</span>;
  return (
    <span className={className} title={formatAbsolute(ms)}>
      {formatRelative(ms)}
      {showClock && <span className="text-muted-foreground"> · {formatClock(ms)}</span>}
    </span>
  );
}
