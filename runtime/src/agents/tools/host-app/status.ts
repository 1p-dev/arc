/**
 * Single source of truth for a managed host-app's effective status and pid.
 *
 * Both `hosting list`, `listHostApps()`, and the durable registry
 * (`site-mounts.json`) reconcile through `resolveHostAppStatus`, so the list
 * and the registry never disagree (for example, `list` reporting `running`
 * while `site-mounts.json` holds `failed` from a stray duplicate launch).
 */

import type { AppRuntimeInfo } from "./supervisor.js";
import type { AppState, AppStatus } from "./types.js";

export interface ResolveHostAppStatusInput {
  runtime: AppRuntimeInfo;
  appState?: AppState;
  argv?: readonly string[];
  isProcessAlive?: (pid: number, argv: readonly string[], expectedStartTime?: string) => boolean;
  bootAutostartDone?: boolean;
}

export interface ResolvedHostAppStatus {
  status: AppStatus;
  pid: number | null;
  awaitingRespawn: boolean;
  /** Non-undefined when the durable registry entry has drifted from live reality and should be reconciled. */
  reconcilePatch?: Partial<AppState>;
}

export function resolveHostAppStatus(input: ResolveHostAppStatusInput): ResolvedHostAppStatus {
  const { runtime, appState, argv, isProcessAlive, bootAutostartDone } = input;

  if (runtime.running) {
    const pid = runtime.pid ?? null;
    const needsReconcile =
      appState?.status !== "running" ||
      (runtime.pid !== undefined && appState?.pid !== runtime.pid) ||
      appState?.lastError !== undefined;
    return {
      status: "running",
      pid,
      awaitingRespawn: false,
      ...(needsReconcile
        ? {
            reconcilePatch: {
              status: "running",
              pid: runtime.pid,
              lastError: undefined,
            },
          }
        : {}),
    };
  }

  if (runtime.awaitingRespawn) {
    const needsReconcile = appState?.status !== "crashed" || appState?.pid !== undefined;
    return {
      status: "crashed",
      pid: null,
      awaitingRespawn: true,
      ...(needsReconcile
        ? {
            reconcilePatch: {
              status: "crashed",
              pid: undefined,
            },
          }
        : {}),
    };
  }

  if (
    typeof appState?.pid === "number" &&
    argv &&
    argv.length > 0 &&
    isProcessAlive?.(appState.pid, argv, appState.pidStartTime)
  ) {
    const needsReconcile = appState.status !== "running" || appState.lastError !== undefined;
    return {
      status: "running",
      pid: appState.pid,
      awaitingRespawn: false,
      ...(needsReconcile
        ? {
            reconcilePatch: {
              status: "running",
              pid: appState.pid,
              lastError: undefined,
            },
          }
        : {}),
    };
  }

  if (appState?.status === "running" && bootAutostartDone) {
    return {
      status: "crashed",
      pid: null,
      awaitingRespawn: false,
      reconcilePatch: {
        status: "crashed",
        pid: undefined,
      },
    };
  }

  const status: AppStatus = appState?.status ?? "stopped";
  const needsReconcile = appState?.pid !== undefined;
  return {
    status,
    pid: null,
    awaitingRespawn: false,
    ...(needsReconcile
      ? {
          reconcilePatch: {
            status,
            pid: undefined,
          },
        }
      : {}),
  };
}
