import { isDeepStrictEqual } from "node:util";
import chokidar from "chokidar";
import type { OpenClawConfig, ConfigFileSnapshot, GatewayReloadMode } from "../config/config.js";
import { formatConfigIssueLines } from "../config/issue-format.js";
import { isPlainObject } from "../utils.js";
import { buildGatewayReloadPlan, type GatewayReloadPlan } from "./config-reload-plan.js";

export { buildGatewayReloadPlan };
export type { ChannelKind, GatewayReloadPlan } from "./config-reload-plan.js";

export type GatewayReloadSettings = {
  mode: GatewayReloadMode;
  debounceMs: number;
};

const DEFAULT_RELOAD_SETTINGS: GatewayReloadSettings = {
  mode: "hybrid",
  debounceMs: 300,
};
const MISSING_CONFIG_RETRY_DELAY_MS = 150;
const MISSING_CONFIG_MAX_RETRIES = 2;

export function diffConfigPaths(prev: unknown, next: unknown, prefix = ""): string[] {
  if (prev === next) {
    return [];
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    const paths: string[] = [];
    for (const key of keys) {
      // Top-level `meta` is bookkeeping -- `lastTouchedAt` and
      // `lastTouchedVersion` are stamped by the writer on every single write
      // and describe nothing the gateway runs. Letting it count as a changed
      // path means no two consecutive configs are ever channel-only, which
      // silently converts every channel hot reload into a full gateway restart
      // and makes an otherwise no-op patch look like a real edit (#449).
      // Only the root key is skipped: a nested `meta` belongs to whatever
      // config section declares it.
      if (prefix === "" && key === "meta") {
        continue;
      }
      const prevValue = prev[key];
      const nextValue = next[key];
      if (prevValue === undefined && nextValue === undefined) {
        continue;
      }
      const childPrefix = prefix ? `${prefix}.${key}` : key;
      const childPaths = diffConfigPaths(prevValue, nextValue, childPrefix);
      if (childPaths.length > 0) {
        paths.push(...childPaths);
      }
    }
    return paths;
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    // Arrays can contain object entries (for example memory.qmd.paths/scope.rules);
    // compare structurally so identical values are not reported as changed.
    if (isDeepStrictEqual(prev, next)) {
      return [];
    }
  }
  return [prefix || "<root>"];
}

export function resolveGatewayReloadSettings(cfg: OpenClawConfig): GatewayReloadSettings {
  const rawMode = cfg.gateway?.reload?.mode;
  const mode =
    rawMode === "off" || rawMode === "restart" || rawMode === "hot" || rawMode === "hybrid"
      ? rawMode
      : DEFAULT_RELOAD_SETTINGS.mode;
  const debounceRaw = cfg.gateway?.reload?.debounceMs;
  const debounceMs =
    typeof debounceRaw === "number" && Number.isFinite(debounceRaw)
      ? Math.max(0, Math.floor(debounceRaw))
      : DEFAULT_RELOAD_SETTINGS.debounceMs;
  return { mode, debounceMs };
}

export type GatewayConfigReloader = {
  applyChannelSourceConfig: (params: {
    previousSourceConfig: OpenClawConfig;
    sourceConfig: OpenClawConfig;
  }) => Promise<boolean>;
  stop: () => Promise<void>;
};

