import { describe, expect, it, vi } from "vitest";
import type { GatewayBonjourBeacon } from "../../infra/bonjour-discovery.js";
import { pickBeaconHost, pickGatewayPort } from "./discover.js";

const acquireGatewayLock = vi.fn(async (_opts?: { port?: number }) => ({
  release: vi.fn(async () => {}),
}));
const consumeGatewaySigusr1RestartAuthorization = vi.fn(() => true);
const isGatewaySigusr1RestartExternallyAllowed = vi.fn(() => false);
const markGatewaySigusr1RestartHandled = vi.fn();
const scheduleGatewaySigusr1Restart = vi.fn((_opts?: { delayMs?: number; reason?: string }) => ({
  ok: true,
  pid: process.pid,
  signal: "SIGUSR1" as const,
  delayMs: 0,
  mode: "emit" as const,
  coalesced: false,
  cooldownMsApplied: 0,
}));
const getActiveTaskCount = vi.fn(() => 0);
const markGatewayDraining = vi.fn();
const waitForActiveTasks = vi.fn(async (_timeoutMs: number) => ({ drained: true }));
const resetAllLanes = vi.fn();
const restartGatewayProcessWithFreshPid = vi.fn<
  () => { mode: "spawned" | "supervised" | "disabled" | "failed"; pid?: number; detail?: string }
>(() => ({ mode: "disabled" }));
const abortEmbeddedPiRun = vi.fn((_sessionId?: string, _opts?: { mode?: "all" | "compacting" }) => false);
const getActiveEmbeddedRunCount = vi.fn(() => 0);
const waitForActiveEmbeddedRuns = vi.fn(async (_timeoutMs: number) => ({ drained: true }));
const writeCleanShutdownSentinelSync = vi.fn((_reason: string, _stateDir?: string, _lifetime?: unknown) => {});
const recentEventLoopBlocks = vi.fn((_nowMs?: number): { lagMs: number; endedAtMs: number }[] => []);
const currentLifetimeMs = vi.fn((): number => 0);
const openLateBootStepNames = vi.fn((): string[] => []);
const DRAIN_TIMEOUT_LOG = "drain timeout reached; proceeding with restart";
const gatewayLog = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

vi.mock("../../infra/gateway-lock.js", async (importOriginal) => ({
  // Keep the real GatewayLockError so instanceof checks in run-loop.ts see
  // the same class the supervised-exit tests construct.
  ...(await importOriginal<typeof import("../../infra/gateway-lock.js")>()),
  acquireGatewayLock: (opts?: { port?: number }) => acquireGatewayLock(opts),
}));

vi.mock("../../infra/restart.js", () => ({
  consumeGatewaySigusr1RestartAuthorization: () => consumeGatewaySigusr1RestartAuthorization(),
  isGatewaySigusr1RestartExternallyAllowed: () => isGatewaySigusr1RestartExternallyAllowed(),
  markGatewaySigusr1RestartHandled: () => markGatewaySigusr1RestartHandled(),
  scheduleGatewaySigusr1Restart: (opts?: { delayMs?: number; reason?: string }) => scheduleGatewaySigusr1Restart(opts),
}));

vi.mock("../../infra/process-respawn.js", () => ({
  restartGatewayProcessWithFreshPid: () => restartGatewayProcessWithFreshPid(),
}));

vi.mock("../../process/command-queue.js", () => ({
  getActiveTaskCount: () => getActiveTaskCount(),
  markGatewayDraining: () => markGatewayDraining(),
  waitForActiveTasks: (timeoutMs: number) => waitForActiveTasks(timeoutMs),
  resetAllLanes: () => resetAllLanes(),
  // Pulled in transitively (auto-reply queue cleanup); not exercised by these
  // loop tests, so a no-op keeps the whole-module mock complete.
  clearCommandLane: () => {},
  isCommandLaneCancelled: () => false,
}));

vi.mock("../../agents/pi-embedded-runner/runs.js", () => ({
  abortEmbeddedPiRun: (sessionId?: string, opts?: { mode?: "all" | "compacting" }) =>
    abortEmbeddedPiRun(sessionId, opts),
  getActiveEmbeddedRunCount: () => getActiveEmbeddedRunCount(),
  getActiveEmbeddedRunPassiveWriter: () => undefined,
  waitForActiveEmbeddedRuns: (timeoutMs: number) => waitForActiveEmbeddedRuns(timeoutMs),
}));

vi.mock("../../infra/resource-safe-mode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/resource-safe-mode.js")>()),
  writeCleanShutdownSentinelSync: (reason: string, stateDir?: string, lifetime?: unknown) =>
    writeCleanShutdownSentinelSync(reason, stateDir, lifetime),
  currentLifetimeMs: () => currentLifetimeMs(),
}));

