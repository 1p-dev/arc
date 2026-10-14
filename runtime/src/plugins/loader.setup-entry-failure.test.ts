/**
 * A bundled channel outside the built-in catalogue registers at gateway start
 * before its first account (`player-one.startup.registerChannelBeforeConfigured`,
 * eleven channels since 2026-09-04). That registration imports the extension's
 * setup entry. This pins what happens when the import fails, the shape of a
 * runtime dependency missing from a half-staged bare-metal host: the plugin is
 * recorded as status "error" with an error diagnostic, nothing of it reaches
 * the channel tables, and the load returns with every other plugin registered.
 * The gateway boot never passes `throwOnLoadError`, and `CRITICAL_PLUGIN_IDS`
 * is empty, so a customer host with one broken extension still comes up
 * (operator ruling through the coordinator, 2026-09-04).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const MISSING_DEPENDENCY = "@player-one-test/missing-runtime-dependency";

let root: string;
const previousBundledDir = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;

function mkdirReadable(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    fs.chmodSync(dir, 0o755);
  }
}

function writeChannelPluginWithBrokenSetupEntry(dir: string, id: string): string {
  mkdirReadable(dir);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        name: `@player-one/${id}`,
        openclaw: {
          extensions: ["./index.cjs"],
          setupEntry: "./setup-entry.cjs",
          startup: { registerChannelBeforeConfigured: true },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({ id, channels: [id], configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, "index.cjs"),
    `module.exports = { id: ${JSON.stringify(id)}, register() {} };`,
    "utf-8",
  );
  // The setup entry is what an enabled, unconfigured channel loads at boot.
  // Its first line is the missing transport module a bundled extension would
  // resolve from dist/extensions/<id>/node_modules on a fully staged host.
  fs.writeFileSync(
    path.join(dir, "setup-entry.cjs"),
    `require(${JSON.stringify(MISSING_DEPENDENCY)});\nmodule.exports = { plugin: { id: ${JSON.stringify(id)} } };`,
    "utf-8",
  );
  return dir;
}

function writeSidecarPlugin(dir: string, id: string): string {
  mkdirReadable(dir);
  const file = path.join(dir, `${id}.cjs`);
  fs.writeFileSync(file, `module.exports = { id: ${JSON.stringify(id)}, register() {} };`, "utf-8");
  fs.writeFileSync(
    path.join(dir, "1p.plugin.json"),
    JSON.stringify({ id, configSchema: EMPTY_PLUGIN_SCHEMA }, null, 2),
    "utf-8",
  );
  return file;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "loader-setup-entry-failure-"));
  if (process.platform !== "win32") {
    fs.chmodSync(root, 0o755);
  }
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  clearPluginLoaderCache();
});

afterEach(() => {
  clearPluginLoaderCache();
  if (previousBundledDir === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a channel whose setup entry fails to import at startup registration", () => {
  it("is recorded as an error with a diagnostic while the other plugins still load", () => {
    const brokenDir = writeChannelPluginWithBrokenSetupEntry(path.join(root, "broken-channel"), "broken-channel");
    const healthyFile = writeSidecarPlugin(path.join(root, "healthy"), "healthy");

    const registry = loadPlayerOnePlugins({
      cache: false,
      workspaceDir: root,
      config: {
        plugins: {
          load: { paths: [brokenDir, healthyFile] },
          allow: ["broken-channel", "healthy"],
          entries: { "broken-channel": { enabled: true } },
        },
      },
    });

    const broken = registry.plugins.find((entry) => entry.id === "broken-channel");
    expect(broken?.status).toBe("error");
    expect(broken?.error).toContain(MISSING_DEPENDENCY);
    expect(
      registry.diagnostics.some(
        (entry) =>
          entry.level === "error" &&
          entry.pluginId === "broken-channel" &&
          entry.message.startsWith("failed to load plugin: ") &&
          entry.message.includes(MISSING_DEPENDENCY),
      ),
    ).toBe(true);
    expect(registry.channels.some((entry) => entry.plugin.id === "broken-channel")).toBe(false);
    expect(registry.channelSetups).toHaveLength(0);

    expect(registry.plugins.find((entry) => entry.id === "healthy")?.status).toBe("loaded");
  });
});
