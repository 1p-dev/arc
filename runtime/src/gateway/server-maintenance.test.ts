import { afterEach, describe, expect, it, vi } from "vitest";
import type { HealthSummary } from "../commands/health.js";
import { __resetPeriodicTasksForTest } from "../infra/periodic-tasks.js";
import { __resetGatewayMediaRetentionForTest, readGatewayMediaRetention } from "../media/gateway-retention.js";
import type { ChatAbortControllerEntry } from "./chat-abort.js";
import { __resetMaintenanceRegistrationsForTest, registerMaintenanceJob } from "./maintenance-scheduler.js";
import type { MaintenanceTasksList } from "./maintenance-tasks.js";
import {
  HEALTH_REFRESH_INTERVAL_MS,
  MAINTENANCE_SWEEP_INTERVAL_MS,
  ORPHAN_INDEX_SWEEP_INTERVAL_MS,
  TICK_INTERVAL_MS,
} from "./server-constants.js";
import type * as ServerMaintenance from "./server-maintenance.js";

const defaultTempCleanupResult = () => ({ removed: 0, skipped: 0, failed: 0 });
const defaultUsagePruneResult = () => ({ deletedByAge: 0, deletedByCeiling: 0 });
const defaultVaultSweepResult = () => ({ removed: 0, kept: 0, skipped: 0, failed: 0, unverified: 0, overCap: 0 });

const cleanOldMediaMock = vi.fn(async () => {});
const reapStaleManagedTempEntriesMock = vi.fn(async () => defaultTempCleanupResult());
// Every job body is a mock, so these tests never touch a real usage database,
// chat index or routing store, and a job's duration is whatever the test says.
const pruneUsageEventsMock = vi.fn(() => defaultUsagePruneResult());
const runOrphanIndexSweepMock = vi.fn(async () => {});
const runChatMeaningRoundMock = vi.fn(async () => {});
const maintainRoutingStoreAsyncMock = vi.fn(async () => {});
const sweepStaleVaultMaterialDirsMock = vi.fn(async () => defaultVaultSweepResult());
const resolveAgentSessionDirsMock = vi.fn(async (): Promise<string[]> => []);
const runHarnessHeartbeatMock = vi.fn(async () => {});
const runRouterBackgroundSyncMock = vi.fn(async () => {});
const runPausedAccountUsageRecheckMock = vi.fn(async () => {});

// The coding harness heartbeat's body reads the session store and the queue; its
// own test (`harness-heartbeat.test.ts`) pins the real job. Here it is a job that
// does nothing, so the scheduler's rules are what these tests see.
vi.mock("./harness-heartbeat.js", () => ({
  harnessHeartbeatJob: () => ({
    name: "harness-heartbeat",
    label: "Coding harness check",
    description: "Finds a coding harness that died without anyone knowing, and sends it on again.",
    intervalMs: 15 * 60_000,
    run: runHarnessHeartbeatMock,
  }),
}));

// The background router account check has its own test (`router-panel/background-sync.test.ts`).
vi.mock("./router-panel/background-sync.js", () => ({
  routerBackgroundSyncJob: () => ({
    name: "router-account-sync",
    label: "Router account check",
    description:
      "Checks connected routers every 10 minutes for new or changed accounts. Does nothing when no router is connected.",
    intervalMs: 10 * 60_000,
    run: runRouterBackgroundSyncMock,
  }),
}));

// The periodic paused-account usage check has its own test (`paused-account-usage-recheck.test.ts`).
vi.mock("./paused-account-usage-recheck.js", () => ({
  pausedAccountUsageRecheckJob: () => ({
    name: "paused-account-usage-recheck",
    label: "Paused account usage check",
    description:
      "Checks usage now and then for accounts in a long pause and lifts the pause when a fresh reading shows room.",
    intervalMs: 5 * 60_000,
    run: runPausedAccountUsageRecheckMock,
  }),
}));

vi.mock("../infra/managed-temp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/managed-temp.js")>();
  return {
    ...actual,
    reapStaleManagedTempEntries: reapStaleManagedTempEntriesMock,
  };
});

vi.mock("../vault/material-sweep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../vault/material-sweep.js")>()),
  sweepStaleVaultMaterialDirs: sweepStaleVaultMaterialDirsMock,
}));

vi.mock("../media/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../media/store.js")>();
  return {
    ...actual,
    cleanOldMedia: cleanOldMediaMock,
  };
});

vi.mock("./usage-db/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./usage-db/store.js")>()),
  pruneUsageEvents: pruneUsageEventsMock,
}));

vi.mock("./chat-history-index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat-history-index.js")>()),
  runOrphanIndexSweep: runOrphanIndexSweepMock,
}));

