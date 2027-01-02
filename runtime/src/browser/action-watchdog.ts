import { withTimeout } from "../infra/timeout.js";
import {
  createBrowserActionStepClock,
  describeBrowserActionSteps,
  runWithBrowserActionStepClock,
} from "./action-steps.js";
import { BrowserError } from "./errors.js";

/**
 * A budget on every page action the browser control layer runs (#675).
 *
 * A heavy page -- the reported case was a Vue-Flow canvas inside a cross-origin
 * iframe -- can wedge a route handler so it never settles. Two things then go
 * wrong, and the second is the one that costs the instance:
 *
 * 1. The caller's transport deadline in `client-fetch.ts` returns, but with a
 *    message that says the operation may still be fine and no recovery at all.
 * 2. `withBrowserAgentCall` decrements `activeCalls` in a `finally` on the
 *    awaited promise, and the idle sweeper only releases a browser with
 *    `requireInactive: true`. A promise that never settles pins `activeCalls`
 *    above zero forever, so the browser can never be released and holds its
 *    memory until somebody stops the profile by hand.
 *
 * So the watchdog does not merely answer the caller: it settles the promise the
 * activity accounting is awaiting, recovers the browser, and names what
 * happened. It owns exactly one timer, created when an action starts and
 * cleared when it finishes -- nothing polls, and nothing is armed while the
 * control layer is idle.
 */

/** Distance the watchdog keeps below the caller's own transport deadline. */
export const BROWSER_WATCHDOG_GRACE_MS = 2_500;
/** Floor for a derived budget, so a tiny caller deadline cannot mean "no budget". */
export const BROWSER_WATCHDOG_MIN_BUDGET_MS = 1_000;
/** Recovery is itself bounded: a wedged browser must not wedge its own repair. */
export const BROWSER_WATCHDOG_RECOVERY_BUDGET_MS = 10_000;

export type BrowserWatchdogPolicy = {
  enabled: boolean;
  /** Used when the caller supplies no transport deadline of its own. */
  actionBudgetMs: number;
  /** Ownership-proved managed-browser private bytes above which an action is refused. */
  memoryCapBytes: number | null;
};

export type BrowserWatchdogRecovery = "tab-closed" | "browser-restarted" | "already-stopping" | "none";

export type BrowserWatchdogRecoveryRequest = {
  reason: "timeout" | "memory";
  /** The tab the abandoned call was using. Absent for the memory cap, and when the call never got as far as a tab. */
  targetId?: string;
};

/** Why a timeout stopped the whole browser rather than one tab; for the log. */
export type BrowserWatchdogRestartReason = "tab-unknown" | "tab-close-failed" | "silent-after-tab-close";

export type BrowserWatchdogRecoveryOutcome = {
  recovery: BrowserWatchdogRecovery;
  restartReason?: BrowserWatchdogRestartReason;
};

/** A page action the watchdog abandoned because it never answered. */
export class BrowserActionTimedOutError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 504, options);
  }
}

/** A page action refused because the managed browsers are over their memory cap. */
export class BrowserMemoryCapExceededError extends BrowserError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, 507, options);
  }
}

function mib(bytes: number): number {
  return Math.round(bytes / (1024 * 1024));
}

function describeRecovery(recovery: BrowserWatchdogRecovery): string {
  switch (recovery) {
    case "tab-closed":
      return "its tab was closed because the call hung; the browser and its other tabs are still open, so open the page again to go on";
    case "browser-restarted":
      return "the browser was stopped and relaunches on your next call";
    case "already-stopping":
      return "the browser was already being stopped or restarted, so nothing was closed for this call";
    default:
      return "nothing was closed or restarted";
  }
}

function describeProfile(profile: string | undefined): string {
  return profile ? ` on profile "${profile}"` : "";
}

/**
 * What the agent reads. Says what happened and what to try instead; never the
 * internals of how it was detected.
 */
export function describeWatchedActionTimeout(params: {
  action: string;
  profile?: string;
  waitedMs: number;
  recovery: BrowserWatchdogRecovery;
}): string {
  const seconds = Math.max(1, Math.round(params.waitedMs / 1000));
  const whatHappened =
    `browser action timed out: "${params.action}" gave no answer within ${seconds}s${describeProfile(params.profile)} and was abandoned; ` +
    `${describeRecovery(params.recovery)}. `;
  if (params.recovery === "already-stopping") {
    return `${whatHappened}Try the same call again in a few seconds.`;
  }
  if (params.recovery === "none") {
    return `${whatHappened}Look at the page first, since the action may have happened, then try again; stop the profile only if it fails again.`;
  }
  return (
    whatHappened +
    "Retry once with less of the page at a time: a smaller viewport, a selector or frame instead of the whole page, " +
    "or a screenshot instead of a snapshot. A page whose canvas lives in a cross-origin iframe is usually too heavy to read whole. " +
    "Do not repeat the same call unchanged."
  );
}

export function describeBrowserMemoryCap(params: {
  profile?: string;
  usedBytes: number;
  capBytes: number;
  recovery: BrowserWatchdogRecovery;
}): string {
  return (
    `browser memory cap reached: the managed browsers were holding ${mib(params.usedBytes)} MiB, above the ${mib(params.capBytes)} MiB cap, ` +
    `so this action was refused before it ran${describeProfile(params.profile)}; ${describeRecovery(params.recovery)}. ` +
    "Close tabs you have finished with, use a smaller viewport, or take a screenshot instead of a full-page snapshot."
  );
}

