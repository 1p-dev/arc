import type { Server } from "node:http";
import express from "express";
import { type PlayerOneConfig, loadConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveBrowserConfig } from "./config.js";
import { ensureBrowserControlAuth, resolveBrowserControlAuth } from "./control-auth.js";
import { getBrowserControlState, stopBrowserControlService } from "./control-service.js";
import { reloadResolvedBrowserConfig } from "./resolved-config-refresh.js";
import { registerBrowserRoutes } from "./routes/index.js";
import type { BrowserRouteRegistrar } from "./routes/types.js";
import { createBrowserRuntimeState, stopBrowserRuntime } from "./runtime-lifecycle.js";
import { type BrowserServerState, createBrowserRouteContext } from "./server-context.js";
import { installBrowserAuthMiddleware, installBrowserCommonMiddleware } from "./server-middleware.js";

let state: BrowserServerState | null = null;
const log = createSubsystemLogger("browser");
const logServer = log.child("server");

export async function startBrowserControlServerFromConfig(): Promise<BrowserServerState | null> {
  if (state) {
    return state;
  }

  const cfg = loadConfig();
  const resolved = resolveBrowserConfig(cfg.browser, cfg);
  if (!resolved.enabled) {
    return null;
  }

  let browserAuth = resolveBrowserControlAuth(cfg);
  let browserAuthBootstrapFailed = false;
  try {
    const ensured = await ensureBrowserControlAuth({ cfg });
    browserAuth = ensured.auth;
    if (ensured.generatedToken) {
      logServer.info("No browser auth configured; generated gateway.auth.token automatically.");
    }
  } catch (err) {
    logServer.warn(`failed to auto-configure browser auth: ${String(err)}`);
    browserAuthBootstrapFailed = true;
  }

  // Fail closed: if auth bootstrap failed and no explicit auth is available,
  // do not start the browser control HTTP server.
  if (browserAuthBootstrapFailed && !browserAuth.token && !browserAuth.password) {
    logServer.error(
      "browser control startup aborted: authentication bootstrap failed and no fallback auth is configured.",
    );
    return null;
  }

  const app = express();
  installBrowserCommonMiddleware(app);
  installBrowserAuthMiddleware(app, browserAuth);

  const ctx = createBrowserRouteContext({
    getState: () => state,
    refreshConfigFromDisk: true,
  });
  registerBrowserRoutes(app as unknown as BrowserRouteRegistrar, ctx);

  const port = resolved.controlPort;
  const server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(port, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  }).catch((err) => {
    logServer.error(`Player One browser server failed to bind 127.0.0.1:${port}: ${String(err)}`);
    return null;
  });

  if (!server) {
    return null;
  }

  state = await createBrowserRuntimeState({
    server,
    port,
    resolved,
    onWarn: (message) => logServer.warn(message),
  });

  const authMode = browserAuth.token ? "token" : browserAuth.password ? "password" : "off";
  logServer.info(`Browser control listening on http://127.0.0.1:${port}/ (auth=${authMode})`);
  return state;
}

/**
 * Applies a `browser.*` config change without restarting browser control
 * (#853). A restart stopped every managed browser, including ones a tool call
 * was using mid-task. In place, both runtime states (this HTTP server's and the
 * in-process one the browser tool uses) take the new config, running browsers
 * keep running, and a profile whose own launch settings changed relaunches on
 * its next call. Returns false when only a restart will do: browser control is
 * not running here, has been disabled, or its port moved.
 */
export async function reloadBrowserControlServerFromConfig(cfg?: PlayerOneConfig): Promise<boolean> {
  const current = state;
  if (!current) {
    return false;
  }
  const nextConfig = cfg ?? loadConfig();
  const resolved = resolveBrowserConfig(nextConfig.browser, nextConfig);
  if (!resolved.enabled || resolved.controlPort !== current.port) {
    return false;
  }
  reloadResolvedBrowserConfig(current, resolved);
  const service = getBrowserControlState();
  if (service && service !== current) {
    reloadResolvedBrowserConfig(service, resolved);
  }
  logServer.info("browser config reloaded in place; running browsers kept");
  return true;
}

export async function stopBrowserControlServer(): Promise<void> {
  const current = state;
  // Mirror reloadBrowserControlServerFromConfig(): stop the in-process control
  // service first so browsers launched via the browser tool / gateway RPCs are
  // closed through their own RunningChrome handle (marking stop-requested for
  // expected=true) instead of falling through to untracked CDP teardown.
  if (getBrowserControlState()) {
    try {
      await stopBrowserControlService();
    } catch (err) {
      logServer.warn(`Player One browser control service stop failed: ${String(err)}`);
    }
  }
  await stopBrowserRuntime({
    current,
    getState: () => state,
    clearState: () => {
      state = null;
    },
    closeServer: true,
    onWarn: (message) => logServer.warn(message),
  });
}