vi.mock("../search/chat-meaning/backfill.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../search/chat-meaning/backfill.js")>()),
  runScheduledChatMeaningRound: runChatMeaningRoundMock,
}));

vi.mock("../agents/routing/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/routing/store.js")>()),
  maintainRoutingStoreAsync: maintainRoutingStoreAsyncMock,
}));

vi.mock("../agents/session-dirs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-dirs.js")>()),
  resolveAgentSessionDirs: resolveAgentSessionDirsMock,
}));

type MaintenanceTimers = ReturnType<typeof ServerMaintenance.startGatewayMaintenanceTimers>;

const MEDIA_CLEANUP_TTL_MS = 24 * 60 * 60_000;
const TEMP_CLEANUP_INTERVAL_MS = 24 * 60 * 60_000;
const VAULT_SWEEP_INTERVAL_MS = 10 * 60_000;
const ABORTED_RUN_TTL_MS = 60 * 60_000;
// The jobs that run at start go through the queue one tick apart, so the boot
// runs need a moment of fake time to drain, and a due job can start a few
// milliseconds after its due time when another one was due just before it.
const SETTLE_MS = 1_000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function createActiveRun(sessionKey: string): ChatAbortControllerEntry {
  const now = Date.now();
  return {
    controller: new AbortController(),
    sessionId: "sess-1",
    sessionKey,
    startedAtMs: now,
    expiresAtMs: now + ABORTED_RUN_TTL_MS,
  };
}

function createMaintenanceTimerDeps() {
  return {
    broadcast: () => {},
    nodeSendToAllSubscribed: () => {},
    nodeSendEvent: () => {},
    getPresenceVersion: () => 1,
    getHealthVersion: () => 1,
    refreshGatewayHealthSnapshot: async () => ({ ok: true }) as HealthSummary,
    logHealth: { error: () => {} },
    dedupe: new Map(),
    chatAbortControllers: new Map(),
    chatRunState: { abortedRuns: new Map() },
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatDeltaLastBroadcastLen: new Map(),
    removeChatRun: () => undefined,
    agentRunSeq: new Map(),
    nodeSendToSession: () => {},
  };
}

function stopMaintenanceTimers(timers: MaintenanceTimers) {
  clearInterval(timers.tickInterval);
  // Not awaited: a test can leave a job parked on a promise it never settles,
  // and on a fake clock the stop's own timeout would never fire.
  void timers.maintenance.stop({ timeoutMs: 0 });
}

/** A Map that reports when it is iterated: the dedupe sweep's first act is to walk the dedupe cache. */
class IterationObservingMap<K, V> extends Map<K, V> {
  onIterate: () => void = () => {};

  override [Symbol.iterator]() {
    this.onIterate();
    return super[Symbol.iterator]();
  }
}

/**
 * Records every maintenance job body as it starts and finishes, and fails on the
 * two shapes #13 is about: a job starting while another is still running, and a
 * job starting in the same tick as the one before it. The tick check queues a
 * timer at every start and finish; if the next job starts before that timer has
 * run, nothing else got a turn on the event loop between the two.
 */
function createJobRecorder() {
  const active = new Set<string>();
  const violations: string[] = [];
  const runs = new Map<string, number>();
  /** Every start in order, with its fake wall time. */
  const starts: Array<{ name: string; at: number }> = [];
  let lastBoundary: { after: string; passed: boolean } | null = null;
  const markBoundary = (after: string) => {
    const boundary = { after, passed: false };
    lastBoundary = boundary;
    setTimeout(() => {
      boundary.passed = true;
    }, 0);
  };
  const begin = (name: string) => {
    if (active.size > 0) {
      violations.push(`${name} started at ${Date.now()} while ${[...active].join(", ")} was running`);
    }
    if (lastBoundary && !lastBoundary.passed) {
      violations.push(`${name} started at ${Date.now()} in the same tick as ${lastBoundary.after}`);
    }
    active.add(name);
    runs.set(name, (runs.get(name) ?? 0) + 1);
    starts.push({ name, at: Date.now() });
    markBoundary(`${name} started`);
  };
  const end = (name: string) => {
    active.delete(name);
    markBoundary(`${name} finished`);
  };
  const timed = (name: string, ms: number) => async (): Promise<void> => {
    begin(name);
    await sleep(ms);
    end(name);
  };
  const instant = (name: string) => {
    begin(name);
    end(name);
  };
  return { violations, runs, starts, timed, instant };
}

