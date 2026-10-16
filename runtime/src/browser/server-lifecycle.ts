import { resolvePlayerOneManagedBrowserRoots } from "../canon/paths.js";
import { reapOrphanedBrowserProcesses } from "./chrome-mcp-orphans.js";
import { listLiveChromeMcpFootprint } from "./chrome-mcp.js";
import { stopPlayerOneChrome, stopUntrackedPlayerOneChrome } from "./chrome.js";
import { type ResolvedBrowserConfig, resolveProfile } from "./config.js";
import { type BrowserServerState, createBrowserRouteContext, listKnownProfileNames } from "./server-context.js";

export async function ensureExtensionRelayForProfiles(_params: {
  resolved: ResolvedBrowserConfig;
  onWarn: (message: string) => void;
}) {
  // Intentional no-op: the Chrome extension relay path has been removed.
  // runtime-lifecycle still calls this helper, so keep the stub until the next
  // breaking cleanup rather than changing the call graph in a patch release.
}

export async function reapUntrackedBrowserProfiles(params: {
  resolved: ResolvedBrowserConfig;
  onWarn: (message: string) => void;
}) {
  for (const name of Object.keys(params.resolved.profiles)) {
    const profile = resolveProfile(params.resolved, name);
    if (!profile) {
      continue;
    }
    try {
      await stopUntrackedPlayerOneChrome(params.resolved, profile);
    } catch (err) {
      params.onWarn(`Player One browser recovery failed for profile "${name}": ${String(err)}`);
    }
  }

  // The loop above cannot reach chrome-mcp profiles: it delegates to
  // stopUntrackedPlayerOneChrome, which returns immediately unless the driver is
  // "player-one", and chrome-mcp profiles are exactly the "existing-session" ones.
  // Their Chromium has therefore never been reaped (#273, #335). Anything of
  // ours still running with no live session behind it is left over from a
  // previous runtime. The live-session guard matters on an in-process runtime
  // restart, where this runs again in a process whose chrome-mcp sessions
  // survived and must not have their browsers shot.
  try {
    const live = listLiveChromeMcpFootprint();
    const result = await reapOrphanedBrowserProcesses({
      managedRoots: resolvePlayerOneManagedBrowserRoots(),
      excludePids: live.pids,
      excludeUserDataDirs: live.userDataDirs,
      onWarn: params.onWarn,
    });
    for (const entry of result.declined) {
      params.onWarn(`Player One browser recovery left pid ${entry.pid} alone: ${entry.reason}.`);
    }
  } catch (err) {
    params.onWarn(`Player One browser orphan recovery failed: ${String(err)}`);
  }
}

export async function stopKnownBrowserProfiles(params: {
  getState: () => BrowserServerState | null;
  onWarn: (message: string) => void;
}) {
  const current = params.getState();
  if (!current) {
    return;
  }
  const ctx = createBrowserRouteContext({
    getState: params.getState,
    refreshConfigFromDisk: true,
  });
  try {
    for (const name of listKnownProfileNames(current)) {
      try {
        const runtime = current.profiles.get(name);
        if (runtime?.running) {
          await stopPlayerOneChrome(runtime.running);
          runtime.running = null;
          continue;
        }
        await ctx.forProfile(name).stopRunningBrowser();
      } catch (err) {
        params.onWarn(`Player One browser stop failed for profile "${name}": ${String(err)}`);
      }
    }
  } catch (err) {
    params.onWarn(`Player One browser stop failed: ${String(err)}`);
  }
}
