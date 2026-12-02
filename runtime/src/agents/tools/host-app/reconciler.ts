/**
 * Boot autostart filter for permanently-hosted apps.
 *
 * Pure predicates so the "which apps come back on boot" and "which mounts are
 * local loopback routers" rules are unit-testable with one shared definition
 * (matching `player-one-cloud` in `arc-platform#9`). The reconcile loop itself
 * lives in host-site.ts (reconcileHostApps), where the registry + supervisor
 * wiring is.
 */
import * as path from "node:path";
import type { AppSpec, AppState, SiteKind } from "./types.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
export const CLIPROXY_BINARY_RE = /^cli-proxy-api(?:\.exe)?$|^cliproxyapi(?:\.exe)?$/i;

export interface AutostartCandidate {
  kind?: SiteKind;
  permanent?: boolean;
  app?: Partial<AppSpec>;
  appState?: AppState;
}

export interface LoopbackProviderCandidate {
  enabled?: boolean;
  discovery?: boolean;
  baseUrl?: string;
}

export interface AutostartOptions {
  /**
   * When true (a fresh boot), a loopback router mount stuck in `"failed"` is
   * selected so its crash counter can be reset once per boot and relaunched.
   * Customer apps that crash-looped stay down, and operator `"stopped"` is
   * never overridden.
   */
  resetFailedRouter?: boolean;
  /** Ports served by enabled, discoverable loopback HTTP providers. */
  loopbackRouterPorts?: ReadonlySet<number>;
}

/** Whether a host-app mount launches a CLIProxyAPI binary (matches `arc-platform#9`). */
export function isCliProxyMount(m: AutostartCandidate): boolean {
  const argv = Array.isArray(m.app?.argv) ? m.app.argv : [];
  return argv.some((arg) => typeof arg === "string" && CLIPROXY_BINARY_RE.test(path.basename(arg.trim())));
}

/** Extract the loopback HTTP port from an enabled discoverable provider, or null. */
export function parseLoopbackRouterPort(provider: LoopbackProviderCandidate): number | null {
  if (!provider || provider.enabled !== true || provider.discovery !== true) {
    return null;
  }
  if (typeof provider.baseUrl !== "string" || !provider.baseUrl.trim()) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(provider.baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:") {
    return null;
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : null;
}

/** Whether `m` is a loopback router mount (CLIProxyAPI binary or port matching a loopback router provider). */
export function isLoopbackRouterMount(m: AutostartCandidate, loopbackRouterPorts?: ReadonlySet<number>): boolean {
  if (isCliProxyMount(m)) {
    return true;
  }
  const port = m.app?.port;
  return typeof port === "number" && Number.isInteger(port) && port > 0 && Boolean(loopbackRouterPorts?.has(port));
}

/**
 * Relaunch on boot when the entry is a permanent app set to autostart -- UNLESS
 * it was intentionally stopped, or it has already given up (capped-out
 * "failed"). Customer apps that failed stay down until the operator/heal
 * restarts them. A loopback router mount marked "failed" comes back on a fresh
 * boot when `opts.resetFailedRouter` is set (never overriding `"stopped"`).
 */
export function shouldAutostart(m: AutostartCandidate, opts?: AutostartOptions): boolean {
  if (m.kind !== "app" || m.permanent !== true) {
    return false;
  }
  if (m.app?.autostart !== true) {
    return false;
  }
  const status = m.appState?.status;
  if (status === "stopped") {
    return false;
  }
  if (status === "failed") {
    return opts?.resetFailedRouter === true && isLoopbackRouterMount(m, opts.loopbackRouterPorts);
  }
  return true;
}