vi.mock("../../infra/event-loop-monitor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/event-loop-monitor.js")>()),
  recentEventLoopBlocks: (nowMs?: number) => recentEventLoopBlocks(nowMs),
}));

vi.mock("../../infra/boot-profiler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/boot-profiler.js")>()),
  openLateBootStepNames: () => openLateBootStepNames(),
}));

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ ...gatewayLog, child: () => gatewayLog }),
}));

const LOOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGUSR1"] as const;
type LoopSignal = (typeof LOOP_SIGNALS)[number];

function removeNewSignalListeners(signal: LoopSignal, existing: Set<(...args: unknown[]) => void>) {
  for (const listener of process.listeners(signal)) {
    const fn = listener as (...args: unknown[]) => void;
    if (!existing.has(fn)) {
      process.removeListener(signal, fn);
    }
  }
}

function addedSignalListener(signal: LoopSignal, existing: Set<(...args: unknown[]) => void>): (() => void) | null {
  const listeners = process.listeners(signal) as Array<(...args: unknown[]) => void>;
  for (let i = listeners.length - 1; i >= 0; i -= 1) {
    const listener = listeners[i];
    if (listener && !existing.has(listener)) {
      return listener as () => void;
    }
  }
  return null;
}

async function withIsolatedSignals(
  run: (helpers: { captureSignal: (signal: LoopSignal) => () => void }) => Promise<void>,
) {
  const existingListeners = Object.fromEntries(
    LOOP_SIGNALS.map((signal) => [signal, new Set(process.listeners(signal) as Array<(...args: unknown[]) => void>)]),
  ) as Record<LoopSignal, Set<(...args: unknown[]) => void>>;
  const captureSignal = (signal: LoopSignal) => {
    const listener = addedSignalListener(signal, existingListeners[signal]);
    if (!listener) {
      throw new Error(`expected new ${signal} listener`);
    }
    return () => listener();
  };
  try {
    await run({ captureSignal });
  } finally {
    for (const signal of LOOP_SIGNALS) {
      removeNewSignalListeners(signal, existingListeners[signal]);
    }
  }
}

function createRuntimeWithExitSignal(exitCallOrder?: string[]) {
  let resolveExit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const runtime = {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn((code: number) => {
      exitCallOrder?.push("exit");
      resolveExit(code);
    }),
  };
  return { runtime, exited };
}

type GatewayCloseFn = (...args: unknown[]) => Promise<void>;
type LoopRuntime = {
  log: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  exit: (code: number) => void;
};

function createSignaledStart(close: GatewayCloseFn) {
  let resolveStarted: (() => void) | null = null;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const start = vi.fn(async () => {
    resolveStarted?.();
    return { close };
  });
  return { start, started };
}

async function runLoopWithStart(params: { start: ReturnType<typeof vi.fn>; runtime: LoopRuntime; lockPort?: number }) {
  vi.resetModules();
  const { runGatewayLoop } = await import("./run-loop.js");
  const loopPromise = runGatewayLoop({
    start: params.start as unknown as Parameters<typeof runGatewayLoop>[0]["start"],
    runtime: params.runtime,
    lockPort: params.lockPort,
  });
  return { loopPromise };
}

