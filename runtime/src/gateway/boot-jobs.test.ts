import { afterEach, describe, expect, it, vi } from "vitest";
import { sleepWithAbort } from "../infra/backoff.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { BOOT_JOB_EVENTS, createBootJobs } from "./boot-jobs.js";

function capturingLog() {
  const lines: { level: string; line: string }[] = [];
  const base = {
    info: (line: string) => lines.push({ level: "info", line }),
    warn: (line: string) => lines.push({ level: "warn", line }),
    error: (line: string) => lines.push({ level: "error", line }),
  };
  return { lines, log: createTaggedLogger(base, "boot-jobs") };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Lets every microtask and one macrotask turn run, so a stop that does not wait has settled by now. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("boot jobs", () => {
  it("stop does not settle until a job in flight has finished, and nothing the job does lands after it", async () => {
    const { log } = capturingLog();
    const jobs = createBootJobs({ log });
    const held = gate();
    const order: string[] = [];
    let seenSignal: AbortSignal | undefined;
    jobs.start("tools-denied", async (signal) => {
      seenSignal = signal;
      await held.opened;
      order.push("job-finished");
    });

    let stopped = false;
    const stopping = jobs.stop().then((result) => {
      stopped = true;
      order.push("stop-settled");
      return result;
    });
    await flush();

    expect(seenSignal?.aborted).toBe(true);
    expect(stopped).toBe(false);
    held.open();
    await expect(stopping).resolves.toEqual({ timedOut: false, running: [] });
    expect(order).toEqual(["job-finished", "stop-settled"]);
  });

  it("a job that honours the signal between its steps ends the wait at once", async () => {
    const { lines, log } = capturingLog();
    const jobs = createBootJobs({ log });
    const steps: string[] = [];
    jobs.start("fold-heal", async (signal) => {
      steps.push("before-delay");
      await sleepWithAbort(60_000, signal);
      steps.push("after-delay");
    });

    await expect(jobs.stop({ timeoutMs: 60_000 })).resolves.toEqual({ timedOut: false, running: [] });

    expect(steps).toEqual(["before-delay"]);
    // Stopped by close, so its rejection is not a failure.
    expect(lines.filter((entry) => entry.line.includes(BOOT_JOB_EVENTS.failed))).toEqual([]);
  });

  it("refuses a job started once stop has begun, and the job never runs", async () => {
    const { lines, log } = capturingLog();
    const jobs = createBootJobs({ log });
    void jobs.stop();
    const job = vi.fn(async () => undefined);

    jobs.start("memory-systems:provision-core", job);

    expect(job).not.toHaveBeenCalled();
    expect(lines).toEqual([
      {
        level: "info",
        line: `[boot-jobs] lvl=info evt=${BOOT_JOB_EVENTS.refused} name=memory-systems:provision-core "the gateway is closing; the job did not run"`,
      },
    ]);
  });

  it("past the deadline, stop carries on and logs one line naming the jobs still running", async () => {
    vi.useFakeTimers();
    const { lines, log } = capturingLog();
    const jobs = createBootJobs({ log });
    const quick = gate();
    // One honours its signal, two ignore it: only those two are named.
    jobs.start("plugin-data-migration", async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    });
    jobs.start("skills-sync", () => new Promise<void>(() => {}));
    jobs.start("core-agents:provision", async () => {
      await quick.opened;
      await new Promise<void>(() => {});
    });

    let settled = false;
    const stopping = jobs.stop({ timeoutMs: 250 }).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(stopping).resolves.toEqual({ timedOut: true, running: ["skills-sync", "core-agents:provision"] });
    const warnings = lines.filter((entry) => entry.level === "warn");
    expect(warnings).toEqual([
      {
        level: "warn",
        line: `[boot-jobs] lvl=warn evt=${BOOT_JOB_EVENTS.stopTimedOut} count=2 names=skills-sync,core-agents:provision timeoutMs=250 "shutdown continues without them"`,
      },
    ]);
    // A second close waits on the same stop rather than logging again.
    await expect(jobs.stop()).resolves.toEqual({ timedOut: true, running: ["skills-sync", "core-agents:provision"] });
    expect(lines.filter((entry) => entry.level === "warn")).toHaveLength(1);
  });

  it("logs a job's own failure once, and nothing for a job that ended because stop aborted it", async () => {
    const { lines, log } = capturingLog();
    const jobs = createBootJobs({ log });
    jobs.start("sandbox-cli", async () => {
      throw new Error("sudo refused");
    });
    jobs.start("auth-profile:prepare", async (signal) => {
      await sleepWithAbort(60_000, signal);
    });
    await flush();

    await jobs.stop();

    expect(lines.filter((entry) => entry.level === "warn")).toEqual([
      {
        level: "warn",
        line: `[boot-jobs] lvl=warn evt=${BOOT_JOB_EVENTS.failed} error="sudo refused" name=sandbox-cli`,
      },
    ]);
  });
});
