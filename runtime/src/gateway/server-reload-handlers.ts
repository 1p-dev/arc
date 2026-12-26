import { holdRoutersMovedByConfig } from "../agents/auth-profiles/router-moved.js";
import { resetModelCatalogCache } from "../agents/model-catalog.js";
import { flushModelProviderCaches } from "../agents/model-provider-cache.js";
import { getActiveEmbeddedRunCount } from "../agents/pi-embedded-runner/runs.js";
import { syncConfiguredModelMetadata } from "../agents/providers/discovered-model-metadata.js";
import { flushRouterCaches, primeRouterCatalog } from "../agents/routing/router.js";
import { getTotalPendingReplies } from "../auto-reply/reply/dispatcher-registry.js";
import type { CliDeps } from "../cli/deps.js";
import { isRestartEnabled } from "../config/commands.js";
import type { loadConfig } from "../config/config.js";
import { startGmailWatcherWithLogs } from "../hooks/gmail-watcher-lifecycle.js";
import { stopGmailWatcher } from "../hooks/gmail-watcher.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { resetDirectoryCache } from "../infra/outbound/target-resolver.js";
import type { ResourceGovernor } from "../infra/resource-governor.js";
import type { ResourceMonitor } from "../infra/resource-monitor.js";
import { updateSafeModeConfig } from "../infra/resource-safe-mode.js";
import { deferGatewayRestartUntilIdle, emitGatewayRestart, setGatewaySigusr1RestartPolicy } from "../infra/restart.js";
import type { SentryRunner } from "../infra/sentry-runner.js";
import { getTotalQueueSize } from "../process/command-queue.js";
import { reconcileMainChatLinks } from "../routing/legacy-dm-resume.js";
import type { ChannelHealthMonitor } from "./channel-health-monitor.js";
import type { ChannelKind } from "./config-reload-plan.js";
import type { GatewayReloadPlan } from "./config-reload.js";
import { resolveHooksConfig } from "./hooks.js";
import { configChangeConcernsIdle, rearmIdleCompactionChecks } from "./idle-compaction-running.js";
import { reloadBrowserControl, startBrowserControlServerIfEnabled } from "./server-browser.js";
import { buildGatewayCronService, type GatewayCronState } from "./server-cron.js";
import type { HookClientIpConfig } from "./server-http.js";
import { applyGatewayLaneConcurrency } from "./server-lanes.js";
import { resolveHookClientIpConfig } from "./server/hooks.js";
import { notifyInstanceOverviewChanged } from "./server/instance-overview-events.js";
import { invalidateHelloOnboardingCache } from "./server/ws-connection/hello-onboarding-cache.js";
import { reconcileWebhookEndpointsFromConfig } from "./webhook-endpoint-sync.js";

