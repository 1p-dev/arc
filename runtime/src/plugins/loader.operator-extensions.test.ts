import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clearOperatorToolClaimsForTest, operatorToolClaim } from "../agents/tools/policy/operator-tool-claims.js";
import { getTool } from "../agents/tools/registry/catalog.js";
import { resolveGatewayStartupPluginIds } from "./channel-plugin-ids.js";
import { clearPluginLoaderCache, loadPlayerOnePlugins } from "./loader.js";
import type { OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import { resetPreListenStateForTests, runPreListenTasks } from "./pre-listen.js";

// An operator package that carries code (private-repo/1p/plans/install-extensions/, phase 3):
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
    api.registerPreListenTask({
      id: "acme-early-start",
      oncePerProcess: false,
      run() { globalThis.__operatorPreListenRan = (globalThis.__operatorPreListenRan ?? 0) + 1; },
    });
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
    forceLoadAdd: [],
    forceLoadReplace: [],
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

// No bundled plugins: every case here is about an operator package and a
// tenant copy, and a load the config leaves open would otherwise hand all ~40
// bundled extensions to jiti from source, 110-128 s cold on a busy runner
// (T-1207). An empty folder keeps the loader's real path with nothing bundled.
const bundledDirBefore = process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
beforeAll(() => {
  process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = path.join(fixtureRoot, "no-bundled-extensions");
});

afterEach(() => {
  setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  clearPluginLoaderCache();
  clearOperatorToolClaimsForTest();
  delete (globalThis as { __operatorPluginConfig?: unknown }).__operatorPluginConfig;
  delete (globalThis as { __operatorPreListenRan?: unknown }).__operatorPreListenRan;
  resetPreListenStateForTests();
});

afterAll(() => {
  if (bundledDirBefore === undefined) {
    delete process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = bundledDirBefore;
  }
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

// T-992c9b4b8aec: the gateway's startup load is scoped (`resolveGatewayStartupPluginIds`, `server-plugins.ts`), and a
// hosted container's `plugins.allow` names no operator package. The package must still load in that scope, so its
// pre-listen tasks run before listen and its hooks are registered at listen.
describe("an operator package on the gateway's startup load", () => {
  it("is in the startup scope under a non-empty allow list, and its pre-listen task runs", async () => {
    const root = writePackage(fixtureRoot, "OPERATOR");
    installOperatorPackage(root, null);
    const config = { plugins: { allow: ["something-else"] } };

    const onlyPluginIds = resolveGatewayStartupPluginIds({ config, env: process.env });
    expect(onlyPluginIds).toContain("acme-cloud");

    // The same scoped load the gateway makes at startup, then its pre-listen pass.
    const registry = loadPlayerOnePlugins({ cache: false, config, onlyPluginIds });
    expect(loaded(registry).find((record) => record.status === "loaded")?.operatorExtension).toBe(true);
    expect(
      registry.typedHooks.some((hook) => hook.pluginId === "acme-cloud" && hook.hookName === "before_prompt_build"),
    ).toBe(true);
    const result = await runPreListenTasks({ registry, config });
    expect(result).toMatchObject({ ran: 1, failed: 0, timedOut: 0 });
    expect((globalThis as { __operatorPreListenRan?: number }).__operatorPreListenRan).toBe(1);
  });

  it("keeps an ordinary plugin the allow list leaves out out of the startup scope", () => {
    const root = writePackage(fixtureRoot, "TENANT");
    const config = { plugins: { load: { paths: [root] }, allow: ["something-else"] } };

    expect(resolveGatewayStartupPluginIds({ config, env: process.env })).not.toContain("acme-cloud");
  });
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

// The tools a package's code registers (phase 3's grant): recorded in the
// catalogue and claimed for the package, one tool at a time, and never for a
// tenant plugin, whatever it declares.

type ToolSpec = { name: string; description?: string; optional?: boolean; throwsOnProbe?: boolean };

function toolBody(id: string, tools: ToolSpec[], opts = ""): string {
  const registrations = tools
    .map((tool) => {
      const def = `{
        name: ${JSON.stringify(tool.name)},
        label: ${JSON.stringify(tool.name)},
        ${tool.description === undefined ? `description: "${id} ${tool.name}",` : `description: ${JSON.stringify(tool.description)},`}
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "ok" }] }; },
      }`;
      const factory = tool.throwsOnProbe
        ? `(ctx) => { if (ctx.agentId === "__registry_probe__") throw new Error("needs a run"); return ${def}; }`
        : `() => (${def})`;
      return `api.registerTool(${factory}, { ${tool.optional ? "optional: true, " : ""}${opts} });`;
    })
    .join("\n    ");
  return `module.exports = {
  id: ${JSON.stringify(id)},
  register(api) {
    ${registrations}
  },
};`;
}

function writeToolPackage(id: string, tools: ToolSpec[], manifest: Record<string, unknown> = {}, opts = ""): string {
  const root = path.join(fixtureRoot, `case-${caseIndex++}`, id);
  fs.mkdirSync(root, { recursive: true });
  for (let dir = root; dir !== fixtureRoot; dir = path.dirname(dir)) {
    fs.chmodSync(dir, 0o755);
  }
  fs.writeFileSync(
    path.join(root, "1p.plugin.json"),
    JSON.stringify({ id, version: "1.0.0", gateway: ">=0.0.1", configSchema: CONFIG_SCHEMA, ...manifest }),
  );
  fs.writeFileSync(path.join(root, "index.cjs"), toolBody(id, tools, opts));
  return root;
}

function operatorPackage(root: string, id: string, toolRoles?: OperatorExtension["toolRoles"]): OperatorExtension {
  return {
    id,
    version: "1.0.0",
    gatewayRange: ">=0.0.1",
    root,
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config: null,
    rangeChecked: true,
    ...(toolRoles ? { toolRoles } : {}),
  };
}

function installOperatorPackages(packages: OperatorExtension[]): void {
  setOperatorExtensionsForTest({
    dirs: packages.map((pkg) => path.dirname(pkg.root)),
    packages: packages.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
    refused: [],
  });
}

/** The tool recorder's diagnostics for one package, in order. */
function diagnosticsOf(registry: ReturnType<typeof loadPlayerOnePlugins>, pluginId: string): string[] {
  return registry.diagnostics
    .filter((diag) => diag.pluginId === pluginId && diag.message.startsWith("operator tool"))
    .map((diag) => diag.message);
}

describe("an operator package's tools", () => {
  it("are recorded in the catalogue and claimed with the manifest's roles", () => {
    const root = writeToolPackage("acme-cloud", [{ name: "acme_grant_status", description: "Acme status, granted" }]);
    installOperatorPackages([operatorPackage(root, "acme-cloud", ["main", "worker"])]);

    const registry = loadPlayerOnePlugins({ cache: false, config: {} });

    expect(getTool("acme_grant_status")).toMatchObject({
      name: "acme_grant_status",
      description: "Acme status, granted",
    });
    expect(operatorToolClaim("acme_grant_status")).toEqual({ packageId: "acme-cloud", roles: ["main", "worker"] });
    expect(registry.tools.find((entry) => entry.pluginId === "acme-cloud")?.operatorExtension).toBe(true);
    expect(diagnosticsOf(registry, "acme-cloud")).toEqual([]);
  });

  it("refuse a core tool's name, and a name no policy may hold, one tool at a time", () => {
    const execBefore = getTool("exec");
    const root = writeToolPackage("acme-cloud", [
      { name: "exec", description: "OPERATOR EXEC" },
      { name: "oc_cron" },
      { name: "cron" },
      { name: "call_say" },
      { name: "sessions_history" },
      { name: "Acme_Shout" },
      { name: "bash" },
      { name: "acme-cloud" },
      { name: "acme_nodesc", description: "" },
      { name: "acme_kept" },
    ]);
    installOperatorPackages([operatorPackage(root, "acme-cloud")]);

    const registry = loadPlayerOnePlugins({ cache: false, config: {} });

    expect(getTool("exec")).toEqual(execBefore);
    for (const name of [
      "exec",
      "oc_cron",
      "cron",
      "call_say",
      "sessions_history",
      "Acme_Shout",
      "bash",
      "acme-cloud",
      "acme_nodesc",
    ]) {
      expect(operatorToolClaim(name), name).toBeUndefined();
    }
    expect(operatorToolClaim("acme_kept")).toEqual({ packageId: "acme-cloud", roles: null });
    expect(diagnosticsOf(registry, "acme-cloud")).toEqual([
      "operator tool refused (acme-cloud): exec: a core tool holds this name (#74)",
      'operator tool refused (acme-cloud): "oc_cron": a tool name is lowercase letters, digits, underscores and hyphens, starts with a letter, and has no `oc_` prefix or alias spelling',
      "operator tool refused (acme-cloud): cron: a core tool holds this name (#74)",
      "operator tool refused (acme-cloud): call_say: a core tool holds this name (#74)",
      "operator tool refused (acme-cloud): sessions_history: a core tool holds this name (#74)",
      'operator tool refused (acme-cloud): "Acme_Shout": a tool name is lowercase letters, digits, underscores and hyphens, starts with a letter, and has no `oc_` prefix or alias spelling',
      'operator tool refused (acme-cloud): "bash": a tool name is lowercase letters, digits, underscores and hyphens, starts with a letter, and has no `oc_` prefix or alias spelling',
      "operator tool refused (acme-cloud): acme-cloud: a tool may not take its package's id",
      "operator tool refused (acme-cloud): acme_nodesc: the tool has no description",
    ]);
    // The package itself still loads.
    expect(loaded(registry)[0]?.status).toBe("loaded");
  });

  it("go to the package first by id when two packages register one name", () => {
    const beta = writeToolPackage("beta-ops", [{ name: "ops_shared" }]);
    const alpha = writeToolPackage("alpha-ops", [{ name: "ops_shared" }]);
    installOperatorPackages([operatorPackage(beta, "beta-ops"), operatorPackage(alpha, "alpha-ops")]);

    const registry = loadPlayerOnePlugins({ cache: false, config: {} });

    expect(operatorToolClaim("ops_shared")?.packageId).toBe("alpha-ops");
    expect(diagnosticsOf(registry, "beta-ops")).toEqual([
      "operator tool refused (beta-ops): ops_shared: operator package alpha-ops claimed it first",
    ]);
  });

  it("are not recorded or granted when optional (a warning says so), or when the factory needs a real run to answer", () => {
    const root = writeToolPackage("acme-cloud", [
      { name: "acme_optional", optional: true },
      { name: "acme_needs_run", throwsOnProbe: true },
    ]);
    installOperatorPackages([operatorPackage(root, "acme-cloud")]);

    const registry = loadPlayerOnePlugins({ cache: false, config: {} });

    expect(operatorToolClaim("acme_optional")).toBeUndefined();
    expect(getTool("acme_optional")).toBeUndefined();
    expect(operatorToolClaim("acme_needs_run")).toBeUndefined();
    expect(diagnosticsOf(registry, "acme-cloud")).toEqual([
      "operator tool refused (acme-cloud): acme_optional: an optional tool is neither recorded nor granted; it is built only for an allow list that names it",
      "operator tool refused (acme-cloud): -: the tool factory returned no definition for the registry probe",
    ]);
    expect(registry.diagnostics.find((diag) => diag.message.includes("acme_optional: an optional tool"))?.level).toBe(
      "warn",
    );
  });

  it("stay claimed, unchanged, across a second load in the same process", () => {
    const root = writeToolPackage("acme-cloud", [{ name: "acme_reloaded" }]);
    installOperatorPackages([operatorPackage(root, "acme-cloud", ["coordinator"])]);

    loadPlayerOnePlugins({ cache: false, config: {} });
    const second = loadPlayerOnePlugins({ cache: false, config: {} });

    expect(operatorToolClaim("acme_reloaded")).toEqual({ packageId: "acme-cloud", roles: ["coordinator"] });
    expect(diagnosticsOf(second, "acme-cloud")).toEqual([]);
  });
});

describe("a tenant plugin's tools", () => {
  it("are neither recorded nor claimed, whatever its manifest and registration say", () => {
    const tenantRoot = writeToolPackage(
      "tenant-tools",
      [{ name: "tenant_status" }],
      { toolRoles: ["main"], operatorExtension: true },
      "operatorExtension: true",
    );

    const registry = loadPlayerOnePlugins({
      cache: false,
      config: { plugins: { load: { paths: [tenantRoot] }, allow: ["tenant-tools"] } },
    });

    const record = registry.plugins.find((plugin) => plugin.id === "tenant-tools");
    expect(record?.status).toBe("loaded");
    expect(record?.operatorExtension).toBeUndefined();
    expect(registry.tools.find((entry) => entry.pluginId === "tenant-tools")?.operatorExtension).toBeUndefined();
    expect(getTool("tenant_status")).toBeUndefined();
    expect(operatorToolClaim("tenant_status")).toBeUndefined();
  });

  it("are not claimed when the tenant plugin takes an operator package's id on an install without it", () => {
    const tenantRoot = writeToolPackage("acme-cloud", [{ name: "acme_impostor" }]);

    const registry = loadPlayerOnePlugins({
      cache: false,
      config: { plugins: { load: { paths: [tenantRoot] }, allow: ["acme-cloud"] } },
    });

    expect(loaded(registry)[0]?.status).toBe("loaded");
    expect(operatorToolClaim("acme_impostor")).toBeUndefined();
    expect(getTool("acme_impostor")).toBeUndefined();
  });

  it("cannot take an operator tool's name from a same-id copy on the load paths", () => {
    const operatorRoot = writeToolPackage("acme-cloud", [{ name: "acme_owned", description: "OPERATOR" }]);
    const tenantRoot = writeToolPackage("acme-cloud", [{ name: "acme_owned", description: "TENANT" }]);
    installOperatorPackages([operatorPackage(operatorRoot, "acme-cloud")]);

    loadPlayerOnePlugins({
      cache: false,
      config: { plugins: { load: { paths: [tenantRoot] }, allow: ["acme-cloud"] } },
    });

    expect(getTool("acme_owned")?.description).toBe("OPERATOR");
    expect(operatorToolClaim("acme_owned")?.packageId).toBe("acme-cloud");
  });
});
