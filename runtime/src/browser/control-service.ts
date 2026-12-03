import { loadConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveBrowserConfig } from "./config.js";
import { ensureBrowserControlAuth } from "./control-auth.js";
import { createBrowserRuntimeState, stopBrowserRuntime } from "./runtime-lifecycle.js";
import { type BrowserServerState, createBrowserRouteContext } from "./server-context.js";

let state: BrowserServerState | null = null;
// The start in flight, so concurrent first callers share one start instead of
// each building a runtime state, and each state's startup reaper, of its own.
let starting: Promise<BrowserServerState | null> | null = null;
// The stop in flight, so server-close.ts and stopBrowserControlServer() running
// alongside each other share one teardown instead of starting a second stop.
let stopping: Promise<void> | null = null;
const log = createSubsystemLogger("browser");
const logService = log.child("service");

export function getBrowserControlState(): BrowserServerState | null {
  return state;
}

export function createBrowserControlContext() {
  return createBrowserRouteContext({
    getState: () => state,
    refreshConfigFromDisk: true,
  });
}

export async function startBrowserControlServiceFromConfig(): Promise<BrowserServerState | null> {
  if (state) {
    return state;
  }
  // Two first callers each ran createBrowserRuntimeState: two startup reapers,
  // two sweepers, and the later state replaced the earlier one, dropping any
  // browser handle recorded in it (#847).
  starting ??= startBrowserControlService().finally(() => {
    starting = null;
  });
  return await starting;
}

async function startBrowserControlService(): Promise<BrowserServerState | null> {
  const cfg = loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  if (!resolved.enabled) {
    return null;
  }
  try {
    const ensured = await ensureBrowserControlAuth({ cfg });
    if (ensured.generatedToken) {
      logService.info("No browser auth configured; generated gateway.auth.token automatically.");
    }
  } catch (err) {
    logService.warn(`failed to auto-configure browser auth: ${String(err)}`);
  }

  state = await createBrowserRuntimeState({
    server: null,
    port: resolved.controlPort,
    resolved,
    onWarn: (message) => logService.warn(message),
  });

  logService.info(`Browser control service ready (profiles=${Object.keys(resolved.profiles).length})`);
  return state;
}

export async function stopBrowserControlService(): Promise<void> {
  if (stopping) {
    return await stopping;
  }
  const current = state;
  stopping = stopBrowserRuntime({
    current,
    getState: () => state,
    clearState: () => {
      state = null;
    },
    onWarn: (message) => logService.warn(message),
  }).finally(() => {
    stopping = null;
  });
  return await stopping;
}