// Trailing-edge debounce window for the model-catalogue reset + router
// re-prime (see applyHotReload). ~1s comfortably clears the config watcher's
// ~500ms floor so a burst of boot writes coalesces into one rebuild. Tunable
// via env for emergency tuning without a deploy; deliberately NOT a config
// field -- the model-system v2 work removes this reload path entirely.
const CATALOG_RESET_DEBOUNCE_MS = (() => {
  const raw = Number(process.env.PLAYER_ONE_CATALOG_RESET_DEBOUNCE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1000;
})();

type GatewayHotReloadState = {
  hooksConfig: ReturnType<typeof resolveHooksConfig>;
  hookClientIpConfig: HookClientIpConfig;
  sentryRunner: SentryRunner;
  resourceMonitor: ResourceMonitor;
  resourceGovernor: ResourceGovernor;
  cronState: GatewayCronState;
  browserControl: Awaited<ReturnType<typeof startBrowserControlServerIfEnabled>> | null;
  channelHealthMonitor: ChannelHealthMonitor | null;
};

export function createGatewayReloadHandlers(params: {
  deps: CliDeps;
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
  getState: () => GatewayHotReloadState;
  setState: (state: GatewayHotReloadState) => void;
  startChannel: (name: ChannelKind) => Promise<void>;
  stopChannel: (name: ChannelKind) => Promise<void>;
  logHooks: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  logBrowser: { error: (msg: string) => void };
  logChannels: { info: (msg: string) => void; error: (msg: string) => void };
  logCron: { error: (msg: string) => void };
  logReload: { info: (msg: string) => void; warn: (msg: string) => void };
  createHealthMonitor: (opts: {
    checkIntervalMs: number;
    staleEventThresholdMs?: number;
    maxRestartsPerHour?: number;
  }) => ChannelHealthMonitor;
}) {
  // Debounced model-catalogue reset + router re-prime (the expensive pair: the
  // next request lazily rebuilds the catalogue, re-running every provider's
  // curation hooks). A boot right after a config change makes several
  // independent 1p.json writes (inject-curated-models, model-routing-check,
  // ...), each landing its own hot reload; coalescing the resets into one keeps
  // the event loop from paying N rebuilds during e.g. a voice call's
  // models.list. See private-repo/1p/plans/models/sections/10-catalogue-reloads.md.
  let catalogResetTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingCatalogConfig: ReturnType<typeof loadConfig> | null = null;
  // The router keeps its last catalogue until the new one is loaded: the automatic default is read from it, so a
  // message sent meanwhile still finds a model. No rule, chain or Auto list loses an entry to it.
  const reprimeRouter = (cfg: ReturnType<typeof loadConfig>) => {
    flushRouterCaches({ keepPrimedCatalog: "outdated" });
    void primeRouterCatalog(cfg).catch(() => {});
  };
  const runCatalogReset = (cfg: ReturnType<typeof loadConfig>) => {
    resetModelCatalogCache();
    syncConfiguredModelMetadata(cfg);
    reprimeRouter(cfg);
  };
  const cancelPendingCatalogReset = () => {
    if (catalogResetTimer) {
      clearTimeout(catalogResetTimer);
      catalogResetTimer = null;
    }
    pendingCatalogConfig = null;
  };
  const scheduleCatalogReset = (nextConfig: ReturnType<typeof loadConfig>) => {
    pendingCatalogConfig = nextConfig; // ALWAYS the latest -- the converged write
    if (catalogResetTimer) {
      clearTimeout(catalogResetTimer);
    }
    catalogResetTimer = setTimeout(() => {
      catalogResetTimer = null;
      const cfg = pendingCatalogConfig;
      pendingCatalogConfig = null;
      if (cfg) {
        runCatalogReset(cfg);
      }
    }, CATALOG_RESET_DEBOUNCE_MS);
    if (typeof catalogResetTimer.unref === "function") {
      catalogResetTimer.unref();
    }
  };

  const applyHotReload = async (plan: GatewayReloadPlan, nextConfig: ReturnType<typeof loadConfig>) => {
    setGatewaySigusr1RestartPolicy({ allowExternal: isRestartEnabled(nextConfig) });
    const state = params.getState();
    const nextState = { ...state };

    if (plan.reloadHooks) {
      try {
        nextState.hooksConfig = resolveHooksConfig(nextConfig);
      } catch (err) {
        params.logHooks.warn(`hooks config reload failed: ${String(err)}`);
      }
      // Re-reflect config hooks into the unified webhook registry (Plan 04).
      // Fail-open inside; never blocks the reload.
      reconcileWebhookEndpointsFromConfig(nextConfig);
    }
    nextState.hookClientIpConfig = resolveHookClientIpConfig(nextConfig);

    if (plan.restartSentry) {
      nextState.sentryRunner.updateConfig(nextConfig);
    }

    if (plan.restartResourceMonitor) {
      nextState.resourceMonitor.updateConfig(nextConfig);
      // The governor rides the same "resources" prefix rule; its updateConfig
      // re-resolves resources.governor and reconciles posture immediately.
      nextState.resourceGovernor.updateConfig(nextConfig);
      // Safe mode (#138 Phase 4): the kill switch must release an active
      // hold/lock hot — safe mode by design suppresses other escape routes.
      updateSafeModeConfig(nextConfig);
    }

    // A router addressed by the config alone asks the operator again when that address is another one. Never throws.
    if (plan.changedPaths.some((changed) => changed === "models" || changed.startsWith("models."))) {
      await holdRoutersMovedByConfig(nextConfig);
    }

    if (plan.flushModelProviderCaches) {
      // AUTH change (provider connect/remove): must take effect IMMEDIATELY, so
      // do not debounce. flushModelProviderCaches also resets the model
      // catalogue; pair it with an immediate router flush + re-prime. Supersede
      // any pending debounced model reset -- this just did that work.
      cancelPendingCatalogReset();
      flushModelProviderCaches();
      reprimeRouter(nextConfig);
    } else if (plan.resetModelCatalog) {
      // MODELS change: debounce the catalogue reset + router re-prime so a
      // burst of boot writes does ONE rebuild with the latest config, instead
      // of N (the catalogue-reprime storm). A models.list during the window
      // returns the slightly-stale catalogue for up to the debounce -- an
      // accepted trade for not stalling the loop on call setup.
      scheduleCatalogReset(nextConfig);
    }

    resetDirectoryCache();

    if (plan.restartCron) {
      state.cronState.cron.stop();
      nextState.cronState = buildGatewayCronService({
        cfg: nextConfig,
        deps: params.deps,
        broadcast: params.broadcast,
      });
      void nextState.cronState.cron.start().catch((err) => params.logCron.error(`failed to start: ${String(err)}`));
    }

    if (plan.restartBrowserControl) {
      try {
        nextState.browserControl = await reloadBrowserControl({
          current: state.browserControl,
          nextConfig,
          start: startBrowserControlServerIfEnabled,
        });
      } catch (err) {
        params.logBrowser.error(`server failed to start: ${String(err)}`);
      }
    }

    if (plan.restartHealthMonitor) {
      state.channelHealthMonitor?.stop();
      const minutes = nextConfig.gateway?.channelHealthCheckMinutes;
      const staleMinutes = nextConfig.gateway?.channelStaleEventThresholdMinutes;
      nextState.channelHealthMonitor =
        minutes === 0
          ? null
          : params.createHealthMonitor({
              checkIntervalMs: (minutes ?? 5) * 60_000,
              ...(staleMinutes != null && { staleEventThresholdMs: staleMinutes * 60_000 }),
              ...(nextConfig.gateway?.channelMaxRestartsPerHour != null && {
                maxRestartsPerHour: nextConfig.gateway.channelMaxRestartsPerHour,
              }),
            });
    }

    if (plan.restartGmailWatcher) {
      await stopGmailWatcher().catch(() => {});
      await startGmailWatcherWithLogs({
        cfg: nextConfig,
        log: params.logHooks,
        onSkipped: () => params.logHooks.info("skipping gmail watcher restart (PLAYER_ONE_SKIP_GMAIL_WATCHER=1)"),
      });
    }

    if (plan.restartChannels.size > 0) {
      if (
        isTruthyEnvValue(process.env.PLAYER_ONE_SKIP_CHANNELS) ||
        isTruthyEnvValue(process.env.PLAYER_ONE_SKIP_PROVIDERS)
      ) {
        params.logChannels.info("skipping channel reload (PLAYER_ONE_SKIP_CHANNELS=1 or PLAYER_ONE_SKIP_PROVIDERS=1)");
      } else {
        const restartChannel = async (name: ChannelKind) => {
          params.logChannels.info(`restarting ${name} channel`);
          await params.stopChannel(name);
          await params.startChannel(name);
        };
        for (const channel of plan.restartChannels) {
          await restartChannel(channel);
        }
      }
    }

    // One pass applies every concurrency cap — lane widths AND the global
    // turn budget (#223) — so maxConcurrentTurns hot-reloads with the rest.
    applyGatewayLaneConcurrency(nextConfig);

    // A bindings change brings the operator's explicit unlinks in line: a sender
    // pinned to that main chat again is linked again, and the main chat's record of
    // every other unlinked sender is cleared (the CLI that unlinked them cannot write
    // the session store). A binding merely absent is never taken as an unlink.
    // Detached: it never throws and must not hold up the reload.
    if (plan.changedPaths.some((changed) => changed === "bindings" || changed.startsWith("bindings."))) {
      void reconcileMainChatLinks({ cfg: nextConfig, log: (message) => params.logReload.info(message) }).catch(
        (err: unknown) => params.logReload.warn(`main chat links not reconciled: ${String(err)}`),
      );
    }

    // A change to the compaction default re-plans every recent idle check at
    // once, for the sessions that follow it. Detached: it never rejects.
    if (configChangeConcernsIdle(plan.changedPaths)) {
      void rearmIdleCompactionChecks();
    }

    if (plan.hotReasons.length > 0) {
      params.logReload.info(`config hot reload applied (${plan.hotReasons.join(", ")})`);
      // Notify connected UIs so they refetch model/provider/config state without
      // a reconnect (a hot reload has none). Keeps the picker + provider lists
      // current after a hot config change instead of going stale until a reload.
      params.broadcast("config.changed", { reasons: plan.hotReasons });
    } else if (plan.noopPaths.length > 0) {
      params.logReload.info(`config change applied (dynamic reads: ${plan.noopPaths.join(", ")})`);
    }

    // Agent identity -- a rename, an emoji, a new avatar file -- is config, and
    // a config reload is the only hook it has: there is no dedicated
    // identity-changed event in the gateway. Called for every applied reload
    // rather than only the hot ones, because an identity edit can land in the
    // dynamic-read path and never reach `hotReasons`; the overview's own
    // fingerprint drops the reloads that changed nothing it shows.
    notifyInstanceOverviewChanged();
    invalidateHelloOnboardingCache();

    params.setState(nextState);
  };

  let restartPending = false;

  const requestGatewayRestart = (plan: GatewayReloadPlan, nextConfig: ReturnType<typeof loadConfig>) => {
    setGatewaySigusr1RestartPolicy({ allowExternal: isRestartEnabled(nextConfig) });
    const reasons = plan.restartReasons.length ? plan.restartReasons.join(", ") : plan.changedPaths.join(", ");

    if (process.listenerCount("SIGUSR1") === 0) {
      params.logReload.warn("no SIGUSR1 listener found; restart skipped");
      return;
    }

    const getActiveCounts = () => {
      const queueSize = getTotalQueueSize();
      const pendingReplies = getTotalPendingReplies();
      const embeddedRuns = getActiveEmbeddedRunCount();
      return {
        queueSize,
        pendingReplies,
        embeddedRuns,
        totalActive: queueSize + pendingReplies + embeddedRuns,
      };
    };
    const formatActiveDetails = (counts: ReturnType<typeof getActiveCounts>) => {
      const details = [];
      if (counts.queueSize > 0) {
        details.push(`${counts.queueSize} operation(s)`);
      }
      if (counts.pendingReplies > 0) {
        details.push(`${counts.pendingReplies} reply(ies)`);
      }
      if (counts.embeddedRuns > 0) {
        details.push(`${counts.embeddedRuns} embedded run(s)`);
      }
      return details;
    };
    const active = getActiveCounts();

    if (active.totalActive > 0) {
      // Avoid spinning up duplicate polling loops from repeated config changes.
      if (restartPending) {
        params.logReload.info(
          `config change requires gateway restart (${reasons}) — already waiting for operations to complete`,
        );
        return;
      }
      restartPending = true;
      const initialDetails = formatActiveDetails(active);
      params.logReload.warn(
        `config change requires gateway restart (${reasons}) — deferring until ${initialDetails.join(", ")} complete`,
      );

      deferGatewayRestartUntilIdle({
        getPendingCount: () => getActiveCounts().totalActive,
        maxWaitMs: nextConfig.gateway?.reload?.deferralTimeoutMs,
        hooks: {
          onReady: () => {
            restartPending = false;
            params.logReload.info("all operations and replies completed; restarting gateway now");
          },
          onTimeout: (_pending, elapsedMs) => {
            const remaining = formatActiveDetails(getActiveCounts());
            restartPending = false;
            params.logReload.warn(
              `restart timeout after ${elapsedMs}ms with ${remaining.join(", ")} still active; restarting anyway`,
            );
          },
          onCheckError: (err) => {
            restartPending = false;
            params.logReload.warn(`restart deferral check failed (${String(err)}); restarting gateway now`);
          },
        },
      });
    } else {
      // No active operations or pending replies, restart immediately
      params.logReload.warn(`config change requires gateway restart (${reasons})`);
      const emitted = emitGatewayRestart();
      if (!emitted) {
        params.logReload.info("gateway restart already scheduled; skipping duplicate signal");
      }
    }
  };

  return { applyHotReload, requestGatewayRestart };
}
