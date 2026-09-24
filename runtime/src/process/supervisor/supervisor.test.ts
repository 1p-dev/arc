import { describe, expect, it } from "vitest";
import { createProcessSupervisor } from "./supervisor.js";

type ProcessSupervisor = ReturnType<typeof createProcessSupervisor>;
type SpawnOptions = Parameters<ProcessSupervisor["spawn"]>[0];
type ChildSpawnOptions = Omit<Extract<SpawnOptions, { mode: "child" }>, "backendId" | "mode">;

function createWriteStdoutArgv(output: string): string[] {
  if (process.platform === "win32") {
    return [process.execPath, "-e", `process.stdout.write(${JSON.stringify(output)})`];
  }
  return ["/usr/bin/printf", "%s", output];
}

async function spawnChild(supervisor: ProcessSupervisor, options: ChildSpawnOptions) {
  return supervisor.spawn({
    ...options,
    backendId: "test",
    mode: "child",
  });
}

describe("process supervisor", () => {
  it("spawns child runs and captures output", async () => {
    const supervisor = createProcessSupervisor();
    const run = await spawnChild(supervisor, {
      sessionId: "s1",
      argv: createWriteStdoutArgv("ok"),
      timeoutMs: 30_000,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("exit");
    expect(exit.exitCode).toBe(0);
    expect(exit.stdout).toBe("ok");
  });

  it("enforces no-output timeout for silent processes", async () => {
    const supervisor = createProcessSupervisor();
    const run = await spawnChild(supervisor, {
      sessionId: "s1",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 14)"],
      timeoutMs: 300,
      noOutputTimeoutMs: 5,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("no-output-timeout");
    expect(exit.noOutputTimedOut).toBe(true);
    expect(exit.timedOut).toBe(true);
  });

  it("cancels prior scoped run when replaceExistingScope is enabled", async () => {
    const supervisor = createProcessSupervisor();
    const first = await spawnChild(supervisor, {
      sessionId: "s1",
      scopeKey: "scope:a",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 80)"],
      timeoutMs: 30_000,
      stdinMode: "pipe-open",
    });

    const second = await spawnChild(supervisor, {
      sessionId: "s1",
      scopeKey: "scope:a",
      replaceExistingScope: true,
      argv: createWriteStdoutArgv("new"),
      timeoutMs: 30_000,
      stdinMode: "pipe-closed",
    });

    const firstExit = await first.wait();
    const secondExit = await second.wait();
    expect(firstExit.reason === "manual-cancel" || firstExit.reason === "signal").toBe(true);
    expect(secondExit.reason).toBe("exit");
    expect(secondExit.stdout).toBe("new");
  });

  it("applies overall timeout even for near-immediate timer firing", async () => {
    const supervisor = createProcessSupervisor();
    const run = await spawnChild(supervisor, {
      sessionId: "s-timeout",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 12)"],
      timeoutMs: 1,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("overall-timeout");
    expect(exit.timedOut).toBe(true);
  });

  it("cancels every active owned command for the disk safeguard", async () => {
    const supervisor = createProcessSupervisor();
    const first = await spawnChild(supervisor, {
      sessionId: "s-disk-1",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 30_000)"],
      timeoutMs: 30_000,
      stdinMode: "pipe-open",
    });
    const second = await spawnChild(supervisor, {
      sessionId: "s-disk-2",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 30_000)"],
      timeoutMs: 30_000,
      stdinMode: "pipe-open",
    });

    supervisor.cancelAll("disk-safeguard");

    const exits = await Promise.all([first.wait(), second.wait()]);
    expect(exits.map((exit) => exit.reason)).toEqual(["disk-safeguard", "disk-safeguard"]);
    expect(supervisor.listRecords().every((record) => record.state === "exited")).toBe(true);
  });

  it("can stream output without retaining it in RunExit payload", async () => {
    const supervisor = createProcessSupervisor();
    let streamed = "";
    const run = await spawnChild(supervisor, {
      sessionId: "s-capture",
      argv: createWriteStdoutArgv("streamed"),
      timeoutMs: 30_000,
      stdinMode: "pipe-closed",
      captureOutput: false,
      onStdout: (chunk) => {
        streamed += chunk;
      },
    });
    const exit = await run.wait();
    expect(streamed).toBe("streamed");
    expect(exit.stdout).toBe("");
  });

  // #811: the guard reads the tree by PSS, so a Chrome render whose VmRSS sum
  // is twice its real footprint is no longer stopped for memory it does not use.
  it("lets a tree run whose RSS sum is over the limit but whose PSS is under it", async () => {
    const supervisor = createProcessSupervisor({
      measureTreeMemory: () => ({
        rssBytes: 1735 * 1024 * 1024,
        processCount: 10,
        discovery: "children",
        proportional: { bytes: 760 * 1024 * 1024, rssFallbackCount: 0 },
      }),
    });
    const run = await spawnChild(supervisor, {
      sessionId: "s-pss-under",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 50)"],
      memoryLimitBytes: 1638 * 1024 * 1024,
      memorySampleIntervalMs: 1,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("exit");
    expect(exit.peakMemoryBytes).toBe(760 * 1024 * 1024);
  });

  it("stops a tree whose PSS crosses the limit", async () => {
    const supervisor = createProcessSupervisor({
      measureTreeMemory: () => ({
        rssBytes: 3000 * 1024 * 1024,
        processCount: 10,
        discovery: "children",
        proportional: { bytes: 1700 * 1024 * 1024, rssFallbackCount: 2 },
      }),
    });
    const run = await spawnChild(supervisor, {
      sessionId: "s-pss-over",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 1_000)"],
      memoryLimitBytes: 1638 * 1024 * 1024,
      memorySampleIntervalMs: 1,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("memory-limit");
    expect(exit.peakMemoryBytes).toBe(1700 * 1024 * 1024);
  });

  it("kills a command when its process tree crosses the memory limit", async () => {
    const supervisor = createProcessSupervisor({
      measureTreeMemory: () => ({ rssBytes: 65 * 1024 * 1024, processCount: 2, discovery: "children" }),
    });
    const run = await spawnChild(supervisor, {
      sessionId: "s-memory",
      commandLabel: "large compiler",
      argv: [process.execPath, "-e", "setTimeout(() => {}, 1_000)"],
      memoryLimitBytes: 64 * 1024 * 1024,
      memorySampleIntervalMs: 1,
      stdinMode: "pipe-closed",
    });
    const exit = await run.wait();
    expect(exit.reason).toBe("memory-limit");
    expect(exit.exitCode).toBeNull();
    expect(exit.memoryLimitBytes).toBe(64 * 1024 * 1024);
    expect(exit.peakMemoryBytes).toBe(65 * 1024 * 1024);
    expect(supervisor.getRecord(run.runId)?.memoryLimitBytes).toBe(64 * 1024 * 1024);
  });
});
