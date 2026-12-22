import { flushModelProviderCaches } from "../../agents/model-provider-cache.js";
import {
  abortEmbeddedPiRun,
  getActiveEmbeddedRunCount,
  waitForActiveEmbeddedRuns,
} from "../../agents/pi-embedded-runner/runs.js";
import {
  markHostAppsGatewayShuttingDown,
  signalRegisteredHostAppsForGatewayShutdownSync,
  stopRegisteredHostAppsForGatewayShutdown,
} from "../../agents/tools/host-app/shutdown-state.js";
import { isKubernetesPod } from "../../dev-fake/gate.js";
import { CLOSE_CGROUP_STOP_GRACE_MS, terminateSystemdCgroupChildren } from "../../gateway/cgroup-shutdown.js";
import { describeOpenCloseStep } from "../../gateway/close-steps.js";
import type { startGatewayServer } from "../../gateway/server.js";
import { openLateBootStepNames } from "../../infra/boot-profiler.js";
import { gatewayReadySinceMs, isGatewayReadinessPublished } from "../../infra/boot-window.js";
import { recentEventLoopBlocks } from "../../infra/event-loop-monitor.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { restartGatewayProcessWithFreshPid } from "../../infra/process-respawn.js";
import {
  couldFailLivenessProbe,
  currentLifetimeMs,
  type ShutdownLifetime,
  writeCleanShutdownSentinelSync,
} from "../../infra/resource-safe-mode.js";
import {
  consumeGatewaySigusr1RestartAuthorization,
  isGatewaySigusr1RestartExternallyAllowed,
  markGatewaySigusr1RestartHandled,
  scheduleGatewaySigusr1Restart,
} from "../../infra/restart.js";
import { isSupervisedGatewayEnvironment } from "../../infra/supervisor-markers.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import {
  getActiveTaskCount,
  markGatewayDraining,
  resetAllLanes,
  waitForActiveTasks,
} from "../../process/command-queue.js";
import { createRestartIterationHook } from "../../process/restart-recovery.js";
import { resetTurnBudgetRuntime } from "../../process/turn-budget.js";
import type { RuntimeEnv } from "../../runtime.js";
import { textFromUnknown } from "../../shared/unknown-text.js";

const gatewayLog = createSubsystemLogger("gateway");

type GatewayRunSignalAction = "stop" | "restart";

// The crash-only policy for failed in-process restarts (#416) and the
// supervised-environment test it rests on live in `infra/supervisor-markers.ts`,
// beside the other supervisor facts, so the respawn decision can read it too.
export { isSupervisedGatewayEnvironment };

/**
 * What this lifetime looked like when a stop was requested, for the
 * clean-shutdown sentinel (#64). Kubernetes stops a container with SIGTERM
 * whether an operator rolled it or the liveness probe gave up on it, so a stop
 * reaching this loop is not by itself proof of a healthy exit: the next boot
 * reads these to tell a short life that ended in long blocks from a deploy.
 * Every read is a synchronous counter or flag, cheap on the signal path, and a
 * failure answers undefined: the sentinel is then written as before, and the
 * stop is never held up by its own diagnostics.
 */
