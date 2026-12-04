/**
 * Operator-only pre-listen boot tasks (`api.registerPreListenTask`).
 *
 * Runs right after `loadGatewayPlugins()` and BEFORE `createGatewayRuntimeState()`
 * (HTTP/WS listen, restart recovery, cron, `startProviderDiscovery()`, and
 * `startChannels()`). Each task is wrapped in `bootTime("operator-boot:<id>")`
 * so `holdReadinessForBootSteps()` holds `/tmp/gateway-ready.json` (`:8080/health`
 * = 503) until it finishes or hits its hard fail-open cap.
 *
 * A failing or timed-out pre-listen task is logged once and NEVER blocks boot.
 */

import type { PlayerOneConfig } from "../config/config.js";
import { STATE_DIR } from "../config/paths.js";
import { bootTime } from "../infra/boot-profiler.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createTaggedLogger } from "../logging/tagged-log.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { PluginRegistry } from "./registry.js";
import type { PlayerOnePluginPreListenContext, PluginLogger } from "./types.js";

const PRE_LISTEN_COMPLETED_KEY = Symbol.for("player-one.plugins.pre-listen.completed");

function completedTaskKeys(): Set<string> {
  return resolveGlobalSingleton<Set<string>>(PRE_LISTEN_COMPLETED_KEY, () => new Set());
}

/** Test hook: reset the per-process `oncePerProcess` completion set. */
export function resetPreListenStateForTests(): void {
  completedTaskKeys().clear();
}

export const DEFAULT_PRE_LISTEN_TIMEOUT_MS = 10_000;
export const MIN_PRE_LISTEN_TIMEOUT_MS = 100;
export const MAX_PRE_LISTEN_TIMEOUT_MS = 15_000;

export const PRE_LISTEN_EVENTS = {
  failed: "operator-prelisten-failed",
  timeout: "operator-prelisten-timeout",
} as const;

export type RunPreListenTasksResult = {
  ran: number;
  failed: number;
  timedOut: number;
  /**
   * True when an operator pre-listen task with `claimsHostAppReconcile: true`
   * completed, timed out (the task continues running and reconciles in its own
   * `finally`), or was already completed earlier in this process. Core falls
   * back to default `reconcileHostApps()` only when no claiming task exists or
   * the claiming task threw.
   */
  claimedHostAppReconcile: boolean;
};

function clampTimeoutMs(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_PRE_LISTEN_TIMEOUT_MS;
  }
  return Math.max(MIN_PRE_LISTEN_TIMEOUT_MS, Math.min(MAX_PRE_LISTEN_TIMEOUT_MS, Math.trunc(raw)));
}

function defaultLogger(): PluginLogger {
  const log = createSubsystemLogger("plugins/pre-listen");
  return {
    info: (msg) => log.info(msg),
    warn: (msg) => log.warn(msg),
    error: (msg) => log.error(msg),
    debug: (msg) => log.debug(msg),
  };
}

export async function runPreListenTasks(params: {
  registry: Pick<PluginRegistry, "preListenTasks">;
  config: PlayerOneConfig;
  workspaceDir?: string;
  stateDir?: string;
  logger?: PluginLogger;
}): Promise<RunPreListenTasksResult> {
  const entries = (params.registry.preListenTasks ?? []).filter((entry) => entry.operatorExtension === true);
  if (entries.length === 0) {
    return { ran: 0, failed: 0, timedOut: 0, claimedHostAppReconcile: false };
  }

  const logger = params.logger ?? defaultLogger();
  const tagged = createTaggedLogger(logger, "plugins/pre-listen");
  const stateDir = params.stateDir ?? STATE_DIR;

  let ran = 0;
  let failed = 0;
  let timedOut = 0;
  let claimedHostAppReconcile = false;

  const completed = completedTaskKeys();

  for (const entry of entries) {
    const task = entry.task;
    const taskKey = `${entry.pluginId}:${task.id}`;
    const oncePerProcess = task.oncePerProcess !== false;
    if (oncePerProcess && completed.has(taskKey)) {
      if (task.claimsHostAppReconcile) {
        claimedHostAppReconcile = true;
      }
      continue;
    }

    const timeoutMs = clampTimeoutMs(task.timeoutMs);
    const controller = new AbortController();
    const ctx: PlayerOnePluginPreListenContext = {
      config: params.config,
      workspaceDir: params.workspaceDir,
      stateDir,
      logger,
      signal: controller.signal,
    };

    const outcome = await bootTime(`operator-boot:${task.id}`, async (): Promise<"ok" | "timeout" | "error"> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let taskPromise: Promise<void>;
      try {
        taskPromise = Promise.resolve(task.run(ctx));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        tagged.warn(
          { evt: PRE_LISTEN_EVENTS.failed, id: task.id, pluginId: entry.pluginId, reason: message },
          "operator pre-listen task failed; continuing boot",
        );
        return "error";
      }

      // Prevent an unhandled rejection if the task rejects after a timeout already settled the race.
      let settled = false;
      const guardedTask = taskPromise.then(
        () => "ok" as const,
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          if (!settled) {
            tagged.warn(
              { evt: PRE_LISTEN_EVENTS.failed, id: task.id, pluginId: entry.pluginId, reason: message },
              "operator pre-listen task failed; continuing boot",
            );
          }
          return "error" as const;
        },
      );

      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          settled = true;
          controller.abort();
          tagged.warn(
            { evt: PRE_LISTEN_EVENTS.timeout, id: task.id, pluginId: entry.pluginId, timeoutMs },
            "operator pre-listen task timed out; failing open and continuing boot",
          );
          resolve("timeout");
        }, timeoutMs);
      });

      try {
        const result = await Promise.race([guardedTask, timeoutPromise]);
        settled = true;
        return result;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    });

    ran += 1;
    if (outcome === "ok" || outcome === "timeout") {
      if (oncePerProcess) {
        completed.add(taskKey);
      }
      if (task.claimsHostAppReconcile) {
        claimedHostAppReconcile = true;
      }
      if (outcome === "timeout") {
        timedOut += 1;
      }
    } else {
      failed += 1;
    }
  }

  return { ran, failed, timedOut, claimedHostAppReconcile };
}
