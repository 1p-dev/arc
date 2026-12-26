import { createConfigIO, getRuntimeConfigSnapshot } from "../config/config.js";
import { resolveBrowserConfig, resolveProfile, type ResolvedBrowserProfile } from "./config.js";
import type { BrowserServerState } from "./server-context.types.js";

function changedProfileInvariants(current: ResolvedBrowserProfile, next: ResolvedBrowserProfile): string[] {
  const changed: string[] = [];
  if (current.cdpUrl !== next.cdpUrl) {
    changed.push("cdpUrl");
  }
  if (current.cdpPort !== next.cdpPort) {
    changed.push("cdpPort");
  }
  if (current.driver !== next.driver) {
    changed.push("driver");
  }
  if (current.attachOnly !== next.attachOnly) {
    changed.push("attachOnly");
  }
  if (current.cdpIsLoopback !== next.cdpIsLoopback) {
    changed.push("cdpIsLoopback");
  }
  if ((current.userDataDir ?? "") !== (next.userDataDir ?? "")) {
    changed.push("userDataDir");
  }
  return changed;
}

function sameArgs(current: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  const left = current ?? [];
  const right = next ?? [];
  return left.length === right.length && left.every((arg, index) => arg === right[index]);
}

/**
 * The browser-wide settings a managed Chromium is launched with. A running
 * browser keeps the ones it started with, so a change to any of them means a
 * relaunch; nothing else in the browser config does (#853).
 */
function changedLaunchSettings(
  current: BrowserServerState["resolved"],
  next: BrowserServerState["resolved"],
): string[] {
  const changed: string[] = [];
  if (current.headless !== next.headless) {
    changed.push("headless");
  }
  if (current.noSandbox !== next.noSandbox) {
    changed.push("noSandbox");
  }
  if ((current.executablePath ?? "") !== (next.executablePath ?? "")) {
    changed.push("executablePath");
  }
  if (!sameArgs(current.extraArgs, next.extraArgs)) {
    changed.push("extraArgs");
  }
  return changed;
}

function applyResolvedConfig(
  current: BrowserServerState,
  freshResolved: BrowserServerState["resolved"],
  options: { reloadEvaluateGate: boolean } = { reloadEvaluateGate: false },
) {
  const launchChanged = changedLaunchSettings(current.resolved, freshResolved);
  current.resolved = {
    ...freshResolved,
    // Keep the runtime evaluate gate stable across request-time profile refreshes.
    // Security-sensitive behavior should only change via full runtime config reload,
    // not as a side effect of resolving profiles/tabs during a request.
    evaluateEnabled: options.reloadEvaluateGate ? freshResolved.evaluateEnabled : current.resolved.evaluateEnabled,
  };
  for (const [name, runtime] of current.profiles) {
    const nextProfile = resolveProfile(freshResolved, name);
    if (nextProfile) {
      const changed = changedProfileInvariants(runtime.profile, nextProfile);
      // Only a browser that is running was launched with the old settings.
      if (runtime.running) {
        changed.push(...launchChanged);
      }
      if (changed.length > 0) {
        runtime.reconcile = {
          previousProfile: runtime.profile,
          reason: `profile invariants changed: ${changed.join(", ")}`,
        };
        runtime.lastTargetId = null;
      }
      runtime.profile = nextProfile;
      continue;
    }
    runtime.reconcile = {
      previousProfile: runtime.profile,
      reason: "profile removed from config",
    };
    runtime.lastTargetId = null;
    if (!runtime.running) {
      current.profiles.delete(name);
    }
  }
}

/**
 * A browser config reload applied in place (#853). Everything the runtime
 * reads per request takes the new values, the evaluate gate included, and
 * running browsers keep running. A profile whose own launch settings changed is
 * marked for reconcile, so its next call relaunches it and says so.
 */
export function reloadResolvedBrowserConfig(
  current: BrowserServerState,
  freshResolved: BrowserServerState["resolved"],
): void {
  applyResolvedConfig(current, freshResolved, { reloadEvaluateGate: true });
}

function readBrowserConfigFromDisk(): BrowserServerState["resolved"] {
  const cfg = createConfigIO().loadConfig();
  return resolveBrowserConfig(cfg.browser, cfg);
}

/**
 * The browser config to serve a request from. The runtime snapshot answers in
 * the ordinary case. It can lag a config write, and a snapshot from before a
 * profile was created would drop that profile here and mark its running browser
 * for a relaunch. So the file is read when the caller asks for it, and when the
 * snapshot lacks a profile this server knows: a profile is gone only when the
 * file says so. A file that cannot be read leaves the snapshot's answer.
 */
function readFreshBrowserConfig(
  current: BrowserServerState["resolved"],
  mode: "cached" | "fresh",
): BrowserServerState["resolved"] {
  const snapshot = getRuntimeConfigSnapshot();
  if (!snapshot) {
    return readBrowserConfigFromDisk();
  }
  const fromSnapshot = resolveBrowserConfig(snapshot.browser, snapshot);
  const lacksKnownProfile = Object.keys(current.profiles).some((name) => !(name in fromSnapshot.profiles));
  if (mode === "cached" && !lacksKnownProfile) {
    return fromSnapshot;
  }
  try {
    return readBrowserConfigFromDisk();
  } catch {
    return fromSnapshot;
  }
}

export function refreshResolvedBrowserConfigFromDisk(params: {
  current: BrowserServerState;
  refreshConfigFromDisk: boolean;
  mode: "cached" | "fresh";
}) {
  if (!params.refreshConfigFromDisk) {
    return;
  }

  // Route-level browser config hot reload should observe on-disk changes immediately.
  // The shared loadConfig() helper may return a cached snapshot for the configured TTL,
  // which can leave request-time browser guards stale (for example evaluateEnabled).
  applyResolvedConfig(params.current, readFreshBrowserConfig(params.current.resolved, params.mode));
}

export function resolveBrowserProfileWithHotReload(params: {
  current: BrowserServerState;
  refreshConfigFromDisk: boolean;
  name: string;
}): ResolvedBrowserProfile | null {
  refreshResolvedBrowserConfigFromDisk({
    current: params.current,
    refreshConfigFromDisk: params.refreshConfigFromDisk,
    mode: "cached",
  });
  let profile = resolveProfile(params.current.resolved, params.name);
  if (profile) {
    return profile;
  }

  // Hot-reload: profile missing; read the file itself, without flushing the global cache.
  refreshResolvedBrowserConfigFromDisk({
    current: params.current,
    refreshConfigFromDisk: params.refreshConfigFromDisk,
    mode: "fresh",
  });
  profile = resolveProfile(params.current.resolved, params.name);
  return profile;
}