export function describeLifetimeAtStop(nowMs = Date.now()): ShutdownLifetime | undefined {
  try {
    const blocks = recentEventLoopBlocks(nowMs);
    const worst = blocks.reduce<(typeof blocks)[number] | null>(
      (most, block) => (!most || block.lagMs > most.lagMs ? block : most),
      null,
    );
    const readySinceMs = gatewayReadySinceMs();
    // A block's start is its end less its lag, the latest it can have begun,
    // so a block that straddled readiness by less than one check interval
    // still counts: the doubt goes to the kill, not to the deploy.
    const longBlocksAfterReadyMs =
      readySinceMs === null
        ? []
        : blocks
            .filter((block) => block.endedAtMs - block.lagMs >= readySinceMs && couldFailLivenessProbe(block.lagMs))
            .map((block) => block.lagMs);
    return {
      uptimeMs: Math.round(currentLifetimeMs()),
      kubernetes: isKubernetesPod(),
      readinessPublished: isGatewayReadinessPublished(),
      readyForMs: readySinceMs === null ? null : Math.max(0, nowMs - readySinceMs),
      worstRecentBlockMs: worst ? worst.lagMs : null,
      worstRecentBlockAgoMs: worst ? Math.max(0, nowMs - worst.endedAtMs) : null,
      longBlocksAfterReadyMs,
      openLateSteps: openLateBootStepNames(),
    };
  } catch (err) {
    gatewayLog.warn(`stop lifetime unavailable for the clean-shutdown sentinel: ${String(err)}`);
    return undefined;
  }
}

