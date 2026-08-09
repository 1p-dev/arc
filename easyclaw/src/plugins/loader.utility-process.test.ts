import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { clearPluginLoaderCache, loadOpenClawPlugins } from "./loader.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const previousBundledDir = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-utility-loader-"));
let fixtureIndex = 0;

type TempPlugin = { id: string; file: string };

function writePlugin(params: { id: string; body: string }): TempPlugin {
  const dir = path.join(fixtureRoot, `case-${fixtureIndex++}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${params.id}.cjs`);
  fs.writeFileSync(file, params.body, "utf8");
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id: params.id, configSchema: EMPTY_PLUGIN_SCHEMA }),
    "utf8",
  );
  return { id: params.id, file };
}

function loadRegistry(
  plugins: TempPlugin[],
  options: { onlyPluginIds?: string[]; throwOnLoadError?: boolean } = {},
) {
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  return loadOpenClawPlugins({
    cache: false,
    onlyPluginIds: options.onlyPluginIds,
    throwOnLoadError: options.throwOnLoadError,
    config: {
      plugins: {
        load: { paths: plugins.map((plugin) => plugin.file) },
        allow: plugins.map((plugin) => plugin.id),
      },
    },
  });
}

afterEach(() => {
  clearPluginLoaderCache();
});

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  if (previousBundledDir === undefined) {
    delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = previousBundledDir;
  }
});

describe("utility-process plugin loading", () => {
  it("keeps sibling CLI registrars when an unowned plugin returns early", () => {
    const gatewayOnly = writePlugin({
      id: "gateway-only",
      body: `module.exports = { id: "gateway-only", register(api) {
  if (api.runtime.process?.isGateway !== true) return;
  api.registerCli(() => {}, { commands: ["gateway-only-command"] });
} };`,
    });
    const cliPlugin = writePlugin({
      id: "cli-plugin",
      body: `module.exports = { id: "cli-plugin", register(api) {
  api.registerCli(() => {}, { commands: ["other"] });
} };`,
    });

    const registry = loadRegistry([gatewayOnly, cliPlugin]);

    expect(registry.cliRegistrars.map((entry) => entry.pluginId)).toEqual(["cli-plugin"]);
    expect(registry.cliRegistrars[0]?.commands).toEqual(["other"]);
  });

  it("keeps healthy CLI registrars when a sibling plugin fails in tolerant mode", () => {
    const broken = writePlugin({
      id: "broken-plugin",
      body: `module.exports = { id: "broken-plugin", register() {
  throw new Error("broken on purpose");
} };`,
    });
    const cliPlugin = writePlugin({
      id: "healthy-cli-plugin",
      body: `module.exports = { id: "healthy-cli-plugin", register(api) {
  api.registerCli(() => {}, { commands: ["healthy"] });
} };`,
    });

    const registry = loadRegistry([broken, cliPlugin], { throwOnLoadError: false });

    expect(registry.plugins.find((entry) => entry.id === "broken-plugin")?.status).toBe("error");
    expect(registry.cliRegistrars.map((entry) => entry.pluginId)).toEqual(["healthy-cli-plugin"]);
  });

  it("does not import plugins outside the requested channel scope", () => {
    const selected = writePlugin({
      id: "selected-channel",
      body: `module.exports = { id: "selected-channel", register() {} };`,
    });
    const skippedMarker = path.join(fixtureRoot, "skipped-loaded.txt");
    const skipped = writePlugin({
      id: "skipped-channel",
      body: `require("node:fs").writeFileSync(${JSON.stringify(skippedMarker)}, "loaded");
module.exports = { id: "skipped-channel", register() {} };`,
    });

    const registry = loadRegistry([selected, skipped], {
      onlyPluginIds: ["selected-channel"],
    });

    expect(registry.plugins.map((entry) => entry.id)).toContain("selected-channel");
    expect(registry.plugins.map((entry) => entry.id)).not.toContain("skipped-channel");
    expect(fs.existsSync(skippedMarker)).toBe(false);
  });
});
