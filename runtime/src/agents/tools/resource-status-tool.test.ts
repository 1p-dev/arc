import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing as browserRuntimeTesting } from "../../browser/resource-diagnostics-runtime.js";
import { resetExecMemoryReservationsForTests, reserveExecMemoryBudget } from "../../infra/resource-exec-budget.js";
import {
  resetResourceMonitorForTests,
  setResourceMonitorSnapshotForTests,
  type ResourceSnapshot,
} from "../../infra/resource-monitor.js";
import { CONFIG_DIR } from "../../utils.js";
import {
  __testing as resourceStatusTesting,
  buildResourceStatusPayload,
  createResourceStatusTool,
} from "./resource-status-tool.js";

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

beforeEach(() => {
  resourceStatusTesting.setBrowserDepsForTest({
    listChromeMcpSessions: (() => []) as never,
    listRecentBrowserSessionReleases: (() => []) as never,
    loadConfig: (() => ({ browser: {} })) as never,
    readBrowserProcessTable: (() => []) as never,
  });
});

afterEach(() => {
  resetExecMemoryReservationsForTests();
  resetResourceMonitorForTests();
  resourceStatusTesting.setBrowserDepsForTest(null);
  browserRuntimeTesting.setProfileStatusReaderForTest(null);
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
  return (buildResourceStatusPayload(Date.now()) as { gatewayMemory?: GatewayMemoryPayload }).gatewayMemory;
}

describe("resource status gateway memory attribution", () => {
  it("reports the heap split against the container limit", () => {
    setResourceMonitorSnapshotForTests(withGateway());

    const gatewayMemory = readGatewayMemoryPayload();
    expect(gatewayMemory).toMatchObject({
      rssMiB: 2210,
      heapUsedMiB: 300,
      heapLimitMiB: 4096,
      // 2210 of a 4 GiB container: the runtime alone is over half the envelope.
      percentOfContainerLimit: 54,
    });
  });

  it("gives advice in exactly one place", () => {
    setResourceMonitorSnapshotForTests(withGateway());

    // A composition note used to sit beside the diagnosis and could contradict
    // it: on a healthy runtime it said "this is retention: debug.heapsnapshot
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

  it("tells the caller that shedding agent work cannot reclaim Player One's own memory", () => {
    const base = withGateway();
    setResourceMonitorSnapshotForTests({
      ...base,
      state: "high",
      topProcesses: [{ pid: process.pid, ppid: 1, name: "player-one-gateway", rssBytes: 2210 * MIB }],
    });

    const recommendation = (buildResourceStatusPayload(Date.now()) as { recommendation: string }).recommendation;
    expect(recommendation).toContain("Player One itself");
    expect(recommendation).toContain("will not reclaim it");
  });

  it("still blames the workload when the largest consumer is not the gateway", () => {
    setResourceMonitorSnapshotForTests({
      ...withGateway(),
      state: "high",
      topProcesses: [{ pid: process.pid + 1, ppid: process.pid, name: "chrome", rssBytes: 1900 * MIB }],
    });

    const recommendation = (buildResourceStatusPayload(Date.now()) as { recommendation: string }).recommendation;
    expect(recommendation).toContain("chrome");
    expect(recommendation).not.toContain("Player One itself");
  });
});

describe("resource status browser ownership", () => {
  it("includes the already-running local browser and exact tab count in the native tool", async () => {
    setResourceMonitorSnapshotForTests(snapshot());
    browserRuntimeTesting.setProfileStatusReaderForTest(async () => [
      {
        name: "player-one",
        transport: "cdp",
        cdpPort: 18800,
        cdpUrl: "http://127.0.0.1:18800",
        color: "#ff4500",
        driver: "player-one",
        running: true,
        tabCount: 3,
        isDefault: true,
        isRemote: false,
      },
    ]);

    const result = await createResourceStatusTool().execute("resource-test", {});
    const browser = (result.details as { browser: Record<string, unknown> }).browser;

    expect(browser).toMatchObject({
      processes: { available: true, count: null, privateBytes: null, measuredCount: 0 },
      profiles: [
        {
          profile: "player-one",
          transport: "cdp",
          processCount: null,
          state: "running",
          tabCount: 3,
        },
      ],
    });
    expect(JSON.stringify(browser)).not.toContain("127.0.0.1");
    expect(JSON.stringify(browser)).not.toContain("18800");
  });

  it("annotates proved live and orphan processes without labelling unsafe browsers", () => {
    const nowMs = 1_800_000;
    const managedRoot = path.join(CONFIG_DIR, "browser");
    const liveDir = path.join(managedRoot, "client-one", "user-data");
    const orphanDir = path.join(managedRoot, "orphaned", "user-data");
    const playerOneDir = path.join(managedRoot, "player-one", "user-data");
    const unconfiguredDir = path.join(managedRoot, "unconfigured", "user-data");
    const externalDir = path.resolve(CONFIG_DIR, "..", "external-browser", "user-data");
    resourceStatusTesting.setBrowserDepsForTest({
      listChromeMcpSessions: (() => [
        {
          profile: "client-one",
          userDataDir: liveDir,
          transportPid: 101,
          createdAtMs: nowMs - 120_000,
          lastUsedAtMs: nowMs - 61_000,
          ageMs: 120_000,
          idleMs: 61_000,
          ready: true,
          activeCalls: 0,
        },
        {
          profile: "external",
          userDataDir: externalDir,
          transportPid: 107,
          createdAtMs: nowMs - 180_000,
          lastUsedAtMs: nowMs - 90_000,
          ageMs: 180_000,
          idleMs: 90_000,
          ready: true,
          activeCalls: 0,
        },
      ]) as never,
      listRecentBrowserSessionReleases: (() => [
        {
          atMs: nowMs - 5_000,
          profile: "released-one",
          tier: 1,
          note: "browser session for profile released-one released; pages closed, logins kept",
        },
      ]) as never,
      loadConfig: (() => ({
        browser: {
          defaultProfile: "player-one",
          profiles: {
            "client-one": {
              driver: "existing-session",
              userDataDir: liveDir,
              color: "#123456",
            },
            orphaned: {
              driver: "existing-session",
              userDataDir: orphanDir,
              color: "#654321",
            },
            "player-one": { cdpPort: 19999, color: "#111111" },
            external: {
              driver: "existing-session",
              userDataDir: externalDir,
              color: "#222222",
            },
          },
        },
      })) as never,
      readBrowserProcessTable: (() => [
        { pid: 102, cmdline: ["chromium", `--user-data-dir=${liveDir}`] },
        { pid: 103, cmdline: ["chromium", `--user-data-dir=${orphanDir}`] },
        { pid: 104, cmdline: ["chromium", `--user-data-dir=${playerOneDir}`] },
        { pid: 105, cmdline: ["chromium", `--user-data-dir=${externalDir}`] },
        { pid: 106, cmdline: ["chromium", `--user-data-dir=${unconfiguredDir}`] },
        { pid: 108, cmdline: ["node", "helper.js", `--user-data-dir=${orphanDir}`] },
      ]) as never,
    });
    setResourceMonitorSnapshotForTests({
      ...snapshot(),
      atMs: nowMs,
      state: "high",
      topProcesses: [101, 102, 103, 104, 105, 106, 107, 108].map((pid) => ({
        pid,
        ppid: 1,
        name: pid === 101 ? "node" : "chromium",
        rssBytes: 100 * MIB,
      })),
    });

    const payload = buildResourceStatusPayload(nowMs) as {
      topProcesses: Array<{ pid: number; note?: string }>;
      browser: {
        sessions: Array<Record<string, unknown>>;
        recentReleases: Array<Record<string, unknown>>;
        processes: {
          available: boolean;
          count: number | null;
          privateBytes: number | null;
          measuredCount: number;
        };
        profiles: Array<Record<string, unknown>>;
      };
      recommendation: string;
    };
    const notes = new Map(payload.topProcesses.map((entry) => [entry.pid, entry.note]));

    expect(notes.get(101)).toBe("browser session, profile client-one, idle 1m");
    expect(notes.get(102)).toBe("browser session, profile client-one, idle 1m");
    expect(notes.get(103)).toBe("orphan, will be reaped");
    expect(notes.get(104)).toBe("managed browser profile player-one");
    expect(notes.get(105)).toBeUndefined();
    expect(notes.get(106)).toBeUndefined();
    expect(notes.get(107)).toBeUndefined();
    expect(notes.get(108)).toBeUndefined();
    expect(payload.browser.sessions).toEqual([
      {
        profile: "client-one",
        transportPid: 101,
        ageMs: 120_000,
        idleMs: 61_000,
        ready: true,
        activeCalls: 0,
        owned: true,
      },
      {
        profile: "external",
        transportPid: 107,
        ageMs: 180_000,
        idleMs: 90_000,
        ready: true,
        activeCalls: 0,
        owned: false,
      },
    ]);
    for (const session of payload.browser.sessions) {
      expect(session).not.toHaveProperty("userDataDir");
    }
    expect(payload.browser.recentReleases).toEqual([
      expect.objectContaining({
        profile: "released-one",
        note: "browser session for profile released-one released; pages closed, logins kept",
      }),
    ]);
    expect(payload.browser.processes).toEqual({
      available: true,
      count: 4,
      privateBytes: null,
      measuredCount: 0,
    });
    expect(payload.browser.profiles).toContainEqual({
      profile: "player-one",
      transport: "cdp",
      processCount: 1,
      state: "running",
      connectionCount: 0,
      activeCalls: 0,
      idleMs: null,
      tabCount: null,
    });
    expect(JSON.stringify(payload.browser)).not.toContain(liveDir);
    expect(JSON.stringify(payload.browser)).not.toContain(externalDir);
    expect(payload.recommendation).toContain("inspect browser.sessions");
  });
});

type DiskPayload = {
  attributionAgeMs?: number;
  mounts: Array<{
    label: string;
    usedMiB: number;
    attributedMiB?: number;
    unmeasuredMiB?: number;
    scanComplete?: boolean;
  }>;
  attribution?: Array<{
    label: string;
    sizeMiB: number;
    truncated?: boolean;
    atLeast?: boolean;
    unreadable?: boolean;
  }>;
};

function diskMount(mountPath: string, label: string, totalMiB: number, freeMiB: number) {
  return {
    path: mountPath,
    label,
    totalBytes: totalMiB * MIB,
    freeBytes: freeMiB * MIB,
    fraction: (totalMiB - freeMiB) / totalMiB,
  };
}

function diskRow(
  label: string,
  rowPath: string,
  sizeMiB: number,
  flags: { truncated?: boolean; unreadable?: boolean } = {},
) {
  return {
    label,
    path: rowPath,
    bytes: sizeMiB * MIB,
    truncated: flags.truncated === true,
    ...(flags.unreadable ? { unreadable: true } : {}),
  };
}

function withDisk(disk: Partial<NonNullable<ResourceSnapshot["disk"]>>, nowMs: number): ResourceSnapshot {
  const mounts = disk.mounts ?? [];
  return {
    ...snapshot(),
    disk: {
      state: "high",
      atMs: nowMs - 5_000,
      fraction: mounts.reduce((worst, m) => Math.max(worst, m.fraction), 0),
      mounts,
      ...disk,
    },
  };
}

function readDisk(nowMs: number): { disk: DiskPayload; diskRecommendation?: string } {
  return buildResourceStatusPayload(nowMs) as { disk: DiskPayload; diskRecommendation?: string };
}

describe("resource status disk attribution (#918)", () => {
  it("states the unmeasured remainder and never calls a truncated row the largest consumer", () => {
    // The tenant-1a2b3c4e reading: 21 GB used, rows totalling 12.5 GB, two of them
    // cut short by the bounded walk, 8.5 GB that no row accounts for.
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk(
        {
          mounts: [diskMount("/data/state", "state", 30 * 1024, 9 * 1024)],
          attribution: [
            diskRow("workspaces", "/data/state/workspaces", 6144, { truncated: true }),
            diskRow("tools", "/data/state/tools", 3568, { truncated: true }),
            diskRow("sessions", "/data/state/agents", 2048),
            diskRow("other", "", 1039),
            diskRow("browser", "/data/state/browser", 1),
            diskRow("runtime-principals", "/data/state/runtime-principals", 0, { truncated: true, unreadable: true }),
          ],
          attributionAtMs: nowMs - 60_000,
        },
        nowMs,
      ),
    );

    const { disk, diskRecommendation } = readDisk(nowMs);

    expect(disk.mounts[0]).toMatchObject({
      usedMiB: 21504,
      attributedMiB: 12800,
      unmeasuredMiB: 8704,
      scanComplete: false,
    });
    expect(disk.attributionAgeMs).toBe(60_000);
    expect(disk.attribution?.[0]).toMatchObject({ label: "workspaces", sizeMiB: 6144, truncated: true, atLeast: true });
    expect(disk.attribution?.[2]).toEqual({ label: "sessions", sizeMiB: 2048 });
    // Dropped before: a folder the walk may not read read as a plain 0 MiB.
    expect(disk.attribution?.[5]).toMatchObject({ label: "runtime-principals", sizeMiB: 0, unreadable: true });

    expect(diskRecommendation).not.toContain("Largest consumer");
    expect(diskRecommendation).toContain(
      "Largest measured: workspaces (at least 6144 MiB, scan incomplete); 8704 MiB (40% of used) not measured; " +
        "confirm with a targeted du before acting on these figures.",
    );
  });

  it("does not crown a 1 MiB row on a disk at 88% (the reported v0.3.255 reading)", () => {
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk(
        {
          mounts: [diskMount("/data/state", "state", 9979, 1199)],
          attribution: [
            diskRow("browser", "/data/state/browser", 1),
            diskRow("tools", "/data/state/tools", 0.4, { truncated: true }),
            diskRow("workspaces", "/data/state/workspaces", 0.2, { truncated: true }),
          ],
          attributionAtMs: nowMs - 1_000,
        },
        nowMs,
      ),
    );

    const { disk, diskRecommendation } = readDisk(nowMs);

    expect(disk.mounts[0]).toMatchObject({ usedMiB: 8780, unmeasuredMiB: 8778, scanComplete: false });
    expect(diskRecommendation).not.toContain("Largest consumer");
    expect(diskRecommendation).toContain(
      "Largest measured: browser (1 MiB, scan incomplete); 8778 MiB (100% of used) not measured",
    );
  });

  it("keeps the old wording for a complete scan that leaves little unmeasured", () => {
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk(
        {
          state: "elevated",
          mounts: [diskMount("/data/state", "state", 20 * 1024, 10 * 1024)],
          attribution: [
            diskRow("media", "/data/state/media", 6144),
            diskRow("sessions", "/data/state/agents", 3072),
            diskRow("logs", "/data/state/logs", 512),
          ],
          attributionAtMs: nowMs - 1_000,
        },
        nowMs,
      ),
    );

    const { disk, diskRecommendation } = readDisk(nowMs);

    expect(diskRecommendation).toBe(
      "Disk usage is elevated but workable. Avoid unnecessary large writes. Largest consumer: media (6144 MiB).",
    );
    expect(disk.mounts[0]).toMatchObject({ attributedMiB: 9728, unmeasuredMiB: 512, scanComplete: true });
    expect(disk.attribution?.[0]).toEqual({ label: "media", sizeMiB: 6144 });
  });

  it("reports each mount against its own rows and sums the remainder across them", () => {
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk(
        {
          mounts: [
            diskMount("/data/state", "state", 50 * 1024, 30 * 1024),
            diskMount("/home/node/.1p/workspace", "workspace", 100 * 1024, 40 * 1024),
          ],
          attribution: [
            diskRow("workspace", "/home/node/.1p/workspace", 25 * 1024, { truncated: true }),
            diskRow("sessions", "/data/state/agents", 15 * 1024),
          ],
          attributionAtMs: nowMs - 1_000,
        },
        nowMs,
      ),
    );

    const { disk, diskRecommendation } = readDisk(nowMs);

    expect(disk.mounts).toEqual([
      expect.objectContaining({ label: "state", attributedMiB: 15360, unmeasuredMiB: 5120, scanComplete: true }),
      expect.objectContaining({ label: "workspace", attributedMiB: 25600, unmeasuredMiB: 35840, scanComplete: false }),
    ]);
    expect(diskRecommendation).toContain(
      "Largest measured: workspace (at least 25600 MiB, scan incomplete); 40960 MiB (50% of used) not measured",
    );
  });

  it("counts the folded other row on the first mount instead of leaving it unmeasured", () => {
    // `other` is the measured tail folded into one row with no path. Matched by
    // path it would belong to no mount, and its bytes would read as unmeasured.
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk(
        {
          mounts: [
            diskMount("/data/state", "state", 20 * 1024, 10 * 1024),
            diskMount("/home/node/.1p/workspace", "workspace", 10 * 1024, 8 * 1024),
          ],
          attribution: [
            diskRow("media", "/data/state/media", 4096),
            diskRow("other", "", 5120),
            diskRow("workspace", "/home/node/.1p/workspace", 1536),
          ],
          attributionAtMs: nowMs - 1_000,
        },
        nowMs,
      ),
    );

    const { disk } = readDisk(nowMs);

    expect(disk.mounts[0]).toMatchObject({
      label: "state",
      attributedMiB: 9216,
      unmeasuredMiB: 1024,
      scanComplete: true,
    });
    expect(disk.mounts[1]).toMatchObject({ label: "workspace", attributedMiB: 1536, unmeasuredMiB: 512 });
  });

  it("claims no coverage before the first attribution walk", () => {
    const nowMs = Date.now();
    setResourceMonitorSnapshotForTests(
      withDisk({ mounts: [diskMount("/data/state", "state", 10 * 1024, 512)] }, nowMs),
    );

    const { disk, diskRecommendation } = readDisk(nowMs);

    expect(disk.mounts[0]).not.toHaveProperty("scanComplete");
    expect(disk.mounts[0]).not.toHaveProperty("unmeasuredMiB");
    expect(disk.attributionAgeMs).toBeUndefined();
    expect(diskRecommendation).toBe(
      "Disk space is running low. Prefer cleanup over new large writes and avoid generating big files.",
    );
  });
});
