/**
 * Run a task at most once per window however often it is asked for: the one
 * shape every "read again because of an event" in the UI should go through,
 * so a burst of events costs one read, not one per event.
 *
 * - `leading: true`: the first request runs at once (after the current task
 *   turn, so a burst delivered together still folds), and requests during the
 *   window after it fold into one run at the window's end.
 * - `leading: false`: the first request opens the window and the run happens
 *   at its end, folding everything asked for meanwhile. The wait is fixed from
 *   the first request, so a steady stream still runs once per window.
 *
 * `cancel()` drops a run still waiting; nothing is pending after it.
 */
export interface ThrottledTask {
  request(): void;
  cancel(): void;
  /** Whether a run is waiting. */
  pending(): boolean;
}

export function createThrottledTask(
  run: () => void,
  options: { windowMs: number; leading: boolean },
): ThrottledTask {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastRunAt = Number.NEGATIVE_INFINITY;
  const fire = () => {
    timer = null;
    lastRunAt = Date.now();
    run();
  };
  return {
    request() {
      if (timer) return;
      const wait = options.leading
        ? Math.max(0, lastRunAt + options.windowMs - Date.now())
        : options.windowMs;
      timer = setTimeout(fire, wait);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    pending() {
      return timer !== null;
    },
  };
}
