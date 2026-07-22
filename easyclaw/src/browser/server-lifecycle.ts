import { stopOpenClawChrome, stopUntrackedOpenClawChrome } from "./chrome.js";
import { type ResolvedBrowserConfig, resolveProfile } from "./config.js";
import {
  type BrowserServerState,
  createBrowserRouteContext,
  listKnownProfileNames,
} from "./server-context.js";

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
      await stopUntrackedOpenClawChrome(params.resolved, profile);
    } catch (err) {
      params.onWarn(`openclaw browser recovery failed for profile "${name}": ${String(err)}`);
    }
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
          await stopOpenClawChrome(runtime.running);
          runtime.running = null;
          continue;
        }
        await ctx.forProfile(name).stopRunningBrowser();
      } catch (err) {
        params.onWarn(`openclaw browser stop failed for profile "${name}": ${String(err)}`);
      }
    }
  } catch (err) {
    params.onWarn(`openclaw browser stop failed: ${String(err)}`);
  }
}
