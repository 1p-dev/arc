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
const MIB = 1024 ** 2;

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

type GatewayMemoryPayload = {
  rssMiB: number;
  heapUsedMiB: number;
  heapLimitMiB: number;
  percentOfContainerLimit: number | null;
  diagnosis?: { verdict: string; headline: string; nextStep: string; shedableByAgent: boolean };
};

function withGateway(gateway: Partial<ResourceSnapshot["gateway"]> = {}): ResourceSnapshot {
  return {
    ...snapshot(),
    gateway: {
      rssBytes: 2210 * MIB,
      heapTotalBytes: 400 * MIB,
      heapUsedBytes: 300 * MIB,
      externalBytes: 40 * MIB,
      arrayBuffersBytes: 10 * MIB,
      heapLimitBytes: 4096 * MIB,
      uptimeSeconds: 7096,
      ...gateway,
    },
  };
}

function readGatewayMemoryPayload(): GatewayMemoryPayload | undefined {
  return (buildResourceStatusPayload(Date.now()) as { gatewayMemory?: GatewayMemoryPayload })
    .gatewayMemory;
}

describe("resource status gateway memory attribution", () => {
  it("reports the heap split against the container limit", () => {
    setResourceMonitorSnapshotForTests(withGateway());

    const gatewayMemory = readGatewayMemoryPayload();
    expect(gatewayMemory).toMatchObject({
      rssMiB: 2210,
      heapUsedMiB: 300,
      heapLimitMiB: 4096,
      // 2210 of a 4 GiB container: the gateway alone is over half the envelope.
      percentOfContainerLimit: 54,
    });
  });

  it("gives advice in exactly one place", () => {
    setResourceMonitorSnapshotForTests(withGateway());

    // A composition note used to sit beside the diagnosis and could contradict
    // it: on a healthy gateway it said "this is retention: debug.heapsnapshot
    // will name the retainer" next to a verdict of "no action needed".
    expect(readGatewayMemoryPayload()).not.toHaveProperty("note");
  });

  it("does not send a healthy gateway for a heap snapshot", () => {
    // The reading that caught this on a live host: 946 MiB resident, 633 MiB
    // of it live JS, at 23% of the container.
    setResourceMonitorSnapshotForTests(
      withGateway({
        rssBytes: 946 * MIB,
        heapUsedBytes: 633 * MIB,
        heapTotalBytes: 671 * MIB,
        externalBytes: 8 * MIB,
        heapLimitBytes: 1998 * MIB,
      }),
    );

    const gatewayMemory = readGatewayMemoryPayload();
    expect(gatewayMemory?.diagnosis?.verdict).toBe("healthy");
    expect(JSON.stringify(gatewayMemory)).not.toContain("heapsnapshot");
  });

  it("omits the section for snapshots written before the field existed", () => {
    setResourceMonitorSnapshotForTests(snapshot());

    expect(readGatewayMemoryPayload()).toBeUndefined();
  });

  it("tells the caller that shedding agent work cannot reclaim Easy's own memory", () => {
    const base = withGateway();
    setResourceMonitorSnapshotForTests({
      ...base,
      state: "high",
      topProcesses: [{ pid: process.pid, ppid: 1, name: "easy-gateway", rssBytes: 2210 * MIB }],
    });

    const recommendation = (buildResourceStatusPayload(Date.now()) as { recommendation: string })
      .recommendation;
    expect(recommendation).toContain("Easy itself");
    expect(recommendation).toContain("will not reclaim it");
  });

  it("still blames the workload when the largest consumer is not the gateway", () => {
    setResourceMonitorSnapshotForTests({
      ...withGateway(),
      state: "high",
      topProcesses: [
        { pid: process.pid + 1, ppid: process.pid, name: "chrome", rssBytes: 1900 * MIB },
      ],
    });

    const recommendation = (buildResourceStatusPayload(Date.now()) as { recommendation: string })
      .recommendation;
    expect(recommendation).toContain("chrome");
    expect(recommendation).not.toContain("Easy itself");
  });
});
