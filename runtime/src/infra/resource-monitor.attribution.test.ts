import { describe, expect, it } from "vitest";
import type { RunRecord } from "../process/supervisor/types.js";
import {
  attributeProcessesToRuns,
  readGatewayMemory,
  updateRecentPressurePeak,
} from "./resource-monitor.js";

describe("gateway memory reading", () => {
  it("splits resident memory into heap, off-heap and V8's ceiling", () => {
    const gateway = readGatewayMemory();

    for (const value of Object.values(gateway)) {
      expect(value).toBeTypeOf("number");
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
    // The invariants that make the split readable: live JS cannot exceed the
    // heap it lives in, and V8's ceiling bounds that heap.
    expect(gateway.heapUsedBytes).toBeLessThanOrEqual(gateway.heapTotalBytes);
    expect(gateway.heapTotalBytes).toBeLessThanOrEqual(gateway.heapLimitBytes);
  });
});

describe("recent pressure peak", () => {
  it("survives a calmer final sample and expires after ten minutes", () => {
    const peak = updateRecentPressurePeak({
      current: null,
      state: "critical",
      fraction: 0.96,
      atMs: 1_000,
    });
    expect(
      updateRecentPressurePeak({
        current: peak,
        state: "elevated",
        fraction: 0.8,
        atMs: 2_000,
      }),
    ).toEqual(peak);
    expect(
      updateRecentPressurePeak({
        current: peak,
        state: "ok",
        fraction: 0.5,
        atMs: 1_000 + 10 * 60_000 + 1,
      }),
    ).toBeNull();
  });
});

describe("resource process attribution", () => {
  it("attributes a worker process to the command root and its agent session", () => {
    const now = Date.now();
    const records: RunRecord[] = [
      {
        runId: "run-1",
        sessionId: "agent:coder:main",
        backendId: "exec-host",
        commandLabel: "pnpm check",
        pid: 10,
        startedAtMs: now,
        lastOutputAtMs: now,
        createdAtMs: now,
        updatedAtMs: now,
        state: "running",
      },
    ];
    const processes = [
      { pid: 10, ppid: 1, name: "node", rssBytes: 100 },
      { pid: 11, ppid: 10, name: "worker", rssBytes: 200 },
      { pid: 20, ppid: 1, name: "other", rssBytes: 300 },
    ];
    const attributed = attributeProcessesToRuns(processes, records);
    expect(attributed[1]?.owner).toEqual({
      runId: "run-1",
      sessionKey: "agent:coder:main",
      command: "pnpm check",
    });
    expect(attributed[2]?.owner).toBeUndefined();
  });
});
