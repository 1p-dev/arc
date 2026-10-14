import type { PlayerOneConfig } from "../config/config.js";
import { isTruthyEnvValue } from "../infra/env.js";

export type BrowserControlServer = {
  stop: () => Promise<void>;
  /**
   * Applies a browser config change in place, keeping running browsers.
   * Resolves false when only a restart will do (#853).
   */
  reload?: (cfg: PlayerOneConfig) => Promise<boolean>;
};

/**
 * What a `browser.*` hot reload does to browser control (#853). In place when
 * the running server can take the change, which keeps every managed browser
 * running; a stop and start only when it cannot (disabled, moved, or not
 * running). The stop is what closed a browser a tool call was still using.
 */
export async function reloadBrowserControl(params: {
  current: BrowserControlServer | null;
  nextConfig: PlayerOneConfig;
  start: () => Promise<BrowserControlServer | null>;
}): Promise<BrowserControlServer | null> {
  const { current } = params;
  if (current?.reload && (await current.reload(params.nextConfig).catch(() => false))) {
    return current;
  }
  if (current) {
    await current.stop().catch(() => {});
  }
  return await params.start();
}

export async function startBrowserControlServerIfEnabled(): Promise<BrowserControlServer | null> {
  if (isTruthyEnvValue(process.env.PLAYER_ONE_SKIP_BROWSER_CONTROL_SERVER)) {
    return null;
  }
  // Lazy import: keeps startup fast, but still bundles for the embedded
  // runtime (bun --compile) via the static specifier path.
  const override = process.env.PLAYER_ONE_BROWSER_CONTROL_MODULE?.trim();
  const mod = override ? await import(override) : await import("../browser/server.js");
  const start =
    typeof (mod as { startBrowserControlServiceFromConfig?: unknown }).startBrowserControlServiceFromConfig ===
    "function"
      ? (mod as { startBrowserControlServiceFromConfig: () => Promise<unknown> }).startBrowserControlServiceFromConfig
      : (mod as { startBrowserControlServerFromConfig?: () => Promise<unknown> }).startBrowserControlServerFromConfig;
  const stop =
    typeof (mod as { stopBrowserControlService?: unknown }).stopBrowserControlService === "function"
      ? (mod as { stopBrowserControlService: () => Promise<void> }).stopBrowserControlService
      : (mod as { stopBrowserControlServer?: () => Promise<void> }).stopBrowserControlServer;
  const reload =
    typeof (mod as { reloadBrowserControlServerFromConfig?: unknown }).reloadBrowserControlServerFromConfig ===
    "function"
      ? (mod as { reloadBrowserControlServerFromConfig: (cfg: PlayerOneConfig) => Promise<boolean> })
          .reloadBrowserControlServerFromConfig
      : undefined;
  if (!start) {
    return null;
  }
  await start();
  return { stop: stop ?? (async () => {}), ...(reload ? { reload } : {}) };
}
