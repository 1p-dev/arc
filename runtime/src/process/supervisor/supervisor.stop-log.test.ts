// Every stop the runtime makes leaves one gateway log line (#811).
//
// The command only ever sees a signal, and the tree kill sends SIGTERM first
// whoever asked for it. Before this, a memory-guard stop left no trace in the
// gateway log, and proving what had stopped a helper's render took elimination.

import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  lines: [] as Array<{ level: string; message: string }>,
}));

vi.mock("../../logging/subsystem.js", () => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: () => {},
    info: (message: string) => hoisted.lines.push({ level: "info", message }),
    warn: (message: string) => hoisted.lines.push({ level: "warn", message }),
    error: (message: string) => hoisted.lines.push({ level: "error", message }),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { createSubsystemLogger: () => makeLogger() };
});

import { createProcessSupervisor } from "./supervisor.js";

type ProcessSupervisor = ReturnType<typeof createProcessSupervisor>;

const IDLE_ARGV = [process.execPath, "-e", "setTimeout(() => {}, 30_000)"];

async function spawnIdle(
  supervisor: ProcessSupervisor,
  options: { sessionId: string; commandLabel?: string; timeoutMs?: number; memoryLimitBytes?: number },
) {
  return supervisor.spawn({
    backendId: "test",
    mode: "child",
    argv: IDLE_ARGV,
    stdinMode: "pipe-open",
    memorySampleIntervalMs: 1,
    ...options,
  });
}

function stopLines() {
  return hoisted.lines.filter((line) => line.message.startsWith("stopped command:"));
}

afterEach(() => {
  hoisted.lines.length = 0;
});

describe("the supervisor logs each command it stops", () => {
  it("names the memory guard with the measured tree against the limit", async () => {
    const supervisor = createProcessSupervisor({
      measureTreeMemory: () => ({
        rssBytes: 3900 * 1024 ** 2,
        processCount: 9,
        discovery: "children",
        proportional: { bytes: 1735 * 1024 ** 2, rssFallbackCount: 1 },
      }),
    });
    const run = await spawnIdle(supervisor, {
      sessionId: "agent:general:subagent:helper",
      commandLabel: "npx remotion render src/index.ts Local /tmp/out.mp4 --concurrency=2 --frames=0-200",
      memoryLimitBytes: 1638 * 1024 ** 2,
    });
    await run.wait();

    const lines = stopLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("warn");
    const message = lines[0]?.message ?? "";
    expect(message).toContain("reason=memory-limit");
    expect(message).toContain(`runId=${run.runId}`);
    expect(message).toContain("sessionId=agent:general:subagent:helper");
    expect(message).toContain(`pid=${run.pid}`);
    expect(message).toContain("measured=1735MiB(pss) limit=1638MiB rss=3900MiB processes=9 rssFallback=1/9");
    // The first 60 characters, not the whole command.
    expect(message).toContain('command="npx remotion render src/index.ts Local /tmp/out.mp4 --concur…"');
  });

  it("names a timeout with its limit", async () => {
    const supervisor = createProcessSupervisor();
    const run = await spawnIdle(supervisor, { sessionId: "s-timeout", commandLabel: "sleep 30", timeoutMs: 20 });
    await run.wait();

    const message = stopLines()[0]?.message ?? "";
    expect(message).toContain("reason=overall-timeout");
    expect(message).toContain("limit=0.0s");
    expect(message).toContain('command="sleep 30"');
  });

  it("names the disk safeguard for every command it stops", async () => {
    const supervisor = createProcessSupervisor();
    const first = await spawnIdle(supervisor, { sessionId: "s-disk-1", commandLabel: "du -sh ~" });
    const second = await spawnIdle(supervisor, { sessionId: "s-disk-2", commandLabel: "tar czf backup.tgz ." });

    supervisor.cancelAll("disk-safeguard");
    await Promise.all([first.wait(), second.wait()]);

    const lines = stopLines();
    expect(lines.map((line) => line.level)).toEqual(["warn", "warn"]);
    expect(lines.every((line) => line.message.includes("reason=disk-safeguard"))).toBe(true);
  });

  it("logs a cancel once, at info, however many times it is asked", async () => {
    const supervisor = createProcessSupervisor();
    const run = await spawnIdle(supervisor, { sessionId: "s-cancel", commandLabel: "sleep 30" });

    supervisor.cancel(run.runId, "manual-cancel");
    supervisor.cancel(run.runId, "manual-cancel");
    await run.wait();

    const lines = stopLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("info");
    expect(lines[0]?.message).toContain("reason=manual-cancel");
  });

  it("masks a secret in the command before cutting it to length", async () => {
    const supervisor = createProcessSupervisor();
    const token = "ghp_0123456789abcdefghijklmnopqrstuvwxyzAB";
    const run = await spawnIdle(supervisor, {
      sessionId: "s-secret",
      commandLabel: `curl -H "Authorization: Bearer ${token}" https://api.example.com/repos`,
    });

    supervisor.cancel(run.runId, "manual-cancel");
    await run.wait();

    const message = stopLines()[0]?.message ?? "";
    expect(message).toContain("reason=manual-cancel");
    expect(message).not.toContain(token);
    expect(message).not.toContain(token.slice(0, 20));
  });

  it("logs nothing for a command that exits by itself", async () => {
    const supervisor = createProcessSupervisor();
    const run = await supervisor.spawn({
      backendId: "test",
      mode: "child",
      sessionId: "s-clean",
      argv: [process.execPath, "-e", "0"],
      stdinMode: "pipe-closed",
    });
    await run.wait();

    expect(stopLines()).toHaveLength(0);
  });
});
