import { createSubsystemLogger } from "../logging/subsystem.js";

const logClose = createSubsystemLogger("gateway");

/**
 * How long close waits on a step that has no bound of its own (the config
 * watcher, the browser stops, a listener) before it names it and carries on.
 * Roll 44 on mai: both stops ended at the 25 s force-exit with "shutdown timed
 * out" and status 1, every step the log names finished, and the unlogged tail
 * (these steps and the listeners) never returned. The process exits as soon as
 * close returns, so a step that cannot finish costs its own budget and no more.
 */
export const CLOSE_STEP_BUDGET_MS = 3_000;
/** The browser stops kill a child process, so they get a little longer. */
export const CLOSE_BROWSER_STEP_BUDGET_MS = 4_000;
/**
 * How long each paired computer's process stream has to be killed before the node connections close, all of them at
 * once: Sidekick's kill grace is 2 s. Inside `stepBudgetMs`, which bounds the step as a whole.
 */
export const CLOSE_PROCESS_STREAM_STOP_BUDGET_MS = 2_500;
/** After the close frames, how long a WebSocket peer has to answer before its socket is ended. */
export const CLOSE_WS_GRACE_MS = 1_500;
/** After the idle ones are closed, how long a request in flight has before its socket is ended. */
export const CLOSE_HTTP_GRACE_MS = 2_000;

export type CloseTiming = {
  stepBudgetMs: number;
  processStreamStopBudgetMs: number;
  browserStepBudgetMs: number;
  wsGraceMs: number;
  httpGraceMs: number;
};

let openCloseStep: { name: string; startedAt: number } | null = null;

/**
 * The close step still running, for the run loop's force-exit line: when the
 * watchdog fires it says where close was, so a stop that overruns names its
 * cause instead of ending on "shutdown timed out" alone. Null when close is
 * not inside a bounded step (it finished, or it is in a step with its own bound).
 */
export function describeOpenCloseStep(now = Date.now()): string | null {
  return openCloseStep ? `${openCloseStep.name} (${Math.round(now - openCloseStep.startedAt)} ms in)` : null;
}

/**
 * Run one close step for at most `budgetMs`. A step that overruns is named in
 * a warning and left behind; one that throws is a warning too. Never rejects.
 * An infinite budget waits as before.
 */
export async function boundedCloseStep(name: string, budgetMs: number, run: () => Promise<unknown>): Promise<void> {
  const startedAt = Date.now();
  openCloseStep = { name, startedAt };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      Promise.resolve()
        .then(run)
        .then(
          () => "done" as const,
          (err: unknown) => {
            logClose.warn(`close: ${name} failed; continuing teardown: ${String(err)}`);
            return "failed" as const;
          },
        ),
      new Promise<"timeout">((resolve) => {
        if (Number.isFinite(budgetMs)) {
          timer = setTimeout(() => resolve("timeout"), budgetMs);
        }
      }),
    ]);
    if (outcome === "timeout") {
      logClose.warn(`close: ${name} still running after ${budgetMs} ms; carrying on without it`);
    }
  } finally {
    clearTimeout(timer);
    if (openCloseStep?.startedAt === startedAt) {
      openCloseStep = null;
    }
  }
}