function restoreDefaultImplementations() {
  for (const mock of [
    cleanOldMediaMock,
    reapStaleManagedTempEntriesMock,
    sweepStaleVaultMaterialDirsMock,
    pruneUsageEventsMock,
    runOrphanIndexSweepMock,
    maintainRoutingStoreAsyncMock,
    resolveAgentSessionDirsMock,
  ]) {
    mock.mockReset();
  }
  cleanOldMediaMock.mockImplementation(async () => {});
  reapStaleManagedTempEntriesMock.mockImplementation(async () => defaultTempCleanupResult());
  sweepStaleVaultMaterialDirsMock.mockImplementation(async () => defaultVaultSweepResult());
  pruneUsageEventsMock.mockImplementation(() => defaultUsagePruneResult());
  runOrphanIndexSweepMock.mockImplementation(async () => {});
  maintainRoutingStoreAsyncMock.mockImplementation(async () => {});
  resolveAgentSessionDirsMock.mockImplementation(async () => []);
}

describe("startGatewayMaintenanceTimers", () => {
  afterEach(() => {
    vi.useRealTimers();
    restoreDefaultImplementations();
    __resetPeriodicTasksForTest();
    __resetMaintenanceRegistrationsForTest();
    __resetGatewayMediaRetentionForTest();
  });

  // The structural property #13 asks for. Every job used to own a setInterval
  // created in the same tick at boot, so the boot runs started together and the
  // refresh, the usage prune and the media sweep all fell due together on the
  // hour. Over six hours of every job's cadence, routing maintenance included,
  // no job may start while another is running, nor in the same tick as the job
  // before it.
  it("never runs two maintenance jobs at once or in the same tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const recorder = createJobRecorder();
    const deps = createMaintenanceTimerDeps();
    const healthRefresh = recorder.timed("gateway-health-refresh", 1_500);
    deps.refreshGatewayHealthSnapshot = async () => {
      await healthRefresh();
      return { ok: true } as HealthSummary;
    };
    const dedupe = new IterationObservingMap<string, never>();
    dedupe.onIterate = () => recorder.instant("gateway-dedupe-sweep");
    deps.dedupe = dedupe;
    const tempSweep = recorder.timed("managed-temp-sweep", 2_000);
    reapStaleManagedTempEntriesMock.mockImplementation(async () => {
      await tempSweep();
      return defaultTempCleanupResult();
    });
    pruneUsageEventsMock.mockImplementation(() => {
      recorder.instant("usage-retention-prune");
      return defaultUsagePruneResult();
    });
    runOrphanIndexSweepMock.mockImplementation(recorder.timed("chat-index-orphan-sweep", 500));
    maintainRoutingStoreAsyncMock.mockImplementation(recorder.timed("routing-store-maintenance", 4_000));
    cleanOldMediaMock.mockImplementation(recorder.timed("media-cleanup", 3_000));

    const timers = startGatewayMaintenanceTimers({ ...deps, mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS });
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 + 10 * 60_000);

    expect(recorder.violations).toEqual([]);
    expect([...recorder.runs.keys()].toSorted()).toEqual(
      [
        "chat-index-orphan-sweep",
        "gateway-dedupe-sweep",
        "gateway-health-refresh",
        "managed-temp-sweep",
        "media-cleanup",
        "routing-store-maintenance",
        "usage-retention-prune",
      ].toSorted(),
    );
    // Serialized, every job keeps its cadence: the refresh its five minutes, the
    // two sweeps their minute.
    const sixHoursMs = 6 * 60 * 60_000;
    expect(recorder.runs.get("gateway-health-refresh")).toBeGreaterThanOrEqual(sixHoursMs / HEALTH_REFRESH_INTERVAL_MS);
    expect(recorder.runs.get("gateway-dedupe-sweep")).toBeGreaterThanOrEqual(
      sixHoursMs / MAINTENANCE_SWEEP_INTERVAL_MS,
    );
    expect(recorder.runs.get("chat-index-orphan-sweep")).toBeGreaterThanOrEqual(
      sixHoursMs / ORPHAN_INDEX_SWEEP_INTERVAL_MS,
    );

    stopMaintenanceTimers(timers);
  });

  // The timers that start outside this function (plugin services, boot modules,
  // lazy first use) join the gateway's scheduler through registerMaintenanceJob,
  // so it has to be the scheduler registrations go to: one held from before boot
  // joins at start, one made after boot joins at once, and both stay inside the
  // one-at-a-time rule.
  it("is the scheduler registerMaintenanceJob adds to, before its start and while it runs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    __resetMaintenanceRegistrationsForTest();
    const recorder = createJobRecorder();
    const deps = createMaintenanceTimerDeps();
    deps.refreshGatewayHealthSnapshot = async () => {
      await recorder.timed("gateway-health-refresh", 1_500)();
      return { ok: true } as HealthSummary;
    };
    registerMaintenanceJob({
      name: "registered-before-boot",
      label: "registered-before-boot",
      description: "A job the test registers.",
      intervalMs: 5 * 60_000,
      initialDelayMs: 0,
      run: recorder.timed("registered-before-boot", 700),
    });

    const timers = startGatewayMaintenanceTimers(deps);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const unregister = registerMaintenanceJob({
      name: "registered-after-boot",
      label: "registered-after-boot",
      description: "A job the test registers.",
      intervalMs: 60_000,
      initialDelayMs: 0,
      run: recorder.timed("registered-after-boot", 400),
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(recorder.violations).toEqual([]);
    expect(recorder.runs.get("registered-before-boot")).toBeGreaterThanOrEqual(4);
    expect(recorder.runs.get("registered-after-boot")).toBeGreaterThanOrEqual(10);
    expect(timers.maintenance.snapshot().jobs.map((job) => job.name)).toEqual(
      expect.arrayContaining(["gateway-health-refresh", "registered-before-boot", "registered-after-boot"]),
    );

    unregister();
    expect(timers.maintenance.snapshot().jobs.map((job) => job.name)).not.toContain("registered-after-boot");
    stopMaintenanceTimers(timers);
  });

  // Admin > Background Tasks (#69). server.impl.ts puts this scheduler's
  // `tasks` on the request context as `maintenanceTasks`; through that seam the
  // gateway methods answer with the gateway's own jobs and act on them. This
  // case builds that context by hand to drive the controls under fake timers;
  // that server.impl.ts really wires it is pinned on a booted gateway, full
  // and minimal, in server.minimal-boot.test.ts.
  it("answers the maintenance.tasks methods with its own jobs through the request context", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const { maintenanceTasksHandlers } = await import("./server-methods/maintenance-tasks.js");
    const refresh = vi.fn(async () => ({ ok: true }) as HealthSummary);
    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      refreshGatewayHealthSnapshot: refresh,
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });
    const context = { maintenanceTasks: timers.maintenance.tasks, logGateway: { info: () => {} } };
    type Answer = { ok: boolean; payload?: unknown; error?: { code: string; details?: unknown } };
    const call = async (method: keyof typeof maintenanceTasksHandlers, params: Record<string, unknown> = {}) => {
      let answer: Answer | null = null;
      const handler = maintenanceTasksHandlers[method];
      await handler({
        params,
        respond: (ok: boolean, payload?: unknown, error?: Answer["error"]) => {
          answer = { ok, payload, error };
        },
        client: { connId: "conn-1" },
        context,
      } as unknown as Parameters<typeof handler>[0]);
      if (!answer) {
        throw new Error(`${method} did not respond`);
      }
      return answer as Answer;
    };
    const list = async () => (await call("maintenance.tasks.list")).payload as MaintenanceTasksList;

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    const listed = await list();
    expect(listed.tasks.map((task) => [task.name, task.pausable])).toEqual([
      ["gateway-health-refresh", false],
      ["gateway-dedupe-sweep", true],
      ["routing-store-maintenance", true],
      ["managed-temp-sweep", true],
      ["vault-material-sweep", true],
      ["usage-retention-prune", true],
      ["chat-index-orphan-sweep", true],
      ["chat-meaning-backfill", true],
      ["harness-heartbeat", true],
      ["router-account-sync", true],
      ["paused-account-usage-recheck", true],
      ["media-cleanup", true],
    ]);
    // Every row has the operator's name for it and a sentence on what it does.
    for (const task of listed.tasks) {
      expect(task.label).toMatch(/^[A-Z][a-z]/);
      expect(task.description).toMatch(/^[A-Z].*\.$/);
    }
    expect(listed.tasks[0]).toMatchObject({
      label: "Channel health check",
      status: "waiting",
      sinceStart: { runs: 1, failures: 0 },
      lastRun: { result: "ok" },
    });
    expect(listed.summary).toMatchObject({ tasks: 12, running: 0, paused: 0, sinceStart: { runs: 5 } });

    const refused = await call("maintenance.tasks.pause", { name: "gateway-health-refresh" });
    expect(refused.error).toMatchObject({ code: "INVALID_REQUEST", details: { reason: "not_pausable" } });

    const paused = await call("maintenance.tasks.pause", { name: "media-cleanup" });
    expect(paused).toMatchObject({ ok: true, payload: { task: { name: "media-cleanup", status: "paused" } } });
    expect((await list()).summary.paused).toBe(1);

    // Run now works on the health check, and on the paused media cleanup, which stays paused.
    expect((await call("maintenance.tasks.runNow", { name: "gateway-health-refresh" })).ok).toBe(true);
    expect((await call("maintenance.tasks.runNow", { name: "media-cleanup" })).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);
    const media = (await list()).tasks.find((task) => task.name === "media-cleanup");
    expect(media).toMatchObject({ status: "paused", sinceStart: { runs: 2 }, runNowRequestedAt: null });

    expect((await call("maintenance.tasks.resume", { name: "media-cleanup" })).ok).toBe(true);
    expect((await list()).summary.paused).toBe(0);

    stopMaintenanceTimers(timers);
  });

  // Background Tasks (#69) shows a failed run as failed. These jobs used to
  // catch their own failures, so their rows read "OK" and "0 failed" while the
  // log said otherwise; they now throw them on, and onError keeps the line each
  // has always written.
  it("counts a failed temp, usage or media sweep as a failed run, and logs the same line as before", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    reapStaleManagedTempEntriesMock.mockRejectedValueOnce(new Error("EACCES: temp root"));
    pruneUsageEventsMock.mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY: usage.db is locked");
    });
    cleanOldMediaMock.mockRejectedValueOnce(new Error("EIO: media dir"));
    const logError = vi.fn<(msg: string) => void>();

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      logHealth: { error: logError },
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(logError.mock.calls.map(([line]) => line)).toEqual([
      "managed temp cleanup failed: EACCES: temp root",
      "usage retention failed: SQLITE_BUSY: usage.db is locked",
      "media cleanup failed: EIO: media dir",
    ]);
    const rows = timers.maintenance.tasks.listTasks().tasks;
    for (const [name, message] of [
      ["managed-temp-sweep", "EACCES: temp root"],
      ["usage-retention-prune", "SQLITE_BUSY: usage.db is locked"],
      ["media-cleanup", "EIO: media dir"],
    ]) {
      expect(rows.find((task) => task.name === name)).toMatchObject({
        lastRun: { result: "failed" },
        lastFailure: { message },
        sinceStart: { runs: 1, failures: 1 },
      });
    }
    stopMaintenanceTimers(timers);
  });

  // The minute the orphan sweep keeps between passes holds back history reads
  // only: every run of the job, scheduled or the operator's Run now, makes a
  // pass of its own (chat-history-index-guards.test.ts pins that side), so the
  // job has nothing to tell the sweep about the run. It runs once a minute, and
  // once more on each Run now.
  it("runs the chat index sweep every minute and on the operator's Run now", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(runOrphanIndexSweepMock).not.toHaveBeenCalled();
    expect(timers.maintenance.tasks.runNow("chat-index-orphan-sweep").ok).toBe(true);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(runOrphanIndexSweepMock).toHaveBeenCalledTimes(1);

    // The Run now's run is a normal run: the next is due a minute after it.
    await vi.advanceTimersByTimeAsync(5 * ORPHAN_INDEX_SWEEP_INTERVAL_MS);
    expect(runOrphanIndexSweepMock).toHaveBeenCalledTimes(6);
    expect(runOrphanIndexSweepMock.mock.calls.every((args) => args.length === 0)).toBe(true);
    stopMaintenanceTimers(timers);
  });

  // An in-process restart closes the gateway and boots it again in the same
  // process, and an owner that starts once per process does not register again.
  // Its job has to reach the scheduler the second boot starts.
  it("hands its registered jobs to the scheduler the next boot in the process starts", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    __resetMaintenanceRegistrationsForTest();
    const recorder = createJobRecorder();
    const deps = createMaintenanceTimerDeps();
    deps.refreshGatewayHealthSnapshot = async () => {
      await recorder.timed("gateway-health-refresh", 1_500)();
      return { ok: true } as HealthSummary;
    };
    registerMaintenanceJob({
      name: "registered-once-per-process",
      label: "registered-once-per-process",
      description: "A job the test registers.",
      intervalMs: 5 * 60_000,
      initialDelayMs: 0,
      run: recorder.timed("registered-once-per-process", 700),
    });

    const firstBoot = startGatewayMaintenanceTimers(deps);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(recorder.runs.get("registered-once-per-process")).toBe(2);
    stopMaintenanceTimers(firstBoot);

    await vi.advanceTimersByTimeAsync(30_000);
    const secondBoot = startGatewayMaintenanceTimers(deps);
    expect(secondBoot.maintenance.snapshot().jobs.map((job) => job.name)).toContain("registered-once-per-process");
    // Next due five minutes after its last run, at 10 minutes: not at the second boot.
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(recorder.runs.get("registered-once-per-process")).toBe(2);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(recorder.runs.get("registered-once-per-process")).toBe(3);
    expect(recorder.violations).toEqual([]);
    stopMaintenanceTimers(secondBoot);
  });

  // A liveness broadcast, not maintenance: clients time the connection out on
  // twice its period, so it must not wait behind a slow job. And a job that never
  // settles (a sweep stuck on a stalled mount) holds the queue only until its
  // ceiling: the jobs behind it carry on, and it is not started over itself.
  it("keeps the keepalive tick and the other jobs going while a maintenance job never settles", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    reapStaleManagedTempEntriesMock.mockImplementationOnce(() => new Promise(() => {}));
    const broadcast = vi.fn<(event: string, payload: unknown, opts?: unknown) => void>();
    const refresh = vi.fn(async () => ({ ok: true }) as HealthSummary);

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      broadcast,
      refreshGatewayHealthSnapshot: refresh,
    });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    // The boot refresh ran first; the temp sweep holds the queue behind it.
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(timers.maintenance.snapshot().running?.name).toBe("managed-temp-sweep");
    expect(pruneUsageEventsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * TICK_INTERVAL_MS);
    expect(broadcast.mock.calls.filter(([event]) => event === "tick")).toHaveLength(2);
    // Past its ceiling the queue moved on: the usage prune made its boot run.
    expect(pruneUsageEventsMock).toHaveBeenCalledTimes(1);
    expect(timers.maintenance.snapshot().jobs.find((job) => job.name === "managed-temp-sweep")).toMatchObject({
      overrunning: true,
      runs: 0,
    });

    // And the health refresh keeps its cadence behind the stuck sweep.
    await vi.advanceTimersByTimeAsync(HEALTH_REFRESH_INTERVAL_MS - 2 * TICK_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10 * HEALTH_REFRESH_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(12);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    stopMaintenanceTimers(timers);
  });

  // The operator's periods (2026-10-18): the channel health check every five
  // minutes, the two sweeps every minute. Background Tasks shows each job's
  // period from these rows.
  it("runs the channel health check every five minutes and both sweeps every minute", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());

    const intervals = new Map(timers.maintenance.tasks.listTasks().tasks.map((task) => [task.name, task.intervalMs]));
    expect(intervals.get("gateway-health-refresh")).toBe(5 * 60_000);
    expect(intervals.get("gateway-dedupe-sweep")).toBe(60_000);
    expect(intervals.get("chat-index-orphan-sweep")).toBe(60_000);

    stopMaintenanceTimers(timers);
  });

  // Both sweeps used to run on prime periods (71 s and 67 s) so that their own
  // setIntervals would rarely fire in the same tick as what was then a 60 s
  // health refresh. On the scheduler they run every minute and the refresh every
  // five minutes (operator, 2026-10-18). In the first four minutes the sweeps run
  // on their own. In the fifth all three fall due at the same moment (on this
  // fake clock the boot refresh starts at the scheduler's start), so the tie
  // goes in declaration order: the refresh, then each sweep, each only once the
  // job before it has finished and never in the tick it finished in. On a real
  // clock the boot refresh starts a little after the scheduler, so the sweeps
  // may go first; what is pinned for both is that the three never overlap or
  // share a tick.
  it("runs both sweeps every minute, and in the health refresh's minute after it, never in its tick", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const recorder = createJobRecorder();
    const deps = createMaintenanceTimerDeps();
    const healthRefresh = recorder.timed("gateway-health-refresh", 1_500);
    deps.refreshGatewayHealthSnapshot = async () => {
      await healthRefresh();
      return { ok: true } as HealthSummary;
    };
    const dedupe = new IterationObservingMap<string, never>();
    dedupe.onIterate = () => recorder.instant("gateway-dedupe-sweep");
    deps.dedupe = dedupe;
    runOrphanIndexSweepMock.mockImplementation(recorder.timed("chat-index-orphan-sweep", 500));
    const runId = "run-orphaned";
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    const bootAt = Date.now();
    const advanceTo = (sinceBootMs: number) => vi.advanceTimersByTimeAsync(bootAt + sinceBootMs - Date.now());
    const names = () => recorder.starts.map((start) => start.name);
    const sweeps = ["gateway-dedupe-sweep", "chat-index-orphan-sweep"];

    const timers = startGatewayMaintenanceTimers(deps);

    await advanceTo(MAINTENANCE_SWEEP_INTERVAL_MS - 1);
    expect(names()).toEqual(["gateway-health-refresh"]);
    expect(deps.chatRunBuffers.has(runId)).toBe(true);

    // The first minute: the sweeps run, and the refresh is not due.
    await advanceTo(MAINTENANCE_SWEEP_INTERVAL_MS + SETTLE_MS);
    expect(names()).toEqual(["gateway-health-refresh", ...sweeps]);
    expect(deps.chatRunBuffers.has(runId)).toBe(false);

    // Minutes two to four: the sweeps again, once a minute, still on their own.
    await advanceTo(HEALTH_REFRESH_INTERVAL_MS - 1);
    expect(names()).toEqual(["gateway-health-refresh", ...sweeps, ...sweeps, ...sweeps, ...sweeps]);

    // The fifth minute: all three.
    await advanceTo(HEALTH_REFRESH_INTERVAL_MS + 5 * SETTLE_MS);
    const fifthMinute = recorder.starts.slice(9);
    expect(fifthMinute.map((start) => start.name)).toEqual(["gateway-health-refresh", ...sweeps]);
    for (const start of fifthMinute) {
      expect(start.at - bootAt).toBeGreaterThanOrEqual(HEALTH_REFRESH_INTERVAL_MS);
      expect(start.at - bootAt).toBeLessThan(HEALTH_REFRESH_INTERVAL_MS + MAINTENANCE_SWEEP_INTERVAL_MS);
    }
    // The refresh ran for 1.5 s, and each sweep waited for it.
    expect(fifthMinute[1].at - fifthMinute[0].at).toBeGreaterThanOrEqual(1_500);
    expect(recorder.violations).toEqual([]);

    stopMaintenanceTimers(timers);
  });

  it("refreshes health once at start and then every refresh period", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const refresh = vi.fn(async () => ({ ok: true }) as HealthSummary);

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      refreshGatewayHealthSnapshot: refresh,
    });

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith({ probe: true });

    await vi.advanceTimersByTimeAsync(3 * HEALTH_REFRESH_INTERVAL_MS);
    expect(refresh).toHaveBeenCalledTimes(4);

    stopMaintenanceTimers(timers);
  });

  it("logs the first failed refresh as the initial one and later ones as periodic", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const logError = vi.fn<(msg: string) => void>();

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      refreshGatewayHealthSnapshot: async () => {
        throw new Error("probe down");
      },
      logHealth: { error: logError },
    });

    await vi.advanceTimersByTimeAsync(HEALTH_REFRESH_INTERVAL_MS + SETTLE_MS);

    expect(logError.mock.calls.map(([line]) => line)).toEqual([
      "initial refresh failed: probe down",
      "refresh failed: probe down",
    ]);

    stopMaintenanceTimers(timers);
  });

  it("does not schedule recursive media cleanup unless ttl is configured", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000 + SETTLE_MS);

    expect(cleanOldMediaMock).not.toHaveBeenCalled();
    expect(timers.maintenance.snapshot().jobs.map((job) => job.name)).not.toContain("media-cleanup");

    stopMaintenanceTimers(timers);
  });

  // The standalone media host (media/server.ts, media/store.ts) reads this mark
  // and leaves the media sweep to the gateway, so its two-minute sweeps never
  // delete gateway media early nor sweep what media-cleanup sweeps. The mark outlives
  // the scheduler, because an in-process restart is still a gateway process.
  it("marks the media directory as the gateway's, with the configured TTL or none, for the life of the process", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    expect(readGatewayMediaRetention()).toBeNull();

    const withTtl = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });
    expect(readGatewayMediaRetention()).toEqual({ ttlMs: MEDIA_CLEANUP_TTL_MS });
    stopMaintenanceTimers(withTtl);
    expect(readGatewayMediaRetention()).toEqual({ ttlMs: MEDIA_CLEANUP_TTL_MS });

    const withoutTtl = startGatewayMaintenanceTimers({ ...createMaintenanceTimerDeps() });
    expect(readGatewayMediaRetention()).toEqual({ ttlMs: null });
    stopMaintenanceTimers(withoutTtl);
  });

  it("runs startup media cleanup and repeats it hourly", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);
    expect(cleanOldMediaMock).toHaveBeenCalledWith(MEDIA_CLEANUP_TTL_MS, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    cleanOldMediaMock.mockClear();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);
    expect(cleanOldMediaMock).toHaveBeenCalledWith(MEDIA_CLEANUP_TTL_MS, {
      recursive: true,
      pruneEmptyDirs: true,
    });

    stopMaintenanceTimers(timers);
  });

  it("runs managed temp cleanup at startup and then once per day", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);
    reapStaleManagedTempEntriesMock.mockClear();

    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS - 2 * SETTLE_MS);
    expect(reapStaleManagedTempEntriesMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * SETTLE_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    stopMaintenanceTimers(timers);
  });

  // The key files of a killed `player-one-vault file` launcher. Boot is the run
  // that matters (a restart is what kills launchers), and the period is minutes.
  it("sweeps the Vault launcher's key files at startup and then every ten minutes", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());

    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(sweepStaleVaultMaterialDirsMock).toHaveBeenCalledTimes(1);
    sweepStaleVaultMaterialDirsMock.mockClear();

    await vi.advanceTimersByTimeAsync(VAULT_SWEEP_INTERVAL_MS - 2 * SETTLE_MS);
    expect(sweepStaleVaultMaterialDirsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2 * SETTLE_MS);
    expect(sweepStaleVaultMaterialDirsMock).toHaveBeenCalledTimes(1);

    stopMaintenanceTimers(timers);
  });

  it("counts a Vault key file directory it could not remove as a failed run, and says how many", async () => {
    vi.useFakeTimers();
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    sweepStaleVaultMaterialDirsMock.mockResolvedValueOnce({ ...defaultVaultSweepResult(), removed: 1, failed: 2 });
    const logError = vi.fn<(msg: string) => void>();

    const timers = startGatewayMaintenanceTimers({ ...createMaintenanceTimerDeps(), logHealth: { error: logError } });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);

    expect(logError).toHaveBeenCalledWith(
      "vault key file cleanup failed: could not remove stale key-file directories (2)",
    );
    expect(
      timers.maintenance.tasks.listTasks().tasks.find((task) => task.name === "vault-material-sweep"),
    ).toMatchObject({
      lastRun: { result: "failed" },
      sinceStart: { runs: 1, failures: 1 },
    });

    stopMaintenanceTimers(timers);
  });

  it("does not start managed temp cleanup again while a run is still going", async () => {
    vi.useFakeTimers();
    let resolveCleanup = () => {};
    reapStaleManagedTempEntriesMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCleanup = () => resolve(defaultTempCleanupResult());
        }),
    );
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers(createMaintenanceTimerDeps());
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(1);

    resolveCleanup();
    // The run overran its own interval, so it is next due one interval after
    // it finished.
    await vi.advanceTimersByTimeAsync(TEMP_CLEANUP_INTERVAL_MS + SETTLE_MS);
    expect(reapStaleManagedTempEntriesMock).toHaveBeenCalledTimes(2);

    stopMaintenanceTimers(timers);
  });

  it("does not start media cleanup again while a run is still going", async () => {
    vi.useFakeTimers();
    let resolveCleanup = () => {};
    cleanOldMediaMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCleanup = resolve;
        }),
    );
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");

    const timers = startGatewayMaintenanceTimers({
      ...createMaintenanceTimerDeps(),
      mediaCleanupTtlMs: MEDIA_CLEANUP_TTL_MS,
    });
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(1);

    resolveCleanup();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + SETTLE_MS);
    expect(cleanOldMediaMock).toHaveBeenCalledTimes(2);

    stopMaintenanceTimers(timers);
  });

  it("keeps stale buffers for active runs that still have abort controllers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-active";
    deps.chatAbortControllers.set(runId, createActiveRun("main"));
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS + SETTLE_MS);

    expect(deps.chatRunBuffers.get(runId)).toBe("buffer");
    expect(deps.chatDeltaSentAt.has(runId)).toBe(true);
    expect(deps.chatDeltaLastBroadcastLen.get(runId)).toBe(6);

    stopMaintenanceTimers(timers);
  });

  it("sweeps orphaned stale buffers once the abort controller is gone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-orphaned";
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS + SETTLE_MS);

    expect(deps.chatRunBuffers.has(runId)).toBe(false);
    expect(deps.chatDeltaSentAt.has(runId)).toBe(false);
    expect(deps.chatDeltaLastBroadcastLen.has(runId)).toBe(false);

    stopMaintenanceTimers(timers);
  });

  it("clears deltaLastBroadcastLen when aborted runs age out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-22T00:00:00Z"));
    const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
    const deps = createMaintenanceTimerDeps();
    const runId = "run-aborted";
    deps.chatRunState.abortedRuns.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatRunBuffers.set(runId, "buffer");
    deps.chatDeltaSentAt.set(runId, Date.now() - ABORTED_RUN_TTL_MS - 1);
    deps.chatDeltaLastBroadcastLen.set(runId, 6);

    const timers = startGatewayMaintenanceTimers(deps);

    await vi.advanceTimersByTimeAsync(MAINTENANCE_SWEEP_INTERVAL_MS + SETTLE_MS);

    expect(deps.chatRunState.abortedRuns.has(runId)).toBe(false);
    expect(deps.chatRunBuffers.has(runId)).toBe(false);
    expect(deps.chatDeltaSentAt.has(runId)).toBe(false);
    expect(deps.chatDeltaLastBroadcastLen.has(runId)).toBe(false);

    stopMaintenanceTimers(timers);
  });
});
