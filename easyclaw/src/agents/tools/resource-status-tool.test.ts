import { afterEach, describe, expect, it } from "vitest";
import {
  resetExecMemoryReservationsForTests,
  reserveExecMemoryBudget,
} from "../../infra/resource-exec-budget.js";
import {
  resetResourceMonitorForTests,
  setResourceMonitorSnapshotForTests,
  type ResourceSnapshot,
} from "../../infra/resource-monitor.js";
import { buildResourceStatusPayload } from "./resource-status-tool.js";

const GIB = 1024 ** 3;

function snapshot(): ResourceSnapshot {
  return {
    v: 1,
    atMs: Date.now(),
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: GIB,
      workingSetBytes: GIB,
      limitBytes: 4 * GIB,
      fraction: 0.25,
    },
    cpu: { percent: 1, throttledPercent: 0, cpuLimit: 1 },
    activity: { activeTasks: 0, queuedTasks: 0 },
    topProcesses: [],
    projectedMsToLimit: null,
  };
}

afterEach(() => {
  resetExecMemoryReservationsForTests();
  resetResourceMonitorForTests();
});

describe("resource status protected exec diagnostics", () => {
  it("returns reservation ownership and aggregate budget without command content", () => {
    setResourceMonitorSnapshotForTests(snapshot());
    const admission = reserveExecMemoryBudget(
      { containerLimitBytes: 4 * GIB, containerWorkingSetBytes: GIB },
      { agentId: "worker", sessionKey: "agent:worker:session" },
    );
    expect(admission.allowed).toBe(true);

    const payload = buildResourceStatusPayload(Date.now()) as {
      execReservations: {
        snapshotAtMs: number;
        note: string;
        count: number;
        reservedMiB: number;
        reservations: Array<{ owner: { agentId?: string; pid?: number } }>;
      };
    };
    expect(payload.execReservations).toMatchObject({ count: 1, reservedMiB: 1638 });
    expect(payload.execReservations.snapshotAtMs).toBeTypeOf("number");
    expect(payload.execReservations.note).toContain("current reservation snapshot");
    expect(payload.execReservations.note).toContain("later zero");
    expect(payload.execReservations.reservations[0]?.owner).toEqual({ agentId: "worker" });
    expect(JSON.stringify(payload.execReservations)).not.toContain("command");
  });
});
