/**
 * Leaf-safe runtime bridge for the `player-one/plugin-sdk/host-apps` seam.
 *
 * Keeps `plugin-sdk/host-apps` at a minimal module graph (zero channel or
 * runtime fan-out) while giving trusted operator extensions access to the
 * single host-app supervisor (`host-app/supervisor.ts`), registry
 * (`site-mounts.json`), provider discovery cache, and operator bell notices.
 *
 * Keeping the subpath out of ordinary plugin Jiti aliases (`sdk-alias.ts`) is
 * defence in depth against accidental imports by regular plugins, not a hard
 * security boundary against in-process code.
 *
 * Core registers the real implementation in `installPlayerOneHttpRoutes()` on
 * boot; tests can install a fake bridge via `registerHostAppsBridge()`.
 */

import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type HostAppUrlBindingSummary = {
  port: number;
  domain: string;
  bindingId?: string;
  kind: "allocated" | "custom";
};

export type HostAppSpecSummary = {
  argv: string[];
  cwd?: string;
  port?: number;
  autostart: boolean;
  urlBinding?: HostAppUrlBindingSummary;
};

export type HostAppStatus = "starting" | "running" | "crashed" | "failed" | "stopped";

export type HostAppStateSummary = {
  status: HostAppStatus;
  lastExitCode?: number | null;
  lastExitSignal?: string | null;
  lastExitAtMs?: number;
  restartsInWindow?: number;
  windowStartedAtMs?: number;
  lastError?: string;
};

export type HostAppMountSummary = {
  id: string;
  name?: string;
  workspaceId: string;
  dirPath: string;
  permanent: boolean;
  app: HostAppSpecSummary;
  appState?: HostAppStateSummary;
};

export type HostAppRuntimeInfo = {
  running: boolean;
  awaitingRespawn: boolean;
  pid?: number;
};

export type HostAppLaunchOptions = {
  /**
   * When true, clears a stale capped-out `failed` state from a prior container
   * run before launching. Never overrides an intentional operator `stopped` state.
   */
  resetFailedOnBoot?: boolean;
};

export type HostAppLaunchResult = { pid?: number } | { error: string; restoreHold?: boolean };

export type HostAppReconcileOptions = {
  /** Host-app mount ids already handled by the caller and skipped by default reconcile. */
  skipIds?: Iterable<string>;
};

export type HostAppReconcileResult = {
  launched: number;
  total: number;
};

export type HostAppProviderSummary = {
  id: string;
  type: string;
  baseUrl?: string;
  enabled: boolean;
  discovery: boolean;
  discoveredModelCount: number;
};

export type HostAppRefreshDiscoveryOptions = {
  /**
   * When set, refreshes only these provider ids (never polling other providers)
   * and clears only non-auth transient backoff before refreshing.
   */
  providerIds?: string[];
};

export type HostAppOperatorNoticeParams = {
  message: string;
  prompt: string;
  buttonLabel?: string;
  dedupeKey?: string;
};

export type HostAppsBridge = {
  listHostApps: () => Promise<HostAppMountSummary[]>;
  launchHostApp: (id: string, opts?: HostAppLaunchOptions) => Promise<HostAppLaunchResult>;
  reconcileHostApps: (opts?: HostAppReconcileOptions) => Promise<HostAppReconcileResult>;
  getHostAppRuntime: (id: string) => HostAppRuntimeInfo;
  isRestoreHoldActive: () => boolean;
  getProvidersRevision: () => number;
  listDiscoverableProviders: () => HostAppProviderSummary[];
  refreshProviderDiscoveryNow: (opts?: HostAppRefreshDiscoveryOptions) => Promise<void>;
  notifyOperator: (params: HostAppOperatorNoticeParams) => Promise<void>;
};

const BRIDGE_KEY = Symbol.for("player-one.plugins.host-apps-bridge");

const holder = resolveGlobalSingleton<{ bridge: HostAppsBridge | null }>(BRIDGE_KEY, () => ({
  bridge: null,
}));

/** Install (or clear with `null`) the runtime implementation backing `plugin-sdk/host-apps`. */
export function registerHostAppsBridge(bridge: HostAppsBridge | null): void {
  holder.bridge = bridge;
}

/** Read the installed runtime bridge, or `null` before gateway HTTP routes have installed it. */
export function getHostAppsBridge(): HostAppsBridge | null {
  return holder.bridge;
}
