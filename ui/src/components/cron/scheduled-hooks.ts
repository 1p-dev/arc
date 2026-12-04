// The Scheduled pages' clock and refresh timers.

import { useEffect, useState } from "react";
import { useVisiblePolling } from "@/gateway/useVisiblePolling";

/**
 * The page's clock for relative times: each second while something runs (the
 * timed bar moves), else each minute. Nothing else re-renders on its own.
 */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ticking ? 1000 : 60_000);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
}

/** How long after a job's next run the page looks again, so the run has started. */
const AFTER_DUE_MS = 2_000;
/** setTimeout's ceiling (about 24.8 days). */
const MAX_TIMEOUT_MS = 2_147_000_000;

/**
 * Keeps the Scheduled pages current without polling while nothing happens.
 * Scheduled runs are not on the event stream, so the page arms one timer on
 * the nearest future next run and refreshes just after it; while a job runs
 * it refreshes every 5 seconds (every 30 once the run is two minutes old), so
 * the finished run and its outcome arrive without a press. A next run already
 * in the past arms nothing, so a stalled scheduler cannot make it spin.
 */
export function useScheduledAutoRefresh(jobs: Array<{ enabled: boolean; state: { nextRunAtMs?: number; runningAtMs?: number } }>, refresh: () => void) {
  const runningSince = jobs.reduce<number | null>((earliest, job) => {
    const at = job.state.runningAtMs;
    return at != null && (earliest === null || at < earliest) ? at : earliest;
  }, null);
  const nowAtRender = Date.now();
  const nextDue = jobs.reduce<number | null>((soonest, job) => {
    const next = job.state.nextRunAtMs;
    if (!job.enabled || next == null || next <= nowAtRender) return soonest;
    return soonest === null || next < soonest ? next : soonest;
  }, null);
  const runningLong = runningSince !== null && nowAtRender - runningSince > 120_000;

  useVisiblePolling(refresh, runningSince !== null, runningLong ? 30_000 : 5_000);

  useEffect(() => {
    if (runningSince !== null || nextDue === null) return;
    const delay = Math.min(Math.max(nextDue - Date.now() + AFTER_DUE_MS, AFTER_DUE_MS), MAX_TIMEOUT_MS);
    const id = setTimeout(refresh, delay);
    return () => clearTimeout(id);
  }, [runningSince, nextDue, refresh]);
}
