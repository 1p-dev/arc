/**
 * Core commands survive every activating build (plugin-migration chunk 23,
 * ruling R1).
 *
 * An activating registerCandidates pass clears the process-wide command table
 * and lets plugins re-register theirs; the loader then replays the core list
 * AFTER them at activation. Pinned: the replay across two activating builds,
 * the after-the-registry ordering (a plugin-registered copy of the same name
 * wins for as long as it exists -- the migration-window rule), and the
 * takeover once the plugin copy is gone.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPluginCommands, pluginCommands } from "./command-registry-state.js";
import { clearCoreCommandsForTest, CORE_HOOK_PLUGIN_ID, registerCoreCommand } from "./core-registrations.js";
import { resetGlobalHookRunner } from "./hook-runner-global.js";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import { resetPluginRuntimeStateForTest } from "./runtime.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };

let root: string;
const previousBundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;

function writeCommandPlugin(dir: string, id: string, commandName: string): { file: string } {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.cjs`);
  fs.writeFileSync(
    file,
    `module.exports = {
  id: ${JSON.stringify(id)},
  register(api) {
    api.registerCommand({
      name: ${JSON.stringify(commandName)},
      description: "plugin copy",
      handler: async () => ({ text: "plugin" }),
    });
  },
};`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({ id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  return { file };
}

function specFor(name: string): { pluginId: string } | undefined {
  return pluginCommands.get(`/${name}`);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "core-commands-"));
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  clearPluginLoaderCache();
  clearPluginCommands();
  clearCoreCommandsForTest();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
});

afterEach(() => {
  clearPluginLoaderCache();
  clearPluginCommands();
  clearCoreCommandsForTest();
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  if (previousBundledDir === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("core commands across activating builds", () => {
  it("replays the core command after every activating build", () => {
    registerCoreCommand({
      name: "core-probe",
      description: "core copy",
      handler: async () => ({ text: "core" }),
    });
    expect(specFor("core-probe")?.pluginId).toBe(CORE_HOOK_PLUGIN_ID);

    const { file } = writeCommandPlugin(path.join(root, "plain"), "plain", "unrelated");
    const config = { plugins: { load: { paths: [file] }, allow: ["plain"] } };
    // First activating build clears the table; activation replays the core list.
    loadPlayerOnePlugins({ config });
    expect(specFor("core-probe")?.pluginId).toBe(CORE_HOOK_PLUGIN_ID);
    expect(specFor("unrelated")?.pluginId).toBe("plain");

    // A second generation (the deferred-channel reload's shape) clears again.
    loadPlayerOnePlugins({ config, preferSetupRuntimeForChannelPlugins: true });
    expect(specFor("core-probe")?.pluginId).toBe(CORE_HOOK_PLUGIN_ID);
  });

  it("yields to a live plugin-registered copy of the same name, then takes over", () => {
    // The migration-window rule: core is appended AFTER the registry entries,
    // so a plugin still registering the name wins exactly as it did before
    // its cutover.
    const { file } = writeCommandPlugin(path.join(root, "owner"), "owner", "shared-name");
    const config = { plugins: { load: { paths: [file] }, allow: ["owner"] } };
    registerCoreCommand({
      name: "shared-name",
      description: "core copy",
      handler: async () => ({ text: "core" }),
    });

    loadPlayerOnePlugins({ config });
    expect(specFor("shared-name")?.pluginId).toBe("owner");

    // The plugin's copy retires (a new generation without that plugin):
    // the replay installs the core copy.
    const without = { plugins: { load: { paths: [] as string[] }, allow: [] as string[] } };
    loadPlayerOnePlugins({ config: without, cache: false });
    expect(specFor("shared-name")?.pluginId).toBe(CORE_HOOK_PLUGIN_ID);
  });
});
