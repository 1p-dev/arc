import type { Server as HttpServer } from "node:http";
import type { WebSocketServer } from "ws";
import { stopAllBrowserLoginSessions } from "../browser/human-login.js";
import type { CanvasHostHandler, CanvasHostServer } from "../canvas-host/server.js";
import { type ChannelId, listChannelPlugins } from "../channels/plugins/index.js";
import { stopGmailWatcher } from "../hooks/gmail-watcher.js";
import type { ResourceGovernor } from "../infra/resource-governor.js";
import type { ResourceMonitor } from "../infra/resource-monitor.js";
import type { SentryRunner } from "../infra/sentry-runner.js";
import type { PluginServicesHandle } from "../plugins/services.js";
import type { DiskSafeguardCoordinator } from "./disk-safeguard.js";

export function createGatewayCloseHandler(params: {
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
  sessionInputStop?: (() => void) | null;
  nodePresenceTimers: Map<string, ReturnType<typeof setInterval>>;
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
  tickInterval: ReturnType<typeof setInterval>;
  healthInterval: ReturnType<typeof setInterval>;
  dedupeCleanup: ReturnType<typeof setInterval>;
  mediaCleanup: ReturnType<typeof setInterval> | null;
  routingMaintenance?: ReturnType<typeof setInterval> | null;
  tempCleanup?: ReturnType<typeof setInterval> | null;
  agentUnsub: (() => void) | null;
  heartbeatUnsub: (() => void) | null;
  resourcePressureUnsub: (() => void) | null;
  resourceDiskUnsub: (() => void) | null;
  governorNoticesUnsub: (() => void) | null;
  governorPostureUnsub: (() => void) | null;
  transcriptUnsub: (() => void) | null;
  lifecycleUnsub: (() => void) | null;
  chatRunState: { clear: () => void };
  clients: Set<{ socket: { close: (code: number, reason: string) => void } }>;
  configReloader: { stop: () => Promise<void> };
  browserControl: { stop: () => Promise<void> } | null;
  wss: WebSocketServer;
  httpServer: HttpServer;
  httpServers?: HttpServer[];
}) {
  return async (opts?: { reason?: string; restartExpectedMs?: number | null }) => {
    try {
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
      params.cron.stop();
      const restartExpectedMs =
        typeof opts?.restartExpectedMs === "number" && Number.isFinite(opts.restartExpectedMs)
          ? Math.max(0, Math.floor(opts.restartExpectedMs))
          : null;
      try {
        await params.engramCoordinatorStop?.();
      } catch {
        /* ignore */
      }
      try {
        params.sessionInputStop?.();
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
        await params.tailscaleCleanup();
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
      for (const plugin of listChannelPlugins()) {
        await params.stopChannel(plugin.id);
      }
      if (params.pluginServices) {
        await params.pluginServices.stop().catch(() => {});
      }
      await stopGmailWatcher();
      params.sentryRunner.stop();
      // Governor before monitor: releasing narrowed lanes must happen while
      // the pressure signal source is still alive.
      params.resourceGovernor.stop();
      params.diskSafeguardCoordinator?.stop();
      params.resourceMonitor.stop();
      try {
        params.updateCheckStop?.();
      } catch {
        /* ignore */
      }
      for (const timer of params.nodePresenceTimers.values()) {
        clearInterval(timer);
      }
      params.nodePresenceTimers.clear();
      params.broadcast("shutdown", {
        reason,
        restartExpectedMs,
      });
      clearInterval(params.tickInterval);
      clearInterval(params.healthInterval);
      clearInterval(params.dedupeCleanup);
      if (params.mediaCleanup) {
        clearInterval(params.mediaCleanup);
      }
      if (params.routingMaintenance) {
        clearInterval(params.routingMaintenance);
      }
      if (params.tempCleanup) {
        clearInterval(params.tempCleanup);
      }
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
      if (params.lifecycleUnsub) {
        try {
          params.lifecycleUnsub();
        } catch {
          /* ignore */
        }
      }
      params.chatRunState.clear();
      for (const c of params.clients) {
        try {
          c.socket.close(1012, "service restart");
        } catch {
          /* ignore */
        }
      }
      params.clients.clear();
      await params.configReloader.stop().catch(() => {});
      await stopAllBrowserLoginSessions().catch(() => {});
      if (params.browserControl) {
        await params.browserControl.stop().catch(() => {});
      }
      await new Promise<void>((resolve) => params.wss.close(() => resolve()));
      const servers =
        params.httpServers && params.httpServers.length > 0
          ? params.httpServers
          : [params.httpServer];
      for (const server of servers) {
        const httpServer = server as HttpServer & {
          closeIdleConnections?: () => void;
        };
        if (typeof httpServer.closeIdleConnections === "function") {
          httpServer.closeIdleConnections();
        }
        await new Promise<void>((resolve, reject) =>
          httpServer.close((err) => (err ? reject(err) : resolve())),
        );
      }
    } finally {
      try {
        params.releasePluginRouteRegistry?.();
      } catch {
        /* ignore */
      }
    }
  };
}