async function waitForStart(started: Promise<void>) {
  await started;
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function createSignaledLoopHarness(exitCallOrder?: string[]) {
  const close = vi.fn(async () => {});
  const { start, started } = createSignaledStart(close);
  const { runtime, exited } = createRuntimeWithExitSignal(exitCallOrder);
  const { loopPromise } = await runLoopWithStart({ start, runtime });
  await waitForStart(started);
  return { close, start, runtime, exited, loopPromise };
}

describe("runGatewayLoop", () => {
  it("exits 0 on SIGTERM after graceful close", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { close, runtime, exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      expect(close).toHaveBeenCalledWith({
        reason: "gateway stopping",
        restartExpectedMs: null,
      });
      expect(runtime.exit).toHaveBeenCalledWith(0);
    });
  });

  async function withWarmupState(state: Record<string, unknown> | undefined, run: () => Promise<void>) {
    const g = globalThis as Record<string, unknown>;
    const saved = g.__gatewayWarmupState;
    if (state === undefined) {
      delete g.__gatewayWarmupState;
    } else {
      g.__gatewayWarmupState = state;
    }
    try {
      await run();
    } finally {
      if (saved === undefined) {
        delete g.__gatewayWarmupState;
      } else {
        g.__gatewayWarmupState = saved;
      }
    }
  }

  async function lifetimeWrittenOnSigterm(): Promise<Record<string, unknown> | undefined> {
    let lifetime: Record<string, unknown> | undefined;
    await withIsolatedSignals(async ({ captureSignal }) => {
      const { exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      expect(writeCleanShutdownSentinelSync).toHaveBeenCalledTimes(1);
      expect(writeCleanShutdownSentinelSync.mock.calls[0]?.[0]).toBe("stop:SIGTERM");
      lifetime = writeCleanShutdownSentinelSync.mock.calls[0]?.[2] as Record<string, unknown> | undefined;
    });
    return lifetime;
  }

  it("records what the lifetime looked like in the clean-shutdown sentinel on SIGTERM (#64)", async () => {
    // A Kubernetes liveness kill is a SIGTERM like any other stop; these fields
    // are what let the next boot tell it from a deploy.
    vi.clearAllMocks();
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.96.0.1");
    // The lifetime of this gateway start, not of the process (an in-process
    // restart begins a new one).
    currentLifetimeMs.mockReturnValueOnce(182_000.4);
    const readyAtMs = Date.now() - 60_000;
    recentEventLoopBlocks.mockImplementationOnce((nowMs) => {
      const now = nowMs ?? Date.now();
      return [
        // Began before readiness: the liveness probe had not started.
        { endedAtMs: readyAtMs + 5_000, lagMs: 12_000 },
        // After readiness, but too short to fail a 10 s probe.
        { endedAtMs: now - 40_000, lagMs: 3_000 },
        // Reads 9.85 s, which the monitor can report for a block just past 10 s.
        { endedAtMs: now - 25_000, lagMs: 9_850 },
        { endedAtMs: now - 4_000, lagMs: 13_950 },
      ];
    });
    openLateBootStepNames.mockReturnValueOnce(["workspace-watch:initial-scan"]);
    try {
      await withWarmupState({ status: "ready", finishedAt: new Date(readyAtMs).toISOString() }, async () => {
        const lifetime = await lifetimeWrittenOnSigterm();

        expect(lifetime).toMatchObject({
          uptimeMs: 182_000,
          kubernetes: true,
          readinessPublished: true,
          worstRecentBlockMs: 13_950,
          worstRecentBlockAgoMs: 4_000,
          longBlocksAfterReadyMs: [9_850, 13_950],
          openLateSteps: ["workspace-watch:initial-scan"],
        });
        expect(lifetime?.readyForMs).toBeGreaterThanOrEqual(60_000);
        expect(lifetime?.readyForMs).toBeLessThan(120_000);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("records no long block after readiness, and no pod, for a stop off Kubernetes before readiness (#64)", async () => {
    vi.clearAllMocks();
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
    recentEventLoopBlocks.mockImplementationOnce((nowMs) => [
      { endedAtMs: (nowMs ?? Date.now()) - 2_000, lagMs: 13_000 },
    ]);
    try {
      await withWarmupState({ status: "starting" }, async () => {
        const lifetime = await lifetimeWrittenOnSigterm();

        expect(lifetime).toMatchObject({
          kubernetes: false,
          readinessPublished: false,
          readyForMs: null,
          worstRecentBlockMs: 13_000,
          longBlocksAfterReadyMs: [],
        });
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still writes the sentinel and stops when the lifetime cannot be read", async () => {
    vi.clearAllMocks();
    recentEventLoopBlocks.mockImplementationOnce(() => {
      throw new Error("monitor state unreadable");
    });

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      expect(writeCleanShutdownSentinelSync).toHaveBeenCalledWith("stop:SIGTERM", undefined, undefined);
    });
  });

  it("tells in-flight work the gateway is stopping instead of holding the close open (#509)", async () => {
    vi.clearAllMocks();
    getActiveEmbeddedRunCount.mockReturnValue(1);
    // The bounded wait lapses with the turn still running: it is ended.
    waitForActiveEmbeddedRuns.mockResolvedValueOnce({ drained: false });

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      // Without these, an in-flight turn keeps running, httpServer.close()
      // waits on its request, and the force-exit timer kills the process ~25s
      // later -- the caller learns nothing and the stop is never clean.
      expect(markGatewayDraining).toHaveBeenCalledTimes(1);
      expect(waitForActiveEmbeddedRuns).toHaveBeenCalledWith(15_000);
      expect(abortEmbeddedPiRun).toHaveBeenCalledWith(undefined, { mode: "all" });
    });
  });

  it("lets a turn in flight finish inside the bounded wait before a stop ends it", async () => {
    // Operator ruling 2026-09-11: a stop waits a bounded time first; a turn
    // that finishes inside it is never aborted.
    vi.clearAllMocks();
    getActiveEmbeddedRunCount.mockReturnValueOnce(1);
    waitForActiveEmbeddedRuns.mockResolvedValueOnce({ drained: true });

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      expect(waitForActiveEmbeddedRuns).toHaveBeenCalledWith(15_000);
      expect(abortEmbeddedPiRun).not.toHaveBeenCalled();
    });
  });

  it("does not abort embedded runs on a stop with nothing in flight", async () => {
    vi.clearAllMocks();
    getActiveEmbeddedRunCount.mockReturnValue(0);

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { exited } = await createSignaledLoopHarness();
      const sigterm = captureSignal("SIGTERM");

      sigterm();

      await expect(exited).resolves.toBe(0);
      expect(markGatewayDraining).toHaveBeenCalledTimes(1);
      expect(abortEmbeddedPiRun).not.toHaveBeenCalled();
    });
  });

  it("restarts after SIGUSR1 even when drain times out, and resets lanes for the new iteration", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      getActiveTaskCount.mockReturnValueOnce(2).mockReturnValueOnce(0);
      getActiveEmbeddedRunCount.mockReturnValueOnce(1).mockReturnValueOnce(0);
      waitForActiveTasks.mockResolvedValueOnce({ drained: false });
      waitForActiveEmbeddedRuns.mockResolvedValueOnce({ drained: true });

      type StartServer = () => Promise<{
        close: (opts: { reason: string; restartExpectedMs: number | null }) => Promise<void>;
      }>;

      const closeFirst = vi.fn(async () => {});
      const closeSecond = vi.fn(async () => {});
      const closeThird = vi.fn(async () => {});
      const { runtime, exited } = createRuntimeWithExitSignal();

      const start = vi.fn<StartServer>();
      let resolveFirst: (() => void) | null = null;
      const startedFirst = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveFirst?.();
        return { close: closeFirst };
      });

      let resolveSecond: (() => void) | null = null;
      const startedSecond = new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveSecond?.();
        return { close: closeSecond };
      });

      let resolveThird: (() => void) | null = null;
      const startedThird = new Promise<void>((resolve) => {
        resolveThird = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveThird?.();
        return { close: closeThird };
      });

      const { runGatewayLoop } = await import("./run-loop.js");
      void runGatewayLoop({
        start: start as unknown as Parameters<typeof runGatewayLoop>[0]["start"],
        runtime: runtime as unknown as Parameters<typeof runGatewayLoop>[0]["runtime"],
      });

      await startedFirst;
      const sigusr1 = captureSignal("SIGUSR1");
      const sigterm = captureSignal("SIGTERM");
      expect(start).toHaveBeenCalledTimes(1);
      await new Promise<void>((resolve) => setImmediate(resolve));

      sigusr1();

      await startedSecond;
      expect(start).toHaveBeenCalledTimes(2);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(abortEmbeddedPiRun).toHaveBeenCalledWith(undefined, { mode: "compacting" });
      expect(waitForActiveTasks).toHaveBeenCalledWith(90_000);
      expect(waitForActiveEmbeddedRuns).toHaveBeenCalledWith(90_000);
      expect(abortEmbeddedPiRun).toHaveBeenCalledWith(undefined, { mode: "all" });
      expect(markGatewayDraining).toHaveBeenCalledTimes(1);
      expect(gatewayLog.warn).toHaveBeenCalledWith(DRAIN_TIMEOUT_LOG);
      expect(closeFirst).toHaveBeenCalledWith({
        reason: "gateway restarting",
        restartExpectedMs: 1500,
      });
      expect(markGatewaySigusr1RestartHandled).toHaveBeenCalledTimes(1);
      expect(resetAllLanes).toHaveBeenCalledTimes(1);

      sigusr1();

      await startedThird;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closeSecond).toHaveBeenCalledWith({
        reason: "gateway restarting",
        restartExpectedMs: 1500,
      });
      expect(markGatewaySigusr1RestartHandled).toHaveBeenCalledTimes(2);
      expect(markGatewayDraining).toHaveBeenCalledTimes(2);
      expect(resetAllLanes).toHaveBeenCalledTimes(2);
      expect(acquireGatewayLock).toHaveBeenCalledTimes(3);

      sigterm();
      await expect(exited).resolves.toBe(0);
      expect(closeThird).toHaveBeenCalledWith({
        reason: "gateway stopping",
        restartExpectedMs: null,
      });
    });
  });

  it("replays a SIGUSR1 that lands while startup is in flight instead of re-draining a gateway that has no server (#539)", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      type StartServer = () => Promise<{
        close: (opts: { reason: string; restartExpectedMs: number | null }) => Promise<void>;
      }>;

      const closeFirst = vi.fn(async () => {});
      const closeSecond = vi.fn(async () => {});
      const closeThird = vi.fn(async () => {});
      const { runtime, exited } = createRuntimeWithExitSignal();

      const start = vi.fn<StartServer>();
      let resolveFirstStarted: (() => void) | null = null;
      const startedFirst = new Promise<void>((resolve) => {
        resolveFirstStarted = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveFirstStarted?.();
        return { close: closeFirst };
      });

      // The second start is held open so a restart signal can land mid-startup,
      // which is the window that left a tenant rejecting every task for 33
      // minutes: the iteration hook had cleared the draining flag, start() was
      // still running, and the signal re-marked the queue with no iteration left
      // to clear it.
      // Held in an object: a plain `let` assigned inside the mock closure is
      // narrowed to `null` at the outer call site by control-flow analysis.
      const secondStart: { release: (() => void) | null } = { release: null };
      let resolveSecondEntered: (() => void) | null = null;
      const secondEntered = new Promise<void>((resolve) => {
        resolveSecondEntered = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveSecondEntered?.();
        await new Promise<void>((resolve) => {
          secondStart.release = resolve;
        });
        return { close: closeSecond };
      });

      let resolveThirdStarted: (() => void) | null = null;
      const startedThird = new Promise<void>((resolve) => {
        resolveThirdStarted = resolve;
      });
      start.mockImplementationOnce(async () => {
        resolveThirdStarted?.();
        return { close: closeThird };
      });

      const { runGatewayLoop } = await import("./run-loop.js");
      void runGatewayLoop({
        start: start as unknown as Parameters<typeof runGatewayLoop>[0]["start"],
        runtime: runtime as unknown as Parameters<typeof runGatewayLoop>[0]["runtime"],
      });

      await startedFirst;
      const sigusr1 = captureSignal("SIGUSR1");
      const sigterm = captureSignal("SIGTERM");
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Restart #1: drains, closes the first server, enters the (held) second start.
      sigusr1();
      await secondEntered;
      expect(markGatewayDraining).toHaveBeenCalledTimes(1);
      expect(resetAllLanes).toHaveBeenCalledTimes(1);
      expect(closeFirst).toHaveBeenCalledTimes(1);

      // Restart #2 lands while start() is still in flight.
      sigusr1();
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Not acted on yet: no drain re-marked against a runtime that has no server.
      expect(markGatewayDraining).toHaveBeenCalledTimes(1);
      expect(closeSecond).not.toHaveBeenCalled();
      expect(gatewayLog.info).toHaveBeenCalledWith(
        "received SIGUSR1 during startup; restarting once startup completes",
      );

      // Startup completes: the queued restart runs against the server that just
      // came up, so the draining flag is set and cleared by a real iteration.
      secondStart.release?.();
      await startedThird;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closeSecond).toHaveBeenCalledWith({
        reason: "gateway restarting",
        restartExpectedMs: 1500,
      });
      expect(markGatewayDraining).toHaveBeenCalledTimes(2);
      expect(resetAllLanes).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(3);

      sigterm();
      await expect(exited).resolves.toBe(0);
      expect(closeThird).toHaveBeenCalledWith({
        reason: "gateway stopping",
        restartExpectedMs: null,
      });
    });
  });

  it("routes external SIGUSR1 through the restart scheduler before draining", async () => {
    vi.clearAllMocks();
    consumeGatewaySigusr1RestartAuthorization.mockReturnValueOnce(false);
    isGatewaySigusr1RestartExternallyAllowed.mockReturnValueOnce(true);

    await withIsolatedSignals(async ({ captureSignal }) => {
      const { close, start } = await createSignaledLoopHarness();
      const sigusr1 = captureSignal("SIGUSR1");

      sigusr1();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(scheduleGatewaySigusr1Restart).toHaveBeenCalledWith({
        delayMs: 0,
        reason: "SIGUSR1",
      });
      expect(close).not.toHaveBeenCalled();
      expect(start).toHaveBeenCalledTimes(1);
      expect(markGatewaySigusr1RestartHandled).not.toHaveBeenCalled();
    });
  });

  it("releases the lock before exiting on spawned restart", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      const lockRelease = vi.fn(async () => {});
      acquireGatewayLock.mockResolvedValueOnce({
        release: lockRelease,
      });

      // Override process-respawn to return "spawned" mode
      restartGatewayProcessWithFreshPid.mockReturnValueOnce({
        mode: "spawned",
        pid: 9999,
      });

      const exitCallOrder: string[] = [];
      const { runtime, exited } = await createSignaledLoopHarness(exitCallOrder);
      const sigusr1 = captureSignal("SIGUSR1");
      lockRelease.mockImplementation(async () => {
        exitCallOrder.push("lockRelease");
      });

      sigusr1();

      await exited;
      expect(lockRelease).toHaveBeenCalled();
      expect(runtime.exit).toHaveBeenCalledWith(0);
      expect(exitCallOrder).toEqual(["lockRelease", "exit"]);
    });
  });

  it("forwards lockPort to initial and restart lock acquisitions", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      const closeFirst = vi.fn(async () => {});
      const closeSecond = vi.fn(async () => {});
      const closeThird = vi.fn(async () => {});
      const { runtime, exited } = createRuntimeWithExitSignal();

      const start = vi
        .fn()
        .mockResolvedValueOnce({ close: closeFirst })
        .mockResolvedValueOnce({ close: closeSecond })
        .mockResolvedValueOnce({ close: closeThird });
      const { runGatewayLoop } = await import("./run-loop.js");
      void runGatewayLoop({
        start: start as unknown as Parameters<typeof runGatewayLoop>[0]["start"],
        runtime: runtime as unknown as Parameters<typeof runGatewayLoop>[0]["runtime"],
        lockPort: 18789,
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const sigusr1 = captureSignal("SIGUSR1");
      const sigterm = captureSignal("SIGTERM");

      sigusr1();
      await new Promise<void>((resolve) => setImmediate(resolve));
      sigusr1();

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(acquireGatewayLock).toHaveBeenNthCalledWith(1, { port: 18789 });
      expect(acquireGatewayLock).toHaveBeenNthCalledWith(2, { port: 18789 });
      expect(acquireGatewayLock).toHaveBeenNthCalledWith(3, { port: 18789 });

      sigterm();
      await expect(exited).resolves.toBe(0);
    });
  });

  it("exits when lock reacquire fails during in-process restart fallback", async () => {
    vi.clearAllMocks();

    await withIsolatedSignals(async ({ captureSignal }) => {
      const lockRelease = vi.fn(async () => {});
      acquireGatewayLock
        .mockResolvedValueOnce({
          release: lockRelease,
        })
        .mockRejectedValueOnce(new Error("lock timeout"));

      restartGatewayProcessWithFreshPid.mockReturnValueOnce({
        mode: "disabled",
      });

      const { start, exited } = await createSignaledLoopHarness();
      const sigusr1 = captureSignal("SIGUSR1");
      sigusr1();

      await expect(exited).resolves.toBe(1);
      expect(acquireGatewayLock).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(1);
      expect(gatewayLog.error).toHaveBeenCalledWith(
        expect.stringContaining("failed to reacquire gateway lock for in-process restart"),
      );
    });
  });

  // #393/#394/#416 crash-only policy: any startup failure that escapes a
  // non-first start means the boot could not produce a working runtime. Under
  // a supervisor the loop terminates for a clean relaunch; anywhere else the
  // stay-alive policy holds.
  async function runRestartIntoStartupFailure(captureSignal: (s: "SIGUSR1") => () => void, startupError: Error) {
    const closeFirst = vi.fn(async () => {});
    const { runtime, exited } = createRuntimeWithExitSignal();

    let resolveFirst: (() => void) | null = null;
    const startedFirst = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const start = vi
      .fn()
      .mockImplementationOnce(async () => {
        resolveFirst?.();
        return { close: closeFirst };
      })
      .mockImplementationOnce(async () => {
        throw startupError;
      });

    const { runGatewayLoop } = await import("./run-loop.js");
    void runGatewayLoop({
      start: start as unknown as Parameters<typeof runGatewayLoop>[0]["start"],
      runtime: runtime as unknown as Parameters<typeof runGatewayLoop>[0]["runtime"],
    });
    await startedFirst;
    await new Promise<void>((resolve) => setImmediate(resolve));

    const sigusr1 = captureSignal("SIGUSR1");
    sigusr1();
    return { runtime, exited, start };
  }

  it("terminates a supervised process when a restart dies on the bound port", async () => {
    vi.clearAllMocks();
    process.env.PLAYER_ONE_SUPERVISED = "1";
    try {
      await withIsolatedSignals(async ({ captureSignal }) => {
        const { GatewayLockError } = await import("../../infra/gateway-lock.js");
        const { exited, start } = await runRestartIntoStartupFailure(
          captureSignal,
          new GatewayLockError("another gateway instance is already listening on ws://0.0.0.0:18789"),
        );

        await expect(exited).resolves.toBe(1);
        expect(start).toHaveBeenCalledTimes(2);
        expect(gatewayLog.error).toHaveBeenCalledWith(
          expect.stringContaining("Terminating so the supervisor relaunches a clean process"),
        );
      });
    } finally {
      delete process.env.PLAYER_ONE_SUPERVISED;
    }
  });

  it("terminates a supervised process on any other severe startup failure", async () => {
    vi.clearAllMocks();
    process.env.PLAYER_ONE_SUPERVISED = "1";
    try {
      await withIsolatedSignals(async ({ captureSignal }) => {
        const { exited } = await runRestartIntoStartupFailure(
          captureSignal,
          new Error("runtime state creation failed"),
        );

        await expect(exited).resolves.toBe(1);
        expect(gatewayLog.error).toHaveBeenCalledWith(
          expect.stringContaining("SEVERE: gateway startup failed during in-process restart"),
        );
      });
    } finally {
      delete process.env.PLAYER_ONE_SUPERVISED;
    }
  });

  it("stays alive on the same failure without a supervisor", async () => {
    vi.clearAllMocks();
    delete process.env.PLAYER_ONE_SUPERVISED;
    const kubernetesHost = process.env.KUBERNETES_SERVICE_HOST;
    delete process.env.KUBERNETES_SERVICE_HOST;
    try {
      await withIsolatedSignals(async ({ captureSignal }) => {
        const { runtime, start } = await runRestartIntoStartupFailure(
          captureSignal,
          new Error("runtime state creation failed"),
        );

        await vi.waitFor(() => {
          expect(gatewayLog.error).toHaveBeenCalledWith(expect.stringContaining("Process will stay alive"));
        });
        expect(start).toHaveBeenCalledTimes(2);
        expect(runtime.exit).not.toHaveBeenCalled();
      });
    } finally {
      if (kubernetesHost !== undefined) {
        process.env.KUBERNETES_SERVICE_HOST = kubernetesHost;
      }
    }
  });
});

