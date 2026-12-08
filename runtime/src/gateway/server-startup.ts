import {
  type AcpIdentityReconcileSummary,
  formatAcpIdentityReconcileSummary,
  resolveAcpIdentityReconcileLogLevel,
} from "../acp/control-plane/identity-reconcile-policy.js";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import { ACP_SESSION_IDENTITY_RENDERER_VERSION } from "../acp/runtime/session-identifiers.js";
import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import { migrateVirtualAccountsIfNeeded } from "../agents/auth-profiles/migrate-virtual-accounts.js";
import {
  reconcileAccountPoolMembership,
  startAccountPoolMembershipWatcher,
} from "../agents/auth-profiles/pool-members.js";
import { retireRouterLeftovers } from "../agents/auth-profiles/router-leftovers.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import {
  bareModelRefError,
  getModelRefStatus,
  resolveConfiguredModelRef,
  resolveHooksGmailModel,
} from "../agents/model-selection.js";
import { ensurePlayerOneModelsJson } from "../agents/models-config.js";
import { resolveModelAsync } from "../agents/pi-embedded-runner/model.js";
import { startProviderDiscovery } from "../agents/providers/discovery-cache.js";
import { observePoolFence } from "../agents/routing/pool-fence-seen.js";
import { flushRouterCaches, initModelRouter, resolveRoute } from "../agents/routing/router.js";
import { resolveAgentSessionDirs } from "../agents/session-dirs.js";
import { cleanStaleLockFilesAcrossDirs } from "../agents/session-write-lock.js";
import type { CliDeps } from "../cli/deps.js";
import type { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { dbGetMeta, dbSetMeta, sessionsDbReady } from "../config/sessions/sessions-db.js";
import { startGmailWatcherWithLogs } from "../hooks/gmail-watcher-lifecycle.js";
import { clearInternalHooks, createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { loadInternalHooks } from "../hooks/loader.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { isTruthyEnvValue } from "../infra/env.js";
import type { loadPlayerOnePlugins } from "../plugins/loader.js";
import { warmProviderBootPlugins } from "../plugins/provider-runtime.js";
import { type PluginServicesHandle, startPluginServices } from "../plugins/services.js";
import { repairCatalogueLineage } from "../sessions/catalogue-lineage-repair.js";
import { repairHarnessSubagentRoots } from "../sessions/harness-subagent-root-repair.js";
import { resolveLineageBackfillStorePaths, runLineageBackfill } from "../sessions/session-lineage-backfill.js";
import { installGatewayVoiceRuntime } from "../voice/gateway-install.js";
import type { BootJobs } from "./boot-jobs.js";
import { endHarnessSubagentsLeftRunning } from "./harness-subagent-boot-sweep.js";
import { startBrowserControlServerIfEnabled } from "./server-browser.js";
import { scheduleRestartSentinelWake, shouldWakeFromRestartSentinel } from "./server-restart-sentinel.js";

/** The lineage sweep waits this long after the gateway is up, past the boot tail. */
const LINEAGE_BACKFILL_BOOT_DELAY_MS = 60_000;

const SESSION_LOCK_STALE_MS = 30 * 60 * 1000;

async function prewarmConfiguredPrimaryModel(params: {
  cfg: ReturnType<typeof loadConfig>;
  log: { warn: (msg: string) => void };
}): Promise<void> {
  // Only prewarm when routing is explicitly configured -- an implicit
  // ("platform") route means no operator-chosen primary to warm.
  // Nothing to warm either with no model at all (no provider connected).
  const route = resolveRoute({ cfg: params.cfg, context: {} });
  if (route.source === "platform" || route.source === "none") {
    return;
  }
  const { provider, model } = route.primary;
  const agentDir = resolvePlayerOneCodingAgentDir();
  try {
    await ensurePlayerOneModelsJson(params.cfg, agentDir);
    const resolved = await resolveModelAsync(provider, model, agentDir, params.cfg, {
      retryTransientProviderRuntimeMiss: true,
    });
    if (!resolved.model) {
      throw new Error(resolved.error ?? `Unknown model: ${provider}/${model}`);
    }
  } catch (err) {
    params.log.warn(`startup model warmup failed for ${provider}/${model}: ${String(err)}`);
  }
}

/**
 * One line per boot for the ACP startup identity sweep. It used to be a bare
 * `checked/resolved/failed` warn with every reason dropped into logVerbose, so
 * eleven identical failures on mai said nothing about what failed or why.
 */
function reportAcpIdentityReconcile(params: {
  log: { warn: (msg: string) => void; info?: (msg: string) => void };
  result: AcpIdentityReconcileSummary;
}): void {
  if (params.result.checked === 0 && params.result.failed === 0) {
    return;
  }
  const line = formatAcpIdentityReconcileSummary({
    rendererVersion: ACP_SESSION_IDENTITY_RENDERER_VERSION,
    result: params.result,
  });
  if (resolveAcpIdentityReconcileLogLevel(params.result) === "warn") {
    params.log.warn(line);
    return;
  }
  (params.log.info ?? params.log.warn)(line);
}

export async function startGatewaySidecars(params: {
  cfg: ReturnType<typeof loadConfig>;
  pluginRegistry: ReturnType<typeof loadPlayerOnePlugins>;
  defaultWorkspaceDir: string;
  deps: CliDeps;
  startChannels: () => Promise<void>;
  log: { warn: (msg: string) => void; info?: (msg: string) => void };
  logHooks: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  logChannels: { info: (msg: string) => void; error: (msg: string) => void };
  logBrowser: { error: (msg: string) => void };
  /** The gateway's owner of the jobs its boot does not await (`gateway/boot-jobs.ts`). */
  bootJobs: BootJobs;
}) {
  try {
    const stateDir = resolveStateDir(process.env);
    const sessionDirs = await resolveAgentSessionDirs(stateDir);
    const cleanMetaKey = `session_write_lock_clean:v1:${stateDir}`;
    await cleanStaleLockFilesAcrossDirs({
      sessionsDirs: sessionDirs,
      staleMs: SESSION_LOCK_STALE_MS,
      readCleanMap: () => {
        if (!sessionsDbReady()) {
          return {};
        }
        const raw = dbGetMeta(cleanMetaKey);
        if (!raw) {
          return {};
        }
        try {
          const parsed = JSON.parse(raw) as unknown;
          return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, string>)
            : {};
        } catch {
          return {};
        }
      },
      writeCleanMap: (map) => {
        if (sessionsDbReady()) {
          dbSetMeta(cleanMetaKey, JSON.stringify(map));
        }
      },
      log: { warn: (message) => params.log.warn(message) },
    });
  } catch (err) {
    params.log.warn(`session lock cleanup failed on startup: ${String(err)}`);
  }

  // Model Router boot: migrate legacy model config into the routing store
  // (one-shot, fail-open), prime the catalogue, run the hygiene pass.
  try {
    await initModelRouter({ cfg: params.cfg });
  } catch (err) {
    params.log.warn(`model router init failed (continuing on implicit default): ${String(err)}`);
  }

  // Providers store seeding runs earlier (server.impl.ts, before plugins boot),
  // so the overlay serves store-only providers from the first turn. Here we
  // only warm the custom-URL discovery cache in the background (step 6):
  // discovery=true providers (ollama/vllm/etc.) get their models fetched so they
  // resolve via the per-run registry. No-op when there are none; never blocks boot.
  startProviderDiscovery();

  // Warm bundled messagesForward + providerSignIn provider plugins in a single
  // batch off the request path before /readyz so the first /proxy/anthropic,
  // chat turn, onboard.status, sign-in, or OAuth refresh hits the in-memory
  // cache without stalling live requests.
  try {
    warmProviderBootPlugins({
      config: params.cfg,
      workspaceDir: params.defaultWorkspaceDir,
    });
  } catch (err) {
    params.log.warn(`provider boot warmup failed (will load on demand): ${String(err)}`);
  }

  // Atomic idempotent customer-install migration of legacy router-derived profiles
  // (`cliproxy:aN`) to real upstream virtual accounts (`<provider>:via:<adapter>:<prefix>`).
  // Offline-boot safe (leaves legacy profiles untouched when router is unreachable and
  // retries cleanly on first successful sync) and zero full scans of sessions.db.
  try {
    await migrateVirtualAccountsIfNeeded();
  } catch (err) {
    params.log.warn(`virtual account migration failed at boot (will retry on first sync): ${String(err)}`);
  }
  // Then retire what that move left behind (old `cliproxy:aN` registrations, `cliproxy` in the
  // legacy provider order, dead router plugin address keys). Fail-open, zero writes when clean.
  await retireRouterLeftovers({ onChanged: flushRouterCaches });
  // Account pools (D-1207): the one-time seed on first run, then any account found in no pool joins the add target or
  // Default, now and after every account write. Never throws.
  reconcileAccountPoolMembership();
  observePoolFence();
  startAccountPoolMembershipWatcher();

  // Voice: the prime runner over the gateway subagent runtime, and the
  // tunnel (plugin-migration chunk 23; the plugin used to do both at its own
  // boot). Before the channels and services so a call arriving early still
  // finds the runner configured.
  try {
    installGatewayVoiceRuntime({
      info: (msg) => params.logChannels.info(msg),
      warn: (msg) => params.log.warn(msg),
      error: (msg) => params.logChannels.error(msg),
    });
  } catch (err) {
    params.log.warn(`voice runtime install failed (voice calls degraded): ${String(err)}`);
  }

  // Start Player One browser control server (unless disabled via config).
  let browserControl: Awaited<ReturnType<typeof startBrowserControlServerIfEnabled>> = null;
  try {
    browserControl = await startBrowserControlServerIfEnabled();
  } catch (err) {
    params.logBrowser.error(`server failed to start: ${String(err)}`);
  }

  // Start Gmail watcher if configured (hooks.gmail.account).
  await startGmailWatcherWithLogs({
    cfg: params.cfg,
    log: params.logHooks,
  });

  // Validate hooks.gmail.model if configured.
  const gmailModel = params.cfg.hooks?.gmail?.model;
  if (gmailModel) {
    const hooksModelRef = resolveHooksGmailModel({ cfg: params.cfg });
    if (!hooksModelRef) {
      // A stored bare id that names no single model says so once, at boot, by key.
      const why = bareModelRefError(gmailModel, undefined, params.cfg) ?? `"${gmailModel}" does not parse`;
      params.logHooks.warn(`hooks.gmail.model ${why} (will use primary instead)`);
    }
    if (hooksModelRef) {
      const configuredDefault = resolveConfiguredModelRef({ cfg: params.cfg });
      const catalog = await loadModelCatalog({ config: params.cfg });
      const status = getModelRefStatus({
        cfg: params.cfg,
        catalog,
        ref: hooksModelRef,
        defaultProvider: configuredDefault?.provider,
        defaultModel: configuredDefault?.model,
      });
      if (!status.allowed) {
        params.logHooks.warn(
          `hooks.gmail.model "${status.key}" not in agents.defaults.models allowlist (will use primary instead)`,
        );
      }
      if (!status.inCatalog) {
        params.logHooks.warn(`hooks.gmail.model "${status.key}" not in the model catalog (may fail at runtime)`);
      }
    }
  }

  // Load internal hook handlers from configuration and directory discovery.
  try {
    // Clear any previously registered hooks to ensure fresh loading
    clearInternalHooks();
    const loadedCount = await loadInternalHooks(params.cfg, params.defaultWorkspaceDir);
    if (loadedCount > 0) {
      params.logHooks.info(`loaded ${loadedCount} internal hook handler${loadedCount > 1 ? "s" : ""}`);
    }
  } catch (err) {
    params.logHooks.error(`failed to load hooks: ${String(err)}`);
  }

  // Launch configured channels so runtime replies via the surface the message came from.
  // Tests can opt out via PLAYER_ONE_SKIP_CHANNELS (or legacy PLAYER_ONE_SKIP_PROVIDERS).
  const skipChannels =
    isTruthyEnvValue(process.env.PLAYER_ONE_SKIP_CHANNELS) || isTruthyEnvValue(process.env.PLAYER_ONE_SKIP_PROVIDERS);
  if (!skipChannels) {
    try {
      await prewarmConfiguredPrimaryModel({
        cfg: params.cfg,
        log: params.log,
      });
      await params.startChannels();
    } catch (err) {
      params.logChannels.error(`channel startup failed: ${String(err)}`);
    }
  } else {
    params.logChannels.info("skipping channel start (PLAYER_ONE_SKIP_CHANNELS=1 or PLAYER_ONE_SKIP_PROVIDERS=1)");
  }

  if (params.cfg.hooks?.internal?.enabled) {
    params.bootJobs.start("gateway:startup-hook", async (signal) => {
      await sleepWithAbort(250, signal);
      const hookEvent = createInternalHookEvent("gateway", "startup", "gateway:startup", {
        cfg: params.cfg,
        deps: params.deps,
        workspaceDir: params.defaultWorkspaceDir,
      });
      await triggerInternalHook(hookEvent);
    });
  }

  let pluginServices: PluginServicesHandle | null = null;
  try {
    pluginServices = await startPluginServices({
      registry: params.pluginRegistry,
      config: params.cfg,
      workspaceDir: params.defaultWorkspaceDir,
    });
  } catch (err) {
    params.log.warn(`plugin services failed to start: ${String(err)}`);
  }

  if (params.cfg.acp?.enabled) {
    params.bootJobs.start("acp:identity-reconcile", async (signal) => {
      try {
        const result = await getAcpSessionManager().reconcilePendingSessionIdentities({ cfg: params.cfg });
        reportAcpIdentityReconcile({ log: params.log, result });
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        params.log.warn(`acp startup identity reconcile failed: ${String(err)}`);
      }
    });
  }

  if (shouldWakeFromRestartSentinel()) {
    params.bootJobs.start("restart-sentinel:wake", async (signal) => {
      await sleepWithAbort(750, signal);
      await scheduleRestartSentinelWake({ deps: params.deps });
    });
  }

  // The helper-chat lineage sweep fills rootKey, leadKey, depth and chatKind on
  // the projection rows that predate them, and corrects a filled row whose
  // chain across the whole store says otherwise, in bounded chunks with a yield
  // between chunks, well after the boot tail. A finished sweep writes a done
  // marker, so every later boot is one meta read; a reindex re-arms it. The
  // session store is one database per state dir, so the default agent's path
  // addresses every agent's rows.
  // Harness gateways opt out with the channels switch: the sweep is a
  // production refill, and a turn measured against a quiet loop must not meet
  // it.
  // A harness's own subagents a stopped gateway left "running": no run of one can go on in a new process, so each is
  // ended, as finished (`harness-subagent-boot-sweep.ts`, A-1125-65). One line says how many.
  params.bootJobs.start("harness-subagent-sweep", async (signal) => {
    try {
      const { ended, live, notesFailed } = await endHarnessSubagentsLeftRunning({
        storePaths: resolveLineageBackfillStorePaths(params.cfg),
        signal,
      });
      (params.log.info ?? params.log.warn)(
        `evt=harness-subagents-ended-at-boot ended=${ended} left-live=${live} notes-failed=${notesFailed}`,
      );
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      params.log.warn(`harness subagent sweep failed: ${String(err)}`);
    }
  });

  if (!skipChannels) {
    params.bootJobs.start("lineage-backfill", async (signal) => {
      await sleepWithAbort(LINEAGE_BACKFILL_BOOT_DELAY_MS, signal);
      let storePaths: string[];
      try {
        storePaths = resolveLineageBackfillStorePaths(params.cfg);
      } catch (err) {
        params.log.warn(`lineage backfill skipped: ${String(err)}`);
        return;
      }
      try {
        const summary = await runLineageBackfill({ storePaths, signal });
        if (summary.chunks > 0) {
          (params.log.info ?? params.log.warn)(
            `lineage backfill: ${summary.projected} row(s) projected (${summary.corrected} corrected) from ${summary.scanned} in ${summary.chunks} chunk(s), ${summary.elapsedMs}ms`,
          );
        }
      } catch (err) {
        params.log.warn(`lineage backfill failed: ${String(err)}`);
      }
      // After the sweep, which settles the rows sessions.db stamps: the catalogue-only rows a move left behind (A-1125-11).
      try {
        repairCatalogueLineage();
      } catch (err) {
        params.log.warn(`catalogue lineage repair failed: ${String(err)}`);
      }
      // And the harness subagents an earlier build rooted at their harness chat (A-1125-13).
      try {
        await repairHarnessSubagentRoots();
      } catch (err) {
        params.log.warn(`harness subagent root repair failed: ${String(err)}`);
      }
    });
  }

  return { browserControl, pluginServices };
}

export const __testing = {
  prewarmConfiguredPrimaryModel,
  reportAcpIdentityReconcile,
};
