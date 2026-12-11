/**
 * Pre-register bundled provider extension modules imported through Vitest so
 * `loadPlayerOnePlugins` does not hand their `.ts` entrypoints to jiti.
 *
 * Under Vitest, synchronous jiti transpilation of bundled extensions takes
 * 40-65+ s on one core without yielding to libuv's poll phase, which starves
 * Vitest 3's 60 s `onTaskUpdate` worker RPC timer and fails the run at teardown
 * even when every test passes (T-1204). Registering the Vitest-compiled modules
 * via `registerVitestBundledPluginModules` keeps the real loader, discovery,
 * manifest and hook dispatch path intact while avoiding jiti, and survives
 * `vi.resetModules()` because the registry is stored on `globalThis`.
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";
import {
  clearVitestBundledPluginModules,
  registerVitestBundledPluginModules,
} from "../../runtime/src/plugins/vitest-source-plugin-load.js";

const BUNDLED_PLUGIN_LOADERS = {
  anthropic: () => import("../../runtime/extensions/anthropic/index.js"),
  "anthropic-subscription": () => import("../../runtime/extensions/anthropic-subscription/index.js"),
  "openai-codex": () => import("../../runtime/extensions/openai-codex/index.js"),
  xai: () => import("../../runtime/extensions/xai/index.js"),
  "xai-subscription": () => import("../../runtime/extensions/xai-subscription/index.js"),
} as const;

export type PlatformTestBundledPluginId = keyof typeof BUNDLED_PLUGIN_LOADERS;

export function useVitestBundledPlugins(ids: readonly PlatformTestBundledPluginId[]): void {
  beforeAll(async () => {
    const entries = await Promise.all(
      ids.map(async (id) => ({
        source: fileURLToPath(new URL(`../../runtime/extensions/${id}/index.ts`, import.meta.url)),
        module: await BUNDLED_PLUGIN_LOADERS[id](),
      })),
    );
    registerVitestBundledPluginModules(entries);
  });

  afterAll(() => {
    clearVitestBundledPluginModules();
  });
}