describe("gateway discover routing helpers", () => {
  it("prefers resolved service host over TXT hints", () => {
    const beacon: GatewayBonjourBeacon = {
      instanceName: "Test",
      host: "10.0.0.2",
      port: 18789,
      lanHost: "evil.example.com",
      tailnetDns: "evil.example.com",
    };
    expect(pickBeaconHost(beacon)).toBe("10.0.0.2");
  });

  it("prefers resolved service port over TXT gatewayPort", () => {
    const beacon: GatewayBonjourBeacon = {
      instanceName: "Test",
      host: "10.0.0.2",
      port: 18789,
      gatewayPort: 12345,
    };
    expect(pickGatewayPort(beacon)).toBe(18789);
  });

  it("fails closed when resolve data is missing", () => {
    const beacon: GatewayBonjourBeacon = {
      instanceName: "Test",
      lanHost: "test-host.local",
      gatewayPort: 18789,
    };
    expect(pickBeaconHost(beacon)).toBeNull();
    expect(pickGatewayPort(beacon)).toBeNull();
  });
});

describe("isSupervisedGatewayEnvironment", () => {
  async function subject() {
    const { isSupervisedGatewayEnvironment } = await import("./run-loop.js");
    return isSupervisedGatewayEnvironment;
  }

  it("detects Kubernetes via its injected service host", async () => {
    const isSupervised = await subject();
    expect(isSupervised({ KUBERNETES_SERVICE_HOST: "10.0.0.1" })).toBe(true);
  });

  it("detects the tenant wrapper's explicit declaration", async () => {
    const isSupervised = await subject();
    expect(isSupervised({ PLAYER_ONE_SUPERVISED: "1" })).toBe(true);
  });

  it("treats everything else as unsupervised (macOS/dev stay-alive policy)", async () => {
    const isSupervised = await subject();
    expect(isSupervised({})).toBe(false);
    expect(isSupervised({ PLAYER_ONE_SUPERVISED: "0" })).toBe(false);
  });
});