export function startGatewayConfigReloader(opts: {
  /** Unresolved, disk-shaped config used as the baseline for file snapshot diffs. */
  initialSourceConfig: OpenClawConfig;
  readSnapshot: () => Promise<ConfigFileSnapshot>;
  onHotReload: (plan: GatewayReloadPlan, nextConfig: OpenClawConfig) => Promise<void>;
  onRestart: (plan: GatewayReloadPlan, nextConfig: OpenClawConfig) => void | Promise<void>;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  watchPath: string;
}): GatewayConfigReloader {
  let currentConfig = opts.initialSourceConfig;
  let settings = resolveGatewayReloadSettings(currentConfig);
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pending = false;
  let running = false;
  let stopped = false;
  let restartQueued = false;
  let missingConfigRetries = 0;
  let applyQueue: Promise<void> = Promise.resolve();

  const scheduleAfter = (wait: number) => {
    if (stopped) {
      return;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      void runReload();
    }, wait);
  };
  const schedule = () => {
    scheduleAfter(settings.debounceMs);
  };
  const queueRestart = async (
    plan: GatewayReloadPlan,
    nextConfig: OpenClawConfig,
  ): Promise<boolean> => {
    if (restartQueued) {
      return true;
    }
    restartQueued = true;
    try {
      await opts.onRestart(plan, nextConfig);
      return true;
    } catch (err) {
      // Restart checks can fail (for example unresolved SecretRefs). Keep the
      // previous baseline so the same saved config can retry.
      restartQueued = false;
      opts.log.error(`config restart failed: ${String(err)}`);
      return false;
    }
  };

  const handleMissingSnapshot = (snapshot: ConfigFileSnapshot): boolean => {
    if (snapshot.exists) {
      missingConfigRetries = 0;
      return false;
    }
    if (missingConfigRetries < MISSING_CONFIG_MAX_RETRIES) {
      missingConfigRetries += 1;
      opts.log.info(
        `config reload retry (${missingConfigRetries}/${MISSING_CONFIG_MAX_RETRIES}): config file not found`,
      );
      scheduleAfter(MISSING_CONFIG_RETRY_DELAY_MS);
      return true;
    }
    opts.log.warn("config reload skipped (config file not found)");
    return true;
  };

  const handleInvalidSnapshot = (snapshot: ConfigFileSnapshot): boolean => {
    if (snapshot.valid) {
      return false;
    }
    const issues = formatConfigIssueLines(snapshot.issues, "").join(", ");
    opts.log.warn(`config reload skipped (invalid config): ${issues}`);
    return true;
  };

  const serializeApply = <T>(apply: () => Promise<T>): Promise<T> => {
    const result = applyQueue.then(apply, apply);
    applyQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const applyChangedSnapshot = async (
    nextConfig: OpenClawConfig,
    changedPaths: string[],
    commit?: (nextSettings: GatewayReloadSettings) => void,
  ): Promise<boolean> => {
    const nextSettings = resolveGatewayReloadSettings(nextConfig);
    const commitSnapshot = () => {
      if (commit) {
        commit(nextSettings);
      } else {
        currentConfig = nextConfig;
        settings = nextSettings;
      }
    };
    if (changedPaths.length === 0) {
      commitSnapshot();
      return true;
    }

    opts.log.info(`config change detected; evaluating reload (${changedPaths.join(", ")})`);
    const plan = buildGatewayReloadPlan(changedPaths);
    if (nextSettings.mode === "off") {
      opts.log.info("config reload disabled (gateway.reload.mode=off)");
      commitSnapshot();
      return true;
    }
    if (nextSettings.mode === "restart") {
      if (await queueRestart(plan, nextConfig)) {
        commitSnapshot();
        return true;
      }
      return false;
    }
    if (plan.restartGateway) {
      if (nextSettings.mode === "hot") {
        opts.log.warn(
          `config reload requires gateway restart; hot mode ignoring (${plan.restartReasons.join(
            ", ",
          )})`,
        );
        commitSnapshot();
        return true;
      }
      if (await queueRestart(plan, nextConfig)) {
        commitSnapshot();
        return true;
      }
      return false;
    }

    await opts.onHotReload(plan, nextConfig);
    commitSnapshot();
    return true;
  };

  const applySnapshot = (nextConfig: OpenClawConfig) =>
    serializeApply(async () => {
      await applyChangedSnapshot(nextConfig, diffConfigPaths(currentConfig, nextConfig));
    });

  const applyChannelSourceConfig: GatewayConfigReloader["applyChannelSourceConfig"] = (params) =>
    serializeApply(async () => {
      const { previousSourceConfig, sourceConfig } = params;
      const allChangedPaths = diffConfigPaths(previousSourceConfig, sourceConfig);
      if (
        allChangedPaths.length === 0 ||
        allChangedPaths.some((path) => path !== "channels" && !path.startsWith("channels."))
      ) {
        return false;
      }
      if (resolveGatewayReloadSettings(sourceConfig).mode === "off") {
        return false;
      }

      // Diff the channel maps as objects so adding the first configured channel
      // produces `channels.<id>` rather than the unrouteable parent path
      // `channels`. The planner can then select the owning channel plugin.
      const changedPaths = diffConfigPaths(
        currentConfig.channels ?? {},
        sourceConfig.channels ?? {},
        "channels",
      );
      if (changedPaths.length === 0) {
        return true;
      }
      const applied = await applyChangedSnapshot(sourceConfig, changedPaths, (nextSettings) => {
        // A prior non-channel SDK write may still be pending in the watcher.
        // Absorb only the channel subtree so that change is not lost and the
        // matching watcher event does not restart this channel a second time.
        currentConfig = { ...currentConfig, channels: sourceConfig.channels };
        settings = nextSettings;
      });
      if (!applied) {
        throw new Error("channel config restart preflight failed");
      }
      return true;
    });

  const runReload = async () => {
    if (stopped) {
      return;
    }
    if (running) {
      pending = true;
      return;
    }
    running = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    try {
      const snapshot = await opts.readSnapshot();
      if (handleMissingSnapshot(snapshot)) {
        return;
      }
      if (handleInvalidSnapshot(snapshot)) {
        return;
      }
      await applySnapshot(snapshot.config);
    } catch (err) {
      opts.log.error(`config reload failed: ${String(err)}`);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        schedule();
      }
    }
  };

  const watcher = chokidar.watch(opts.watchPath, {
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
    usePolling: Boolean(process.env.VITEST),
  });

  watcher.on("add", schedule);
  watcher.on("change", schedule);
  watcher.on("unlink", schedule);
  let watcherClosed = false;
  watcher.on("error", (err) => {
    if (watcherClosed) {
      return;
    }
    watcherClosed = true;
    opts.log.warn(`config watcher error: ${String(err)}`);
    void watcher.close().catch(() => {});
  });

  return {
    applyChannelSourceConfig,
    stop: async () => {
      stopped = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = null;
      watcherClosed = true;
      await watcher.close().catch(() => {});
    },
  };
}
