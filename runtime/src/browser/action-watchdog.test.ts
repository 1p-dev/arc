import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBrowserActionStepClock,
  describeBrowserActionSteps,
  markBrowserActionStep,
  noteBrowserActionTab,
  runWithBrowserActionStepClock,
} from "./action-steps.js";
import {
  BROWSER_WATCHDOG_GRACE_MS,
  BROWSER_WATCHDOG_MIN_BUDGET_MS,
  BrowserActionTimedOutError,
  BrowserMemoryCapExceededError,
  describeBrowserMemoryCap,
  describeWatchedActionTimeout,
  resolveWatchdogBudgetMs,
  runWatchedBrowserAction,
  type BrowserWatchdogPolicy,
} from "./action-watchdog.js";

const MiB = 1024 * 1024;

function policy(overrides: Partial<BrowserWatchdogPolicy> = {}): BrowserWatchdogPolicy {
  return { enabled: true, actionBudgetMs: 60_000, memoryCapBytes: 2048 * MiB, ...overrides };
}

function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

async function tick(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("browser action watchdog: budget resolution", () => {
  it("sits inside the caller's own transport deadline", () => {
    expect(resolveWatchdogBudgetMs({ transportTimeoutMs: 65_000, policy: policy() })).toBe(
      65_000 - BROWSER_WATCHDOG_GRACE_MS,
    );
    expect(resolveWatchdogBudgetMs({ transportTimeoutMs: 13_000, policy: policy() })).toBe(
      13_000 - BROWSER_WATCHDOG_GRACE_MS,
    );
  });

  it("falls back to the configured budget when the caller supplies no deadline", () => {
    expect(resolveWatchdogBudgetMs({ policy: policy({ actionBudgetMs: 30_000 }) })).toBe(30_000);
    expect(resolveWatchdogBudgetMs({ transportTimeoutMs: 0, policy: policy({ actionBudgetMs: 30_000 }) })).toBe(30_000);
    expect(
      resolveWatchdogBudgetMs({ transportTimeoutMs: Number.NaN, policy: policy({ actionBudgetMs: 30_000 }) }),
    ).toBe(30_000);
  });

  it("floors a tiny deadline rather than reading it as no budget at all", () => {
    expect(resolveWatchdogBudgetMs({ transportTimeoutMs: 100, policy: policy() })).toBe(BROWSER_WATCHDOG_MIN_BUDGET_MS);
  });
});

describe("browser action watchdog: timeouts", () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  beforeEach(() => {
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
  });
  afterEach(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  it("returns a named error inside the budget and recovers the tab", async () => {
    const recover = vi.fn(async () => "tab-closed" as const);
    const startedAt = Date.now();

    const err = await runWatchedBrowserAction(
      { action: "snapshot", profile: "ghl", targetId: "TAB-1", budgetMs: 40, policy: policy() },
      () => never<void>(),
      { recover, readManagedBrowserPrivateBytes: () => 10 * MiB },
    ).catch((e: unknown) => e);

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(err).toBeInstanceOf(BrowserActionTimedOutError);
    const error = err as BrowserActionTimedOutError;
    expect(error.status).toBe(504);
    expect(error.message).toContain('browser action timed out: "snapshot"');
    expect(error.message).toContain('on profile "ghl"');
    expect(error.message).toContain("its tab was closed because the call hung");
    expect(error.message).toContain("Do not repeat the same call unchanged.");
    expect(recover).toHaveBeenCalledWith({ reason: "timeout", targetId: "TAB-1" });
  });

  it("says the browser was restarted when there was no tab to close", async () => {
    const err = await runWatchedBrowserAction(
      { action: "navigate", budgetMs: 30, policy: policy({ memoryCapBytes: null }) },
      () => never<void>(),
      { recover: async () => "browser-restarted" },
    ).catch((e: unknown) => e);

    expect((err as Error).message).toContain("the browser was stopped and relaunches on your next call");
    expect((err as Error).message).not.toContain('on profile ""');
  });

  it("tells the agent to look at the page and retry before stopping when nothing was recovered", async () => {
    const err = await runWatchedBrowserAction(
      { action: "act:click", budgetMs: 30, policy: policy({ memoryCapBytes: null }) },
      () => never<void>(),
      { recover: async () => "none" },
    ).catch((e: unknown) => e);

    const message = (err as Error).message;
    expect(message).toContain("nothing was closed or restarted");
    expect(message).toContain("Look at the page first, since the action may have happened");
    expect(message).toContain("then try again; stop the profile only if it fails again.");
    expect(message).not.toContain("could not be recovered automatically");
    expect(message).not.toContain("Do not repeat the same call unchanged");
  });

  it("does not wait on a recovery that hangs", async () => {
    const startedAt = Date.now();
    const err = await runWatchedBrowserAction(
      { action: "snapshot", budgetMs: 30, policy: policy({ memoryCapBytes: null }) },
      () => never<void>(),
      { recover: () => never<"none">(), recoveryBudgetMs: 40 },
    ).catch((e: unknown) => e);

    // A repair that hangs is reported as "not recovered" once its own budget is
    // spent; it never becomes a second hang on top of the first.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(err).toBeInstanceOf(BrowserActionTimedOutError);
    const message = (err as Error).message;
    expect(message).toContain("nothing was closed or restarted");
    expect(message).toContain("stop the profile only if it fails again.");
  });

  it("swallows the abandoned action's later rejection", async () => {
    let rejectLater: ((reason: unknown) => void) | undefined;
    const err = await runWatchedBrowserAction(
      { action: "snapshot", budgetMs: 20, policy: policy({ memoryCapBytes: null }) },
      () =>
        new Promise<void>((_, reject) => {
          rejectLater = reject;
        }),
      { recover: async () => "tab-closed" },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BrowserActionTimedOutError);
    rejectLater?.(new Error("renderer died long after we gave up"));
    await tick(30);
    expect(unhandled).toEqual([]);
  });

  it("leaves a fast action alone and arms nothing after it", async () => {
    const recover = vi.fn(async () => "none" as const);
    const readMemory = vi.fn(() => 10 * MiB);

    await expect(
      runWatchedBrowserAction({ action: "snapshot", budgetMs: 30, policy: policy() }, async () => "snapshot-body", {
        recover,
        readManagedBrowserPrivateBytes: readMemory,
      }),
    ).resolves.toBe("snapshot-body");

    // Past the budget: a timer left armed would have fired recovery by now, and
    // a polling watchdog would have read memory more than once.
    await tick(80);
    expect(recover).not.toHaveBeenCalled();
    expect(readMemory).toHaveBeenCalledTimes(1);
  });

  it("passes the action's own failure through untouched", async () => {
    const boom = new Error("tab not found");
    await expect(
      runWatchedBrowserAction(
        { action: "act:click", budgetMs: 500, policy: policy() },
        async () => {
          throw boom;
        },
        { recover: async () => "none" },
      ),
    ).rejects.toBe(boom);
  });

  it("does nothing at all when disabled", async () => {
    const recover = vi.fn(async () => "none" as const);
    const readMemory = vi.fn(() => 9_000 * MiB);
    await expect(
      runWatchedBrowserAction(
        { action: "snapshot", budgetMs: 10, policy: policy({ enabled: false }) },
        async () => "body",
        { recover, readManagedBrowserPrivateBytes: readMemory },
      ),
    ).resolves.toBe("body");
    expect(recover).not.toHaveBeenCalled();
    expect(readMemory).not.toHaveBeenCalled();
  });
});

describe("browser action watchdog: memory cap", () => {
  it("refuses the action before it runs and recovers the browser", async () => {
    const run = vi.fn(async () => "never gets here");
    const recover = vi.fn(async () => "browser-restarted" as const);

    const err = await runWatchedBrowserAction(
      { action: "snapshot", profile: "ghl", budgetMs: 60_000, policy: policy({ memoryCapBytes: 1024 * MiB }) },
      run,
      { recover, readManagedBrowserPrivateBytes: () => 1795 * MiB },
    ).catch((e: unknown) => e);

    expect(run).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(BrowserMemoryCapExceededError);
    expect((err as BrowserMemoryCapExceededError).status).toBe(507);
    expect((err as Error).message).toContain("holding 1795 MiB, above the 1024 MiB cap");
    expect(recover).toHaveBeenCalledWith({ reason: "memory" });
  });

  it("treats an unreadable or absent reading as not over the cap", async () => {
    const recover = vi.fn(async () => "none" as const);
    for (const read of [
      () => null,
      () => {
        throw new Error("/proc unavailable");
      },
      undefined,
    ]) {
      await expect(
        runWatchedBrowserAction(
          { action: "snapshot", budgetMs: 500, policy: policy({ memoryCapBytes: 1 }) },
          async () => "body",
          { recover, readManagedBrowserPrivateBytes: read as (() => number | null) | undefined },
        ),
      ).resolves.toBe("body");
    }
    expect(recover).not.toHaveBeenCalled();
  });

  it("does not check at all when the cap is disabled", async () => {
    const readMemory = vi.fn(() => 9_000 * MiB);
    await expect(
      runWatchedBrowserAction(
        { action: "snapshot", budgetMs: 500, policy: policy({ memoryCapBytes: null }) },
        async () => "body",
        { recover: async () => "none", readManagedBrowserPrivateBytes: readMemory },
      ),
    ).resolves.toBe("body");
    expect(readMemory).not.toHaveBeenCalled();
  });

  it("uses the cap exactly, not approximately", async () => {
    const recover = vi.fn(async () => "none" as const);
    await expect(
      runWatchedBrowserAction(
        { action: "snapshot", budgetMs: 500, policy: policy({ memoryCapBytes: 1024 * MiB }) },
        async () => "body",
        { recover, readManagedBrowserPrivateBytes: () => 1024 * MiB },
      ),
    ).resolves.toBe("body");
    expect(recover).not.toHaveBeenCalled();
  });
});

describe("browser action watchdog: the text the agent reads", () => {
  it("names the action, the wait and one thing to try", () => {
    const message = describeWatchedActionTimeout({
      action: "snapshot",
      profile: "ghl",
      waitedMs: 62_500,
      recovery: "tab-closed",
    });
    expect(message).toContain("within 63s");
    expect(message).toContain("a smaller viewport");
    expect(message).toContain("a screenshot instead of a snapshot");
    expect(message).toContain("cross-origin iframe");
    // No internals: no module names, no pids, no stack.
    expect(message).not.toMatch(/\.ts\b|pid|CDP|playwright/i);
  });

  it("reports the memory reading in MiB with the cap beside it", () => {
    const message = describeBrowserMemoryCap({
      profile: "ghl",
      usedBytes: 1795 * MiB,
      capBytes: 2048 * MiB,
      recovery: "browser-restarted",
    });
    expect(message).toContain("1795 MiB");
    expect(message).toContain("2048 MiB cap");
    expect(message).toContain("smaller viewport");
  });

  it("does not claim the browser failed to answer when memory cap recovery closes nothing", () => {
    const message = describeBrowserMemoryCap({
      profile: "ghl",
      usedBytes: 1795 * MiB,
      capBytes: 2048 * MiB,
      recovery: "none",
    });
    expect(message).toContain("nothing was closed or restarted");
    expect(message).not.toContain("did not answer");
    expect(message).not.toContain("could not be recovered automatically");
  });
});

describe("browser action watchdog: where an abandoned call spent its time", () => {
  async function abandonedLine(run: () => Promise<void>): Promise<string> {
    const lines: string[] = [];
    await runWatchedBrowserAction(
      { action: "act:resize", profile: "player-one", targetId: "TAB-1", budgetMs: 60, policy: policy() },
      run,
      { recover: async () => "tab-closed", onEvent: (line) => lines.push(line) },
    ).catch(() => {});
    expect(lines).toHaveLength(1);
    return lines[0] ?? "";
  }

  it.each(["tab", "connect", "lookup", "action"] as const)("names %s as the step still running", async (step) => {
    const line = await abandonedLine(async () => {
      markBrowserActionStep("tab");
      for (const next of ["connect", "lookup", "action"] as const) {
        if (step === "tab") {
          break;
        }
        markBrowserActionStep(next);
        if (next === step) {
          break;
        }
      }
      await never<void>();
    });
    expect(line).toContain(
      `did not answer within ${BROWSER_WATCHDOG_MIN_BUDGET_MS}ms and was abandoned; recovery=tab-closed targetId=TAB-1 steps: `,
    );
    expect(line).toMatch(new RegExp(`${step}=\\d+ms running=${step}$`));
  });

  it("gives each step its own time", async () => {
    const line = await abandonedLine(async () => {
      markBrowserActionStep("tab");
      await tick(5);
      markBrowserActionStep("connect");
      markBrowserActionStep("lookup");
      await never<void>();
    });
    const ms = (step: string) => Number(new RegExp(`${step}=(\\d+)ms`).exec(line)?.[1] ?? Number.NaN);
    expect(ms("tab")).toBeGreaterThanOrEqual(4);
    expect(ms("connect")).toBeLessThan(5);
    expect(ms("lookup")).toBeGreaterThanOrEqual(30);
    expect(line).not.toContain("action=");
  });

  it("keeps two calls' times apart when they run at once", async () => {
    const [slowLookup, inAction] = await Promise.all([
      abandonedLine(async () => {
        markBrowserActionStep("tab");
        await tick(10);
        markBrowserActionStep("lookup");
        await never<void>();
      }),
      abandonedLine(async () => {
        markBrowserActionStep("action");
        await never<void>();
      }),
    ]);
    expect(slowLookup).toMatch(/steps: tab=\d+ms lookup=\d+ms running=lookup$/);
    expect(inAction).toMatch(/steps: action=\d+ms running=action$/);
  });

  it("says no step was marked when none was", async () => {
    expect(await abandonedLine(() => never<void>())).toMatch(/steps: running=none$/);
  });

  async function lineWithoutNamedTab(run: () => Promise<void>, named?: string): Promise<string> {
    const lines: string[] = [];
    await runWatchedBrowserAction({ action: "act:evaluate", targetId: named, budgetMs: 60, policy: policy() }, run, {
      recover: async () => "browser-restarted",
      onEvent: (line) => lines.push(line),
    }).catch(() => {});
    return lines[0] ?? "";
  }

  it("names the tab the call resolved to when the caller named none, by id only", async () => {
    const line = await lineWithoutNamedTab(async () => {
      markBrowserActionStep("tab");
      noteBrowserActionTab("TAB-RESOLVED");
      markBrowserActionStep("action");
      await never<void>();
    });
    expect(line).toContain(
      "recovery=browser-restarted targetId=TAB-RESOLVED (resolved; the caller named none) steps: ",
    );
  });

  it("says the tab is unknown when the call never resolved one", async () => {
    const line = await lineWithoutNamedTab(async () => {
      markBrowserActionStep("tab");
      await never<void>();
    });
    expect(line).toContain("targetId=unknown (the caller named none) steps: ");
  });

  it("keeps the tab the caller named", async () => {
    const line = await lineWithoutNamedTab(async () => {
      noteBrowserActionTab("TAB-RESOLVED");
      await never<void>();
    }, "TAB-NAMED");
    expect(line).toContain("targetId=TAB-NAMED steps: ");
    expect(line).not.toContain("TAB-RESOLVED");
  });

  it("logs nothing new for a call that finishes in time", async () => {
    const onEvent = vi.fn();
    await runWatchedBrowserAction(
      { action: "act:resize", budgetMs: 1_000, policy: policy() },
      async () => {
        markBrowserActionStep("tab");
        markBrowserActionStep("action");
      },
      { recover: async () => "none", onEvent },
    );
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("never fails the call when the timing itself breaks", async () => {
    let calls = 0;
    const clock = createBrowserActionStepClock(() => {
      calls += 1;
      if (calls > 1) {
        throw new Error("clock broke");
      }
      return 0;
    });
    await expect(
      runWithBrowserActionStepClock(clock, async () => {
        markBrowserActionStep("tab");
        markBrowserActionStep("action");
        return "done";
      }),
    ).resolves.toBe("done");
    expect(describeBrowserActionSteps(clock)).toBe("steps unavailable");
    // Outside a watched call a mark does nothing.
    expect(() => markBrowserActionStep("lookup")).not.toThrow();
  });
});