describe("hosted-app shutdown ordering around drain", () => {
  it("keeps hosted apps alive while a live streaming turn drains on SIGTERM and tears them down in close after drain", async () => {
    vi.clearAllMocks();
    const events: string[] = [];
    let finishStreamingTurn!: () => void;
    getActiveEmbeddedRunCount.mockReturnValueOnce(1).mockReturnValue(0);
    waitForActiveEmbeddedRuns.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          events.push("drain-start");
          finishStreamingTurn = () => {
            events.push("streaming-turn-finished");
            resolve({ drained: true });
          };
        }),
    );

    const { registerHostAppsShutdownHandlers, resetHostAppsGatewayShuttingDownForTests } =
      await import("../../agents/tools/host-app/shutdown-state.js");
    resetHostAppsGatewayShuttingDownForTests();
    const stopAll = vi.fn(async () => {
      events.push("host-apps-stop");
    });
    const signalAllSync = vi.fn(() => {
      events.push("host-apps-signal-sync");
    });
    registerHostAppsShutdownHandlers({ stopAll, signalAllSync });

    try {
      await withIsolatedSignals(async ({ captureSignal }) => {
        const close = vi.fn(async () => {
          events.push("server-close");
          await stopAll();
        });
        const { start, started } = createSignaledStart(close);
        const { runtime, exited } = createRuntimeWithExitSignal();
        await runLoopWithStart({ start, runtime });
        await waitForStart(started);

        const sigterm = captureSignal("SIGTERM");
        sigterm();

        await vi.waitFor(() => {
          expect(events).toContain("drain-start");
        });
        // While the streaming turn is still draining, hosted apps must NOT be stopped yet.
        expect(stopAll).not.toHaveBeenCalled();
        expect(signalAllSync).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();

        finishStreamingTurn();
        await expect(exited).resolves.toBe(0);
        expect(events).toEqual(["drain-start", "streaming-turn-finished", "server-close", "host-apps-stop"]);
      });
    } finally {
      resetHostAppsGatewayShuttingDownForTests();
    }
  });

  it("stops hosted apps after drain on full-process SIGUSR1 respawn, but leaves them running on in-process SIGUSR1", async () => {
    vi.clearAllMocks();
    const { registerHostAppsShutdownHandlers, resetHostAppsGatewayShuttingDownForTests } =
      await import("../../agents/tools/host-app/shutdown-state.js");
    resetHostAppsGatewayShuttingDownForTests();
    const stopAll = vi.fn(async () => {});
    const signalAllSync = vi.fn();
    registerHostAppsShutdownHandlers({ stopAll, signalAllSync });

    try {
      // 1. Full-process supervised SIGUSR1 restart stops hosted apps after server.close().
      restartGatewayProcessWithFreshPid.mockReturnValueOnce({ mode: "supervised" });
      await withIsolatedSignals(async ({ captureSignal }) => {
        const order: string[] = [];
        const close = vi.fn(async () => {
          order.push("close");
        });
        stopAll.mockImplementationOnce(async () => {
          order.push("host-apps-stop");
        });
        const { start, started } = createSignaledStart(close);
        const { runtime, exited } = createRuntimeWithExitSignal();
        await runLoopWithStart({ start, runtime });
        await waitForStart(started);

        captureSignal("SIGUSR1")();
        await expect(exited).resolves.toBe(0);
        expect(order).toEqual(["close", "host-apps-stop"]);
      });

      // 2. In-process SIGUSR1 restart (PLAYER_ONE_NO_RESPAWN) must NOT stop hosted apps.
      stopAll.mockClear();
      restartGatewayProcessWithFreshPid.mockReturnValueOnce({ mode: "disabled" });
      await withIsolatedSignals(async ({ captureSignal }) => {
        const close = vi.fn(async () => {});
        let secondStartedResolve!: () => void;
        const secondStarted = new Promise<void>((resolve) => {
          secondStartedResolve = resolve;
        });
        let startCount = 0;
        const start = vi.fn(async () => {
          startCount += 1;
          if (startCount === 2) {
            secondStartedResolve();
          }
          return { close };
        });
        const { runtime } = createRuntimeWithExitSignal();
        await runLoopWithStart({ start, runtime });
        await vi.waitFor(() => expect(startCount).toBe(1));
        await new Promise<void>((resolve) => setImmediate(resolve));

        captureSignal("SIGUSR1")();
        await secondStarted;
        expect(stopAll).not.toHaveBeenCalled();
      });
    } finally {
      resetHostAppsGatewayShuttingDownForTests();
    }
  });

  it("signals hosted apps synchronously before force-exit if shutdown times out", async () => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    const { registerHostAppsShutdownHandlers, resetHostAppsGatewayShuttingDownForTests } =
      await import("../../agents/tools/host-app/shutdown-state.js");
    resetHostAppsGatewayShuttingDownForTests();
    const signalAllSync = vi.fn();
    registerHostAppsShutdownHandlers({ stopAll: async () => {}, signalAllSync });

    try {
      await withIsolatedSignals(async ({ captureSignal }) => {
        const close = vi.fn(() => new Promise<void>(() => undefined));
        const { start, started } = createSignaledStart(close);
        const { runtime, exited } = createRuntimeWithExitSignal();
        await runLoopWithStart({ start, runtime });
        await started;
        await Promise.resolve();

        captureSignal("SIGTERM")();
        await vi.advanceTimersByTimeAsync(25_000);
        await expect(exited).resolves.toBe(1);
        expect(signalAllSync).toHaveBeenCalledTimes(1);
      });
    } finally {
      vi.useRealTimers();
      resetHostAppsGatewayShuttingDownForTests();
    }
  });
});
