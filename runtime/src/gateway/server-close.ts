import type { Server as HttpServer } from "node:http";
import type { WebSocketServer } from "ws";
import { getBrowserControlState, stopBrowserControlService } from "../browser/control-service.js";
import { stopAllBrowserLoginSessions } from "../browser/human-login.js";
import type { CanvasHostHandler, CanvasHostServer } from "../canvas-host/server.js";
import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import { stopGmailWatcher } from "../hooks/gmail-watcher.js";
import { endAllNodeProcessStreams } from "../infra/node-process-streams.js";
import type { ResourceGovernor } from "../infra/resource-governor.js";
import type { ResourceMonitor } from "../infra/resource-monitor.js";
import type { SentryRunner } from "../infra/sentry-runner.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import type { BootJobs } from "./boot-jobs.js";
import { CLOSE_CGROUP_STOP_GRACE_MS, terminateSystemdCgroupChildren } from "./cgroup-shutdown.js";
import {
  boundedCloseStep,
  CLOSE_BROWSER_STEP_BUDGET_MS,
  CLOSE_HARNESS_SESSION_CLOSE_WAIT_MS,
  CLOSE_HTTP_GRACE_MS,
  CLOSE_PROCESS_STREAM_STOP_BUDGET_MS,
  CLOSE_PROCESS_STREAMS_STEP_BUDGET_MS,
  CLOSE_STEP_BUDGET_MS,
  CLOSE_WS_GRACE_MS,
  type CloseTiming,
} from "./close-steps.js";
import type { DiskSafeguardCoordinator } from "./disk-safeguard.js";
import type { MaintenanceScheduler } from "./maintenance-scheduler.js";

const logClose = createSubsystemLogger("gateway");

const DEFAULT_CLOSE_TIMING: CloseTiming = {
  stepBudgetMs: CLOSE_STEP_BUDGET_MS,
  processStreamsStepBudgetMs: CLOSE_PROCESS_STREAMS_STEP_BUDGET_MS,
  harnessSessionCloseWaitMs: CLOSE_HARNESS_SESSION_CLOSE_WAIT_MS,
  processStreamStopBudgetMs: CLOSE_PROCESS_STREAM_STOP_BUDGET_MS,
  browserStepBudgetMs: CLOSE_BROWSER_STEP_BUDGET_MS,
  wsGraceMs: CLOSE_WS_GRACE_MS,
  httpGraceMs: CLOSE_HTTP_GRACE_MS,
};