export type BrowserWatchdogDeps = {
  /**
   * Ownership-proved private bytes across the managed browsers, read from the
   * browser processes themselves. `null` when the host gave no trustworthy
   * reading -- an unknown is never treated as over the cap.
   */
  readManagedBrowserPrivateBytes?: () => number | null | Promise<number | null>;
  recover: (
    request: BrowserWatchdogRecoveryRequest,
  ) => Promise<BrowserWatchdogRecovery | BrowserWatchdogRecoveryOutcome>;
  onEvent?: (line: string) => void;
  now?: () => number;
  /** Overridable only so tests need not spend the real recovery budget. */
  recoveryBudgetMs?: number;
};

export type WatchedBrowserAction = {
  /** Human name of the action, for the message the agent reads. */
  action: string;
  profile?: string;
  targetId?: string;
  budgetMs: number;
  policy: BrowserWatchdogPolicy;
};

/**
 * The budget for one action. The in-process caller passes the transport
 * deadline it will give up at, and the watchdog sits just inside it, so the
 * named error is what reaches the tool rather than the transport's own
 * "it may still be healthy" message. An HTTP caller supplies none, and the
 * configured budget is used.
 */
export function resolveWatchdogBudgetMs(params: {
  transportTimeoutMs?: number;
  policy: BrowserWatchdogPolicy;
}): number {
  const transport = params.transportTimeoutMs;
  if (typeof transport === "number" && Number.isFinite(transport) && transport > 0) {
    return Math.max(BROWSER_WATCHDOG_MIN_BUDGET_MS, Math.floor(transport) - BROWSER_WATCHDOG_GRACE_MS);
  }
  return Math.max(BROWSER_WATCHDOG_MIN_BUDGET_MS, Math.floor(params.policy.actionBudgetMs));
}

async function runRecovery(
  deps: BrowserWatchdogDeps,
  request: BrowserWatchdogRecoveryRequest,
): Promise<BrowserWatchdogRecoveryOutcome> {
  try {
    // Stop waiting only: a recovery past its budget runs on, and its result is not waited for.
    const outcome = await withTimeout(() => deps.recover(request), {
      timeoutMs: deps.recoveryBudgetMs ?? BROWSER_WATCHDOG_RECOVERY_BUDGET_MS,
      label: "browser recovery",
    });
    return typeof outcome === "string" ? { recovery: outcome } : outcome;
  } catch {
    // A failed or overdue repair is reported as "not recovered", never as a second
    // failure on top of the one the caller is already being told about.
    return { recovery: "none" };
  }
}

async function readPrivateBytes(deps: BrowserWatchdogDeps): Promise<number | null> {
  const read = deps.readManagedBrowserPrivateBytes;
  if (!read) {
    return null;
  }
  try {
    const value = await read();
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** The tab an abandoned call was using, by id only: the one the caller named, else the one it resolved to. */
function describeAbandonedTab(named: string | undefined, resolved: string | undefined): string {
  if (named) {
    return `targetId=${named}`;
  }
  return resolved
    ? `targetId=${resolved} (resolved; the caller named none)`
    : "targetId=unknown (the caller named none)";
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * Run one page action under the watchdog. Returns what the action returned, or
 * throws a named error after abandoning it and recovering the browser.
 */
export async function runWatchedBrowserAction<T>(
  action: WatchedBrowserAction,
  run: () => Promise<T>,
  deps: BrowserWatchdogDeps,
): Promise<T> {
  if (!action.policy.enabled) {
    return await run();
  }

  const now = deps.now ?? Date.now;
  const cap = action.policy.memoryCapBytes;
  if (typeof cap === "number" && cap > 0) {
    const usedBytes = await readPrivateBytes(deps);
    if (typeof usedBytes === "number" && usedBytes > cap) {
      const { recovery } = await runRecovery(deps, { reason: "memory" });
      const message = describeBrowserMemoryCap({
        profile: action.profile,
        usedBytes,
        capBytes: cap,
        recovery,
      });
      deps.onEvent?.(
        `browser watchdog: memory cap ${mib(cap)} MiB exceeded (${mib(usedBytes)} MiB) before "${action.action}"${describeProfile(action.profile)}; recovery=${recovery}`,
      );
      throw new BrowserMemoryCapExceededError(message);
    }
  }

  const budgetMs = Math.max(BROWSER_WATCHDOG_MIN_BUDGET_MS, Math.floor(action.budgetMs));
  const startedAtMs = now();

  // The action's own promise is settled into a value here, so abandoning it
  // later can never surface as an unhandled rejection.
  const steps = createBrowserActionStepClock(now);
  const settled: Promise<Settled<T>> = runWithBrowserActionStepClock(steps, run).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), budgetMs);
    timer.unref?.();
  });

  let outcome: Settled<T> | "expired";
  try {
    outcome = await Promise.race([settled, expiry]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  if (outcome !== "expired") {
    if (outcome.ok) {
      return outcome.value;
    }
    throw outcome.error;
  }

  const waitedMs = Math.max(0, now() - startedAtMs);
  // Read before the recovery runs, so its time is not counted against the step.
  const stepsAtExpiry = describeBrowserActionSteps(steps);
  // The tab recorded when the call started, never whichever tab is in front now:
  // the profile's browser is shared, so that one could be another chat's.
  const targetId = steps.resolvedTargetId ?? action.targetId;
  const { recovery, restartReason } = await runRecovery(deps, { reason: "timeout", ...(targetId ? { targetId } : {}) });
  const why = restartReason ? ` restartReason=${restartReason}` : "";
  deps.onEvent?.(
    `browser watchdog: "${action.action}"${describeProfile(action.profile)} did not answer within ${budgetMs}ms and was abandoned; recovery=${recovery}${why} ${describeAbandonedTab(action.targetId, steps.resolvedTargetId)} steps: ${stepsAtExpiry}`,
  );
  throw new BrowserActionTimedOutError(
    describeWatchedActionTimeout({
      action: action.action,
      profile: action.profile,
      waitedMs,
      recovery,
    }),
  );
}
