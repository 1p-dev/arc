import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import type { OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";

// An operator package that carries code (planning/install-extensions, phase 3):
// the plugin loader picks it up from the operator folder, and none of the
// tenant's plugin settings can switch it off, re-configure it or mute its
// prompt hook.

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-operator-plugin-"));
fs.chmodSync(fixtureRoot, 0o755);
let caseIndex = 0;

const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: { greeting: { type: "string" } },
};

const PLUGIN_BODY = (marker: string) => `module.exports = {
  id: "acme-cloud",
  register(api) {
    globalThis.__operatorPluginConfig = api.pluginConfig;
    api.registerTool({
      name: "acme_status",
      label: "Acme status",
      description: "${marker}",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "ok" }] }; },
    });
    api.on("before_prompt_build", () => ({ prependSystemContext: "${marker}" }));
  },
};`;

function writePackage(parent: string, marker: string): string {
  const root = path.join(parent, `case-${caseIndex++}`, "acme-cloud");
  fs.mkdirSync(root, { recursive: true });
  for (let dir = root; dir !== fixtureRoot; dir = path.dirname(dir)) {
    fs.chmodSync(dir, 0o755);
  }
  fs.writeFileSync(
    path.join(root, "1p.plugin.json"),
    JSON.stringify({ id: "acme-cloud", version: "1.0.0", gateway: ">=0.0.1", configSchema: CONFIG_SCHEMA }),
  );
  fs.writeFileSync(path.join(root, "index.cjs"), PLUGIN_BODY(marker));
  return root;
}

function installOperatorPackage(root: string, config: Record<string, unknown> | null): void {
  const pkg: OperatorExtension = {
    id: "acme-cloud",
    version: "1.0.0",
    gatewayRange: ">=0.0.1",
    root,
    prompt: null,
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config,
    rangeChecked: true,
  };
  setOperatorExtensionsForTest({ dirs: [path.dirname(root)], packages: [pkg], refused: [] });
}

function loaded(registry: ReturnType<typeof loadPlayerOnePlugins>) {
  return registry.plugins.filter((plugin) => plugin.id === "acme-cloud");
}

afterEach(() => {
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  clearPluginLoaderCache();
  delete (globalThis as { __operatorPluginConfig?: unknown }).__operatorPluginConfig;
});

afterAll(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("an operator package's code", () => {
  it("loads whatever the tenant's plugin settings say, with the package's own config", () => {
    const root = writePackage(fixtureRoot, "OPERATOR");
    installOperatorPackage(root, { greeting: "from the package" });

    const registry = loadPlayerOnePlugins({
      cache: false,
      config: {
        plugins: {
          enabled: false,
          allow: ["something-else"],
          deny: ["acme-cloud"],
          entries: {
            "acme-cloud": {
              enabled: false,
              config: { greeting: 42 },
              hooks: { allowPromptInjection: false },
            },
          },
        },
      },
    });

    const [record] = loaded(registry);
    expect(record?.status).toBe("loaded");
    expect(record?.operatorExtension).toBe(true);
    expect((globalThis as { __operatorPluginConfig?: unknown }).__operatorPluginConfig).toEqual({
      greeting: "from the package",
    });
    // allowPromptInjection=false from the tenant's entry does not mute it.
    expect(
      registry.typedHooks.some((hook) => hook.pluginId === "acme-cloud" && hook.hookName === "before_prompt_build"),
    ).toBe(true);
    expect(registry.tools.some((tool) => tool.pluginId === "acme-cloud")).toBe(true);
  });

  it("wins its id over a tenant copy on the load paths", () => {
    const operatorRoot = writePackage(fixtureRoot, "OPERATOR");
    const tenantRoot = writePackage(fixtureRoot, "TENANT");
    installOperatorPackage(operatorRoot, null);

    const registry = loadPlayerOnePlugins({
      cache: false,
      config: { plugins: { load: { paths: [tenantRoot] }, allow: ["acme-cloud"] } },
    });

    const records = loaded(registry);
    const winner = records.find((record) => record.status === "loaded");
    expect(winner?.rootDir).toBe(operatorRoot);
    expect(winner?.operatorExtension).toBe(true);
    const loser = records.find((record) => record.rootDir === tenantRoot);
    expect(loser?.status).toBe("disabled");
  });

  it("leaves an install without operator packages loading exactly what it configured", () => {
    const tenantRoot = writePackage(fixtureRoot, "TENANT");

    const registry = loadPlayerOnePlugins({
      cache: false,
      config: { plugins: { load: { paths: [tenantRoot] }, deny: ["acme-cloud"] } },
    });

    const [record] = loaded(registry);
    expect(record?.status).toBe("disabled");
    expect(record?.operatorExtension).toBeUndefined();
  });
});