export async function runGatewayLoop(params: {
  start: () => Promise<Awaited<ReturnType<typeof startGatewayServer>>>;
  runtime: RuntimeEnv;
  lockPort?: number;
}) {
  let lock = await acquireGatewayLock({ port: params.lockPort });
  let server: Awaited<ReturnType<typeof startGatewayServer>> | null = null;
  let shuttingDown = false;
  let restartResolver: (() => void) | null = null;
  // True while params.start() is in flight. A restart that lands in that window
  // has no server to close and no loop iteration ahead of it, so it must wait
  // for the start to finish rather than run the drain/close/restart sequence
  // against a half-started runtime (#539).
  let starting = false;
  let restartRequestedDuringStart: string | null = null;

  const cleanupSignals = () => {
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGUSR1", onSigusr1);
  };
  const exitProcess = (code: number) => {
    cleanupSignals();
    params.runtime.exit(code);
  };
  const releaseLockIfHeld = async (): Promise<boolean> => {
    if (!lock) {
      return false;
    }
    await lock.release();
    lock = null;
    return true;
  };
  const reacquireLockForInProcessRestart = async (): Promise<boolean> => {
    try {
      lock = await acquireGatewayLock({ port: params.lockPort });
      return true;
    } catch (err) {
      gatewayLog.error(`failed to reacquire gateway lock for in-process restart: ${String(err)}`);
      exitProcess(1);
      return false;
    }
  };
  const handleRestartAfterServerClose = async () => {
    const hadLock = await releaseLockIfHeld();
    // Release the lock BEFORE spawning so the child can acquire it immediately.
    const respawn = restartGatewayProcessWithFreshPid();
    if (respawn.mode === "spawned" || respawn.mode === "supervised") {
      try {
        await stopRegisteredHostAppsForGatewayShutdown();
      } catch (err) {
        gatewayLog.warn(`host apps stop before full-process restart failed: ${String(err)}`);
      }
      if (respawn.mode === "supervised") {
        try {
          await terminateSystemdCgroupChildren({ waitMs: CLOSE_CGROUP_STOP_GRACE_MS });
        } catch (err) {
          gatewayLog.warn(`cgroup children stop before supervised restart failed: ${String(err)}`);
        }
      }
      const modeLabel = respawn.mode === "spawned" ? `spawned pid ${respawn.pid ?? "unknown"}` : "supervisor restart";
      gatewayLog.info(`restart mode: full process restart (${modeLabel})`);
      exitProcess(0);
      return;
    }
    if (respawn.mode === "failed") {
      gatewayLog.warn(
        `full process restart failed (${respawn.detail ?? "unknown error"}); falling back to in-process restart`,
      );
    } else {
      gatewayLog.info(`restart mode: in-process restart (${respawn.detail ?? "PLAYER_ONE_NO_RESPAWN"})`);
    }
    if (hadLock && !(await reacquireLockForInProcessRestart())) {
      return;
    }
    clearPluginManifestRegistryCache();
    shuttingDown = false;
    restartResolver?.();
  };
  const handleStopAfterServerClose = async () => {
    await releaseLockIfHeld();
    exitProcess(0);
  };

  const DRAIN_TIMEOUT_MS = 90_000;
  const SUPERVISOR_STOP_TIMEOUT_MS = 30_000;
  const SHUTDOWN_TIMEOUT_MS = SUPERVISOR_STOP_TIMEOUT_MS - 5_000;
  // Operator ruling 2026-09-11: a stop waits a bounded time for the turns in
  // flight before ending them. Inside the force-exit budget above with ten
  // seconds left for the close; a turn that outlasts it is aborted and keeps
  // its marker, so the next boot resumes it.
  const STOP_DRAIN_MS = 15_000;

  const request = (action: GatewayRunSignalAction, signal: string) => {
    if (shuttingDown) {
      gatewayLog.info(`received ${signal} during shutdown; ignoring`);
      return;
    }
    if (action === "restart" && starting) {
      // #539: the previous restart's iteration hook has already cleared the
      // command-queue draining flag and start() is still running. Acting now
      // would re-mark the queue as draining, find no server to close, and hand
      // the restart promise a resolver the loop is no longer waiting on -- the
      // runtime then comes up listening but rejects every task until the next
      // restart. Remember the request and replay it once start() returns.
      if (restartRequestedDuringStart) {
        gatewayLog.info(`received ${signal} during startup; restart already queued`);
      } else {
        restartRequestedDuringStart = signal;
        gatewayLog.info(`received ${signal} during startup; restarting once startup completes`);
      }
      return;
    }
    shuttingDown = true;
    const isRestart = action === "restart";
    if (!isRestart) {
      markHostAppsGatewayShuttingDown();
    }
    gatewayLog.info(`received ${signal}; ${isRestart ? "restarting" : "shutting down"}`);

    // #138 Phase 4: intent-based clean-shutdown sentinel, written at request
    // time rather than close completion so the force-exit timer below (and a
    // supervisor SIGKILL of a slow stop) cannot turn a deliberate stop into a
    // false "probable OOM" on the next boot. SIGKILL/OOM never reach here.
    // The lifetime lets the next boot tell a liveness kill from a deploy (#64).
    writeCleanShutdownSentinelSync(`${action}:${signal}`, undefined, describeLifetimeAtStop());

    // Allow extra time for draining active turns on restart.
    const forceExitMs = isRestart ? DRAIN_TIMEOUT_MS + SHUTDOWN_TIMEOUT_MS : SHUTDOWN_TIMEOUT_MS;
    const forceExitTimer = setTimeout(() => {
      // Name where close was, so an overrun is not a bare "timed out": null
      // means close had already returned (or was in a step with its own bound).
      gatewayLog.error(
        `shutdown timed out in close step: ${describeOpenCloseStep() ?? "none open (past close, or in a step with its own bound)"}`,
      );
      gatewayLog.error("shutdown timed out; exiting without full cleanup");
      signalRegisteredHostAppsForGatewayShutdownSync();
      // Keep the in-process watchdog below the supervisor stop budget so this
      // path wins before launchd/systemd escalates to a hard kill. Exit
      // non-zero on any timeout so supervised installs restart cleanly.
      exitProcess(1);
    }, forceExitMs);

    void (async () => {
      try {
        // Both paths reject new enqueues immediately, so work that arrives
        // during the window gets an explicit restart error instead of being
        // silently lost. A STOP additionally ends in-flight runs rather than
        // waiting on them: a stop has a supervisor budget, httpServer.close()
        // waits for the requests those runs are serving, and the force-exit
        // timer then killed the process ~25s later -- which is why an
        // in-flight caller received nothing at all and why "shutdown timed
        // out; exiting without full cleanup" was the normal ending of any
        // stop with a turn in flight (#509). Aborting unwinds each request
        // through its own error path, where a draining runtime now reports
        // 503 rather than a silence the caller cannot tell from an answer.
        markGatewayDraining(isRestart ? "restart" : "stop");
        if (!isRestart) {
          const stoppingRuns = getActiveEmbeddedRunCount();
          if (stoppingRuns > 0) {
            gatewayLog.info(
              `waiting up to ${STOP_DRAIN_MS}ms for ${stoppingRuns} active embedded run(s) before shutdown`,
            );
            const stopDrain = await waitForActiveEmbeddedRuns(STOP_DRAIN_MS);
            if (stopDrain.drained) {
              gatewayLog.info("active embedded runs finished before shutdown");
            } else {
              gatewayLog.info(`ending ${getActiveEmbeddedRunCount()} active embedded run(s) for shutdown`);
              abortEmbeddedPiRun(undefined, { mode: "all" });
            }
          }
        }
        // On restart, wait for in-flight agent turns to finish before
        // tearing down the server so buffered messages are delivered.
        if (isRestart) {
          const activeTasks = getActiveTaskCount();
          const activeRuns = getActiveEmbeddedRunCount();

          // Best-effort abort for compacting runs so long compaction operations
          // don't hold session write locks across restart boundaries.
          if (activeRuns > 0) {
            abortEmbeddedPiRun(undefined, { mode: "compacting" });
          }

          if (activeTasks > 0 || activeRuns > 0) {
            gatewayLog.info(
              `draining ${activeTasks} active task(s) and ${activeRuns} active embedded run(s) before restart (timeout ${DRAIN_TIMEOUT_MS}ms)`,
            );
            const [tasksDrain, runsDrain] = await Promise.all([
              activeTasks > 0 ? waitForActiveTasks(DRAIN_TIMEOUT_MS) : Promise.resolve({ drained: true }),
              activeRuns > 0 ? waitForActiveEmbeddedRuns(DRAIN_TIMEOUT_MS) : Promise.resolve({ drained: true }),
            ]);
            if (tasksDrain.drained && runsDrain.drained) {
              gatewayLog.info("all active work drained");
            } else {
              gatewayLog.warn("drain timeout reached; proceeding with restart");
              // Final best-effort abort to avoid carrying active runs into the
              // next lifecycle when drain time budget is exhausted.
              abortEmbeddedPiRun(undefined, { mode: "all" });
            }
          }
        }

        await server?.close({
          reason: isRestart ? "gateway restarting" : "gateway stopping",
          restartExpectedMs: isRestart ? 1500 : null,
        });
      } catch (err) {
        gatewayLog.error(`shutdown error: ${String(err)}`);
      } finally {
        clearTimeout(forceExitTimer);
        server = null;
        if (isRestart) {
          await handleRestartAfterServerClose();
        } else {
          await handleStopAfterServerClose();
        }
      }
    })();
  };

  const onSigterm = () => {
    gatewayLog.info("signal SIGTERM received");
    request("stop", "SIGTERM");
  };
  const onSigint = () => {
    gatewayLog.info("signal SIGINT received");
    request("stop", "SIGINT");
  };
  const onSigusr1 = () => {
    gatewayLog.info("signal SIGUSR1 received");
    const authorized = consumeGatewaySigusr1RestartAuthorization();
    if (!authorized) {
      if (!isGatewaySigusr1RestartExternallyAllowed()) {
        gatewayLog.warn("SIGUSR1 restart ignored (not authorized; commands.restart=false or use gateway tool).");
        return;
      }
      if (shuttingDown) {
        gatewayLog.info("received SIGUSR1 during shutdown; ignoring");
        return;
      }
      // External SIGUSR1 requests should still reuse the in-process restart
      // scheduler so idle drain and restart coalescing stay consistent.
      scheduleGatewaySigusr1Restart({ delayMs: 0, reason: "SIGUSR1" });
      return;
    }
    markGatewaySigusr1RestartHandled();
    request("restart", "SIGUSR1");
  };

  // SIGUSR2: lightweight model/provider cache flush. Unlike SIGUSR1 this does
  // NOT re-exec the process — it drops the in-memory caches that would
  // otherwise serve a stale view after a token refresh, catalogue edit, or
  // provider change. The plugin sends this instead of SIGUSR1 for those cases
  // (and exposes it as the models.flushCaches RPC + agent tool).
  const onSigusr2 = () => {
    gatewayLog.info("signal SIGUSR2 received; flushing model/provider caches");
    const result = flushModelProviderCaches();
    gatewayLog.info(
      `model/provider caches flushed (cleared: ${result.cleared.join(", ") || "none"}` +
        (result.failed.length ? `; failed: ${result.failed.map((f) => f.cache).join(", ")}` : "") +
        ")",
    );
  };

  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  process.on("SIGUSR1", onSigusr1);
  process.on("SIGUSR2", onSigusr2);

  try {
    const onIteration = createRestartIterationHook(() => {
      // After an in-process restart (SIGUSR1), reset command-queue lane state.
      // Interrupted tasks from the previous lifecycle may have left `active`
      // counts elevated (their finally blocks never ran), permanently blocking
      // new work from draining. This must happen here — at the restart
      // coordinator level — rather than inside individual subsystem init
      // functions, to avoid surprising cross-cutting side effects.
      resetAllLanes();
      // The turn budget (#223) has the same failure mode for the same reason:
      // an interrupted turn never ran the finally that releases its slot, and
      // phantom slots throttle the budget for the life of the process.
      resetTurnBudgetRuntime();
    });

    // Keep process alive; SIGUSR1 triggers an in-process restart (no supervisor required).
    // SIGTERM/SIGINT still exit after a graceful shutdown.
    let isFirstStart = true;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      onIteration();
      try {
        starting = true;
        server = await params.start();
        isFirstStart = false;
      } catch (err) {
        starting = false;
        // On initial startup, let the error propagate so the outer handler
        // can report "Runtime failed to start" and exit non-zero. Only
        // swallow errors on subsequent in-process restarts to keep the
        // process alive (a crash would lose macOS TCC permissions). (#35862)
        if (isFirstStart) {
          throw err;
        }
        server = null;
        const errMsg = err instanceof Error ? err.message : String(err);
        const errStack = err instanceof Error && err.stack ? `\n${err.stack}` : "";
        if (isSupervisedGatewayEnvironment()) {
          gatewayLog.error(
            `SEVERE: gateway startup failed during in-process restart: ${errMsg}. Terminating so the supervisor relaunches a clean process.${errStack}`,
          );
          await releaseLockIfHeld();
          exitProcess(1);
          return;
        }
        // Release the runtime lock so that `daemon restart/stop` (which
        // discovers PIDs via the runtime port) can still manage the process.
        // Without this, the process holds the lock but is not listening,
        // forcing manual cleanup. (#35862)
        await releaseLockIfHeld();
        gatewayLog.error(
          `gateway startup failed: ${errMsg}. Process will stay alive; fix the issue and restart.${errStack}`,
        );
      }
      starting = false;
      if (restartRequestedDuringStart) {
        const queuedSignal = restartRequestedDuringStart;
        restartRequestedDuringStart = null;
        if (server) {
          gatewayLog.info(
            `startup complete; applying restart requested during startup (${textFromUnknown(queuedSignal)})`,
          );
          // Runs the normal drain -> close -> iteration-hook sequence against the
          // server that just came up, so the draining flag is cleared again by
          // the next iteration like any other restart.
          request("restart", queuedSignal);
        } else {
          gatewayLog.warn(
            `startup failed; dropping restart requested during startup (${textFromUnknown(queuedSignal)})`,
          );
        }
      }
      await new Promise<void>((resolve) => {
        restartResolver = resolve;
      });
    }
  } finally {
    await releaseLockIfHeld();
    cleanupSignals();
  }
}