export function createGatewayCloseHandler(params: {
  /** The background jobs this boot started and did not await (`gateway/boot-jobs.ts`). */
  bootJobs: Pick<BootJobs, "stop">;
  bonjourStop: (() => Promise<void>) | null;
  tailscaleCleanup: (() => Promise<void>) | null;
  canvasHost: CanvasHostHandler | null;
  canvasHostServer: CanvasHostServer | null;
  releasePluginRouteRegistry?: (() => void) | null;
  stopChannel: (name: ChannelId, accountId?: string) => Promise<void>;
  pluginServices: PluginServicesHandle | null;
  cron: { stop: () => void };
  sentryRunner: SentryRunner;
  resourceMonitor: ResourceMonitor;
  diskSafeguardCoordinator?: DiskSafeguardCoordinator;
  resourceGovernor: ResourceGovernor;
  engramCoordinatorStop?: () => Promise<void>;
  /** #138 Phase 4: records that this exit is deliberate (clean-shutdown
   *  sentinel). Belt-and-braces with the run-loop's intent write — this leg
   *  covers embedders that bypass the run loop. */
  noteCleanShutdown: () => void;
  updateCheckStop?: (() => void) | null;
  foldUnindexedSweepStop?: (() => void) | null;
  /**
   * Stops session input and the harness backend; answers the harness backend's stop when it has one, which close
   * waits for (bounded) before it kills the paired computers' streams, so a harness's own `session/close` gets its grace.
   */
  sessionInputStop?: (() => void | Promise<unknown>) | null;
  nodePresenceTimers: Map<string, ReturnType<typeof setInterval>>;
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
  tickInterval: ReturnType<typeof setInterval>;
  /** The maintenance jobs' one scheduler (#13); null when maintenance never started. */
  maintenanceScheduler: Pick<MaintenanceScheduler, "stop"> | null;
  agentUnsub: (() => void) | null;
  heartbeatUnsub: (() => void) | null;
  resourcePressureUnsub: (() => void) | null;
  resourceDiskUnsub: (() => void) | null;
  diskHoldNoticesUnsub?: (() => void) | null;
  credentialDegradationUnsub?: (() => void) | null;
  providerTerminalUnsub?: (() => void) | null;
  providerDiscoveryUnsub?: (() => void) | null;
  storeFailureUnsub?: (() => void) | null;
  governorNoticesUnsub: (() => void) | null;
  governorPostureUnsub: (() => void) | null;
  transcriptUnsub: (() => void) | null;
  usageTurnsUnsub?: (() => void) | null;
  lifecycleUnsub: (() => void) | null;
  chatRunState: { clear: () => void };
  clients: Set<{ socket: { close: (code: number, reason: string) => void } }>;
  configReloader: { stop: () => Promise<void> };
  browserControl: { stop: () => Promise<void> } | null;
  /** Stop supervised permanent host apps on full gateway shutdown (never on in-process restart). */
  hostAppsStop?: (() => Promise<void>) | null;
  /**
   * Stop active exec runs isolated in `player-one-exec-*.scope` units on full
   * gateway shutdown (never on in-process SIGUSR1 reload). Stops strictly by
   * unit name so nested `ops-*.scope` jobs survive. Defaults to
   * `getProcessSupervisor().stopScopedRuns`; pass `null` to skip in tests.
   */
  execScopedRunsStop?: (() => Promise<void>) | null;
  /**
   * Under systemd KillMode=mixed, SIGTERM any remaining processes in our own
   * `.service` cgroup after host apps stop so children the gateway does not
   * signal directly (e.g. non-isolated ACP adapters, Sidekick bridges, or exec
   * children like git) still get SIGTERM before systemd's SIGKILL backstop.
   * Defaults to `terminateSystemdCgroupChildren`; pass `null` to skip in tests.
   */
  cgroupChildrenStop?: (() => Promise<void>) | null;
  /**
   * Ends the paired computers' process streams while their nodes are still connected; defaults to
   * `endAllNodeProcessStreams`. Tests pass their own.
   */
  processStreamsStop?: (budgetMs: number) => Promise<unknown>;
  wss: WebSocketServer;
  httpServer: HttpServer;
  httpServers?: HttpServer[];
  /** The waits above; tests shorten them. */
  timing?: Partial<CloseTiming>;
}) {
  const timing: CloseTiming = { ...DEFAULT_CLOSE_TIMING, ...params.timing };
  // Every step is individually guarded and the listener teardown lives in the
  // finally: one throwing subsystem stop must never abort the rest of close.
  // An aborted close that leaves the socket bound wedges every later
  // in-process restart behind EADDRINUSE while the old handlers keep serving,
  // with the session-input and engram runtimes already stopped (#393/#394).
  const warnStep = (step: string, err: unknown) => {
    logClose.warn(`close: ${step} failed; continuing teardown: ${String(err)}`);
  };
  return async (opts?: { reason?: string; restartExpectedMs?: number | null }) => {
    const reasonRaw = typeof opts?.reason === "string" ? opts.reason.trim() : "";
    const reason = reasonRaw || "gateway stopping";
    // First thing, before any await can hang: this exit is deliberate.
    try {
      params.noteCleanShutdown();
    } catch {
      /* fail open — worst case is one false-positive safe-mode boot */
    }
    // Stop callback production before its session-input consumer. Do this
    // before the first await so no due timer can race with shutdown work.
    try {
      params.cron.stop();
    } catch (err) {
      warnStep("cron stop", err);
    }
    // The maintenance scheduler (#13) stops here too, before the first await, so
    // no job starts once shutdown has begun (a health probe against channels that
    // are being stopped, say). Its wait for a run in flight then overlaps the
    // teardown below rather than adding to it; the promise is awaited further
    // down, before the sockets close. It never rejects: a failure is a warning.
    let maintenanceStopped: Promise<void> = Promise.resolve();
    if (params.maintenanceScheduler) {
      try {
        maintenanceStopped = params.maintenanceScheduler.stop().then(
          () => undefined,
          (err: unknown) => warnStep("maintenance scheduler stop", err),
        );
      } catch (err) {
        warnStep("maintenance scheduler stop", err);
      }
    }
    // The boot's background jobs, also before the first await: from here none
    // starts and the running ones are signalled. Close waits for them below,
    // before it stops what they write and deliver through, up to the owner's
    // deadline, after which it names any still running and carries on. One
    // from a test's boot once outlived its close and wrote the next test's
    // config (v4.0.9 battery).
    let bootJobsStopped: Promise<unknown> = Promise.resolve();
    try {
      bootJobsStopped = params.bootJobs.stop().catch((err: unknown) => warnStep("boot jobs stop", err));
    } catch (err) {
      warnStep("boot jobs stop", err);
    }
    try {
      const restartExpectedMs =
        typeof opts?.restartExpectedMs === "number" && Number.isFinite(opts.restartExpectedMs)
          ? Math.max(0, Math.floor(opts.restartExpectedMs))
          : null;
      try {
        await params.engramCoordinatorStop?.();
      } catch {
        /* ignore */
      }
      await bootJobsStopped;
      let harnessBackendStopped: Promise<unknown> | undefined;
      try {
        const stopped = params.sessionInputStop?.();
        // Never rejects: a failure there is not this close's to report.
        harnessBackendStopped = stopped ? Promise.resolve(stopped).catch(() => undefined) : undefined;
      } catch {
        /* ignore */
      }
      if (params.bonjourStop) {
        try {
          await params.bonjourStop();
        } catch {
          /* ignore */
        }
      }
      if (params.tailscaleCleanup) {
        try {
          await params.tailscaleCleanup();
        } catch (err) {
          warnStep("tailscale cleanup", err);
        }
      }
      if (params.canvasHost) {
        try {
          await params.canvasHost.close();
        } catch {
          /* ignore */
        }
      }
      if (params.canvasHostServer) {
        try {
          await params.canvasHostServer.close();
        } catch {
          /* ignore */
        }
      }
      // Guard each channel separately: one channel whose stored config no
      // longer parses (the #393/#394 tenant's channels.email) must not skip
      // stopping the channels after it.
      for (const plugin of listChannelPlugins()) {
        try {
          await params.stopChannel(plugin.id);
        } catch (err) {
          warnStep(`channel ${plugin.id} stop`, err);
        }
      }
      if (params.pluginServices) {
        await params.pluginServices.stop().catch(() => {});
      }
      try {
        await stopGmailWatcher();
      } catch (err) {
        warnStep("gmail watcher stop", err);
      }
      try {
        params.sentryRunner.stop();
      } catch (err) {
        warnStep("sentry stop", err);
      }
      // Governor before monitor: releasing narrowed lanes must happen while
      // the pressure signal source is still alive.
      try {
        params.resourceGovernor.stop();
      } catch (err) {
        warnStep("resource governor stop", err);
      }
      try {
        params.diskSafeguardCoordinator?.stop();
      } catch (err) {
        warnStep("disk safeguard stop", err);
      }
      try {
        params.resourceMonitor.stop();
      } catch (err) {
        warnStep("resource monitor stop", err);
      }
      try {
        params.updateCheckStop?.();
      } catch {
        /* ignore */
      }
      try {
        params.foldUnindexedSweepStop?.();
      } catch {
        /* ignore */
      }
      for (const timer of params.nodePresenceTimers.values()) {
        clearInterval(timer);
      }
      params.nodePresenceTimers.clear();
      try {
        params.broadcast("shutdown", {
          reason,
          restartExpectedMs,
        });
      } catch (err) {
        warnStep("shutdown broadcast", err);
      }
      clearInterval(params.tickInterval);
      // The stop started at the top: whatever is left of its wait for runs in
      // flight (bounded by the scheduler's stop timeout) ends here.
      await maintenanceStopped;
      if (params.agentUnsub) {
        try {
          params.agentUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.heartbeatUnsub) {
        try {
          params.heartbeatUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.resourcePressureUnsub) {
        try {
          params.resourcePressureUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.resourceDiskUnsub) {
        try {
          params.resourceDiskUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.diskHoldNoticesUnsub) {
        try {
          params.diskHoldNoticesUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.credentialDegradationUnsub) {
        try {
          params.credentialDegradationUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.providerTerminalUnsub) {
        try {
          params.providerTerminalUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.providerDiscoveryUnsub) {
        try {
          params.providerDiscoveryUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.storeFailureUnsub) {
        try {
          params.storeFailureUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.governorNoticesUnsub) {
        try {
          params.governorNoticesUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.governorPostureUnsub) {
        try {
          params.governorPostureUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.transcriptUnsub) {
        try {
          params.transcriptUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.usageTurnsUnsub) {
        try {
          params.usageTurnsUnsub();
        } catch {
          /* ignore */
        }
      }
      if (params.lifecycleUnsub) {
        try {
          params.lifecycleUnsub();
        } catch {
          /* ignore */
        }
      }
      try {
        params.chatRunState.clear();
      } catch (err) {
        warnStep("chat run state clear", err);
      }
      // A harness's process on a paired computer is killed over its node's
      // connection, so it has to happen here, before the sockets below close:
      // a kill sent after them never reaches the computer, and the process
      // runs on until Sidekick's lease ends it, holding one of the
      // connection's stream slots. Stop and restart alike; each stream has
      // its own budget inside the step's. First, what is left of the harnesses'
      // own stop (started with session input above): a harness still in its
      // graceful `session/close` is not killed under it. Usually that has
      // finished already and costs nothing. The step's bound is the whole of
      // it: see `CLOSE_PROCESS_STREAMS_STEP_BUDGET_MS` for the stop budget.
      const stopStreams = params.processStreamsStop ?? ((budgetMs) => endAllNodeProcessStreams({ budgetMs }));
      await boundedCloseStep("process streams stop", timing.processStreamsStepBudgetMs, async () => {
        if (harnessBackendStopped) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            harnessBackendStopped,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, timing.harnessSessionCloseWaitMs);
            }),
          ]);
          clearTimeout(timer);
        }
        await stopStreams(timing.processStreamStopBudgetMs);
      });
      for (const c of params.clients) {
        try {
          c.socket.close(1012, "service restart");
        } catch {
          /* ignore */
        }
      }
      params.clients.clear();
      await boundedCloseStep("config watcher stop", timing.stepBudgetMs, () => params.configReloader.stop());
      // The browser stops keep module state that the next boot of an
      // in-process restart reads, and a stop left behind would clear it under
      // the new server. A restart has its own long budget, so only a stop
      // gives up on them.
      const browserBudgetMs = restartExpectedMs === null ? timing.browserStepBudgetMs : Number.POSITIVE_INFINITY;
      await boundedCloseStep("browser login stop", browserBudgetMs, () => stopAllBrowserLoginSessions());
      const browserControl = params.browserControl;
      if (browserControl || getBrowserControlState()) {
        await boundedCloseStep("browser control stop", browserBudgetMs, async () => {
          // Start the in-process control service stop first (synchronously
          // marking its tracked browsers stop-requested) and run
          // browserControl.stop() alongside it inside the shared budget so a
          // slow or hung service stop cannot starve the HTTP server teardown.
          const stops: Promise<void>[] = [];
          if (getBrowserControlState()) {
            stops.push(
              (async () => {
                try {
                  await stopBrowserControlService();
                } catch (err) {
                  warnStep("browser control service stop", err);
                }
              })(),
            );
          }
          if (browserControl) {
            stops.push(
              (async () => {
                try {
                  await browserControl.stop();
                } catch (err) {
                  warnStep("browser control stop", err);
                }
              })(),
            );
          }
          await Promise.allSettled(stops);
        });
      }
      // Tear down supervised host apps (including any local router) only on
      // full gateway shutdown, AFTER the run-loop drain and session-input stop
      // have completed. In-process SIGUSR1 reloads keep hosted apps alive.
      if (restartExpectedMs === null && params.hostAppsStop) {
        const hostAppsStop = params.hostAppsStop;
        await boundedCloseStep("host apps stop", timing.stepBudgetMs, () => hostAppsStop());
      }
      // Stop active exec runs isolated in `player-one-exec-*.scope` units on
      // full shutdown only (never on in-process SIGUSR1 reload). Stopping by
      // unit name rather than PID/PGID preserves nested `ops-scope.sh` jobs
      // (`ops-*.scope`) and already-detached `setsid` processes.
      const execScopedRunsStop =
        params.execScopedRunsStop === undefined
          ? async () => {
              await getProcessSupervisor().stopScopedRuns({ waitMs: CLOSE_CGROUP_STOP_GRACE_MS });
            }
          : params.execScopedRunsStop;
      if (restartExpectedMs === null && execScopedRunsStop) {
        await boundedCloseStep("exec scoped runs stop", CLOSE_CGROUP_STOP_GRACE_MS + 500, () => execScopedRunsStop());
      }
      // Under KillMode=mixed, give any remaining processes in our own systemd
      // service cgroup (non-isolated ACP adapters, Sidekick bridges, exec
      // children such as git) a SIGTERM + bounded grace wait before exit so
      // they can clean up instead of hitting systemd's final SIGKILL directly.
      const cgroupChildrenStop =
        params.cgroupChildrenStop === undefined
          ? () => terminateSystemdCgroupChildren({ waitMs: CLOSE_CGROUP_STOP_GRACE_MS })
          : params.cgroupChildrenStop;
      if (restartExpectedMs === null && cgroupChildrenStop) {
        await boundedCloseStep("cgroup children stop", CLOSE_CGROUP_STOP_GRACE_MS + 500, () => cgroupChildrenStop());
      }
    } finally {
      // Listener teardown must run no matter what failed above: the socket
      // staying bound is what turns one bad subsystem stop into a permanently
      // wedged process (#393/#394).
      // `wss.close` resolves only when every client has closed, and a client
      // that never answers the close frame holds it for ws's own 30 s timeout,
      // past the run loop's force-exit. Give the peers a moment, then end the
      // sockets that did not answer.
      await boundedCloseStep("websocket server close", timing.wsGraceMs + timing.stepBudgetMs, async () => {
        const wsClients = (params.wss as { clients?: Set<{ terminate: () => void }> }).clients;
        const graceTimer = setTimeout(() => {
          const stragglers = wsClients ? [...wsClients] : [];
          if (stragglers.length > 0) {
            logClose.warn(
              `close: ${stragglers.length} websocket client(s) did not answer the close frame within ${timing.wsGraceMs} ms; ending their sockets`,
            );
          }
          for (const client of stragglers) {
            try {
              client.terminate();
            } catch {
              /* ignore */
            }
          }
        }, timing.wsGraceMs);
        graceTimer.unref?.();
        try {
          await new Promise<void>((resolve) => params.wss.close(() => resolve()));
        } finally {
          clearTimeout(graceTimer);
        }
      });
      const servers = params.httpServers && params.httpServers.length > 0 ? params.httpServers : [params.httpServer];
      for (const server of servers) {
        const httpServer = server as HttpServer & {
          closeIdleConnections?: () => void;
          closeAllConnections?: () => void;
        };
        // `server.close` waits for every connection, and one request that is
        // still streaming (or a socket whose peer went quiet) holds it open.
        await boundedCloseStep("http server close", timing.httpGraceMs + timing.stepBudgetMs, async () => {
          if (typeof httpServer.closeIdleConnections === "function") {
            httpServer.closeIdleConnections();
          }
          const graceTimer = setTimeout(() => {
            logClose.warn(`close: connections still open after ${timing.httpGraceMs} ms; ending them`);
            try {
              httpServer.closeAllConnections?.();
            } catch {
              /* ignore */
            }
          }, timing.httpGraceMs);
          graceTimer.unref?.();
          try {
            await new Promise<void>((resolve, reject) => httpServer.close((err) => (err ? reject(err) : resolve())));
          } finally {
            clearTimeout(graceTimer);
          }
        });
      }
      try {
        params.releasePluginRouteRegistry?.();
      } catch {
        /* ignore */
      }
    }
  };
}
