import type { Server } from "node:http";
import { startChromeMcpSweeper, type ChromeMcpSweeper } from "./chrome-mcp-sweeper.js";
import { resumeChromeMcpSessions, stopAllChromeMcpSessions } from "./chrome-mcp.js";
import { markManagedBrowserStopRequested } from "./chrome.stop-state.js";
import { isPwAiLoaded } from "./pw-ai-state.js";
import { refreshResolvedBrowserConfigFromDisk } from "./resolved-config-refresh.js";
import { type BrowserServerState, createBrowserRouteContext } from "./server-context.js";
import {
  ensureExtensionRelayForProfiles,
  reapUntrackedBrowserProfiles,
  stopKnownBrowserProfiles,
} from "./server-lifecycle.js";

let activeChromeMcpSweeper: ChromeMcpSweeper | null = null;

export async function createBrowserRuntimeState(params: {
  resolved: BrowserServerState["resolved"];
  port: number;
  server?: Server | null;
  onWarn: (message: string) => void;
}): Promise<BrowserServerState> {
  const state: BrowserServerState = {
    server: params.server ?? null,
    port: params.port,
    resolved: params.resolved,
    profiles: new Map(),
  };

  const previousSweeper = activeChromeMcpSweeper;
  activeChromeMcpSweeper = null;
  try {
    await previousSweeper?.stop();
  } catch (err) {
    params.onWarn(`Player One browser process lifecycle sweep could not stop: ${String(err)}`);
  }

  await ensureExtensionRelayForProfiles({
    resolved: params.resolved,
    onWarn: params.onWarn,
  });
  await reapUntrackedBrowserProfiles({
    resolved: params.resolved,
    onWarn: params.onWarn,
  });
  resumeChromeMcpSessions();

  try {
    // The sweeper owns the managed player-one-driver browsers too (#621): it reads
    // them from this state and stops them through the profile context, so the
    // ownership-verified stop and its guards are the ones every other stop uses.
    const routeContext = createBrowserRouteContext({
      getState: () => state,
      refreshConfigFromDisk: true,
    });
    activeChromeMcpSweeper = startChromeMcpSweeper({
      resolved: params.resolved,
      onWarn: params.onWarn,
      getResolved: () => {
        refreshResolvedBrowserConfigFromDisk({
          current: state,
          refreshConfigFromDisk: true,
          mode: "cached",
        });
        return state.resolved;
      },
      nativeRuntimes: {
        listRuntimes: (nowMs) => routeContext.listNativeRuntimes(nowMs),
        stopRuntime: async (profile, options) =>
          await routeContext.forProfile(profile).stopRunningBrowserIfIdle(options),
      },
    });
  } catch (err) {
    activeChromeMcpSweeper = null;
    params.onWarn(`Player One browser process lifecycle sweep could not start: ${String(err)}`);
  }

  return state;
}

export async function stopBrowserRuntime(params: {
  current: BrowserServerState | null;
  getState: () => BrowserServerState | null;
  clearState: () => void;
  closeServer?: boolean;
  onWarn: (message: string) => void;
}): Promise<void> {
  // Synchronously mark every tracked browser process stop-requested before the
  // first await so a concurrent teardown (e.g. server.ts running alongside
  // control-service.ts) cannot close a tracked browser while it still reads as
  // unexpected=false.
  if (params.current) {
    for (const runtime of params.current.profiles.values()) {
      if (runtime.running?.proc) {
        markManagedBrowserStopRequested(runtime.running.proc);
      }
    }
  }

  const sweeper = activeChromeMcpSweeper;
  activeChromeMcpSweeper = null;
  try {
    await sweeper?.stop();
  } catch (err) {
    params.onWarn(`Player One browser process lifecycle sweep could not stop: ${String(err)}`);
  }

  try {
    await stopAllChromeMcpSessions({ preventNew: true });
  } catch (err) {
    params.onWarn(`Player One browser Chrome MCP stop failed: ${String(err)}`);
  }

  if (!params.current) {
    return;
  }

  await stopKnownBrowserProfiles({
    getState: params.getState,
    onWarn: params.onWarn,
  });

  if (params.closeServer && params.current.server) {
    await new Promise<void>((resolve) => {
      params.current?.server?.close(() => resolve());
    });
  }

  params.clearState();

  if (!isPwAiLoaded()) {
    return;
  }
  try {
    const mod = await import("./pw-ai.js");
    await mod.closePlaywrightBrowserConnection();
  } catch {
    // ignore
  }
}
