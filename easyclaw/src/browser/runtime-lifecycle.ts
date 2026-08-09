import type { Server } from "node:http";
import { startChromeMcpSweeper, type ChromeMcpSweeper } from "./chrome-mcp-sweeper.js";
import { resumeChromeMcpSessions, stopAllChromeMcpSessions } from "./chrome-mcp.js";
import { isPwAiLoaded } from "./pw-ai-state.js";
import type { BrowserServerState } from "./server-context.js";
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
    params.onWarn(`Easy browser process lifecycle sweep could not stop: ${String(err)}`);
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
    activeChromeMcpSweeper = startChromeMcpSweeper({
      resolved: params.resolved,
      onWarn: params.onWarn,
    });
  } catch (err) {
    activeChromeMcpSweeper = null;
    params.onWarn(`Easy browser process lifecycle sweep could not start: ${String(err)}`);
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
  const sweeper = activeChromeMcpSweeper;
  activeChromeMcpSweeper = null;
  try {
    await sweeper?.stop();
  } catch (err) {
    params.onWarn(`Easy browser process lifecycle sweep could not stop: ${String(err)}`);
  }

  try {
    await stopAllChromeMcpSessions({ preventNew: true });
  } catch (err) {
    params.onWarn(`Easy browser Chrome MCP stop failed: ${String(err)}`);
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
