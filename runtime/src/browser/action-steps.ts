import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Where a watched browser call spent its time, for the line the watchdog
 * writes when it abandons one. Each call has its own clock, carried by
 * AsyncLocalStorage, so calls running at once never share times.
 */
export type BrowserActionStep = "tab" | "connect" | "lookup" | "action";

const STEP_ORDER: readonly BrowserActionStep[] = ["tab", "connect", "lookup", "action"];

export type BrowserActionStepClock = {
  now: () => number;
  current?: BrowserActionStep;
  currentSinceMs: number;
  spentMs: Partial<Record<BrowserActionStep, number>>;
  /** The tab the call resolved to, for the log and for recovery: its id only, never its address or title. */
  resolvedTargetId?: string;
};

const clocks = new AsyncLocalStorage<BrowserActionStepClock>();

export function createBrowserActionStepClock(now: () => number = Date.now): BrowserActionStepClock {
  return { now, currentSinceMs: now(), spentMs: {} };
}

export function runWithBrowserActionStepClock<T>(clock: BrowserActionStepClock, run: () => Promise<T>): Promise<T> {
  return clocks.run(clock, run);
}

/** Close the step that was running and start `step`. Outside a watched call it does nothing, and it never throws. */
export function markBrowserActionStep(step: BrowserActionStep): void {
  try {
    const clock = clocks.getStore();
    if (!clock) {
      return;
    }
    const at = clock.now();
    if (clock.current) {
      clock.spentMs[clock.current] = (clock.spentMs[clock.current] ?? 0) + Math.max(0, at - clock.currentSinceMs);
    }
    clock.current = step;
    clock.currentSinceMs = at;
  } catch {
    // Timing is a diagnosis only; it must never fail the call.
  }
}

/** Note the tab a watched call resolved to. Outside a watched call it does nothing, and it never throws. */
export function noteBrowserActionTab(targetId: string | undefined): void {
  try {
    const clock = clocks.getStore();
    if (clock && targetId) {
      clock.resolvedTargetId = targetId;
    }
  } catch {
    // Diagnosis only.
  }
}

/** "tab=12ms connect=0ms lookup=10488ms running=lookup": the time each step took so far, and the step still running. */
export function describeBrowserActionSteps(clock: BrowserActionStepClock): string {
  try {
    const at = clock.now();
    const parts = STEP_ORDER.flatMap((step) => {
      const running = clock.current === step ? Math.max(0, at - clock.currentSinceMs) : 0;
      const spent = (clock.spentMs[step] ?? 0) + running;
      return clock.spentMs[step] !== undefined || clock.current === step ? [`${step}=${spent}ms`] : [];
    });
    return `${parts.join(" ")} running=${clock.current ?? "none"}`.trim();
  } catch {
    return "steps unavailable";
  }
}
