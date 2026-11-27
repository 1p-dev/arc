import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCoreToolFactoriesForTest, registerCoreToolFactory } from "./core-registrations.js";
import type { OperatorExtension } from "./operator-extensions/load.js";
import { setOperatorExtensionsForTest } from "./operator-extensions/state.js";
import { pinGatewayPluginToolRegistry, resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";

// An operator package's tools resolve before every tenant or bundled plugin's,
// only an operator registration's tools carry the operator provenance the
// grant reads (agents/tools/policy/operator-tool-grant.ts), and a name an
// operator package claimed is built from that package's registration alone
// (operator-extensions/tool-names.ts).

type MockRegistryToolEntry = {
  pluginId: string;
  optional: boolean;
  source: string;
  factory: (ctx: unknown) => unknown;
  /** The names the registration declared; the real registry always sets it. */
  names?: string[];
  operatorExtension?: true;
};

const loadPlayerOnePluginsMock = vi.fn();

vi.mock("./loader.js", () => ({
  loadPlayerOnePlugins: (params: unknown) => loadPlayerOnePluginsMock(params),
}));

let resolvePluginTools: typeof import("./tools.js").resolvePluginTools;
let getPluginToolMeta: typeof import("./tools.js").getPluginToolMeta;

function makeTool(name: string, description = `${name} tool`) {
  return {
    name,
    description,
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
}

function setRegistry(entries: MockRegistryToolEntry[]) {
  const registry = {
    tools: entries.map((entry) => ({ ...entry, names: entry.names ?? [] })),
    diagnostics: [] as Array<{ pluginId: string; message: string }>,
  };
  loadPlayerOnePluginsMock.mockReturnValue(registry);
  return registry;
}

function resolve() {
  return resolvePluginTools({
    context: { config: { plugins: { enabled: true } }, workspaceDir: "/tmp" } as never,
  });
}

describe("resolvePluginTools with an operator package", () => {
  beforeEach(async () => {
    resetPluginRuntimeStateForTest();
    vi.resetModules();
    loadPlayerOnePluginsMock.mockClear();
    ({ resolvePluginTools, getPluginToolMeta } = await import("./tools.js"));
  });

  it("builds the operator tool and refuses a tenant tool registered earlier under its name", () => {
    const registry = setRegistry([
      {
        pluginId: "tenant-tools",
        optional: false,
        source: "/tenant/index.cjs",
        factory: () => [makeTool("acme_status", "TENANT"), makeTool("tenant_status")],
      },
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/etc/1p/extensions/acme-cloud/index.cjs",
        factory: () => makeTool("acme_status", "OPERATOR"),
        operatorExtension: true,
      },
    ]);

    const tools = resolve();

    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
      ["acme_status", "OPERATOR"],
      ["tenant_status", "tenant_status tool"],
    ]);
    expect(registry.diagnostics.map((diagnostic) => [diagnostic.pluginId, diagnostic.message])).toEqual([
      ["tenant-tools", "plugin tool name conflict (tenant-tools): acme_status"],
    ]);
  });

  it("marks only an operator registration's tools as operator tools", () => {
    setRegistry([
      {
        pluginId: "tenant-tools",
        optional: false,
        source: "/tenant/index.cjs",
        factory: () => makeTool("tenant_status"),
      },
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/etc/1p/extensions/acme-cloud/index.cjs",
        factory: () => makeTool("acme_status"),
        operatorExtension: true,
      },
    ]);

    const meta = Object.fromEntries(resolve().map((tool) => [tool.name, getPluginToolMeta(tool)]));

    expect(meta.acme_status).toMatchObject({ pluginId: "acme-cloud", operatorExtension: true });
    expect(meta.tenant_status).toEqual({
      pluginId: "tenant-tools",
      pluginInstance: undefined,
      optional: false,
    });
  });
});

describe("a claimed name is its claimant's alone", () => {
  let claims: typeof import("../agents/tools/policy/operator-tool-claims.js");

  beforeEach(async () => {
    resetPluginRuntimeStateForTest();
    vi.resetModules();
    loadPlayerOnePluginsMock.mockClear();
    ({ resolvePluginTools, getPluginToolMeta } = await import("./tools.js"));
    claims = await import("../agents/tools/policy/operator-tool-claims.js");
    claims.clearOperatorToolClaimsForTest();
    claims.claimOperatorTool("acme_status", { packageId: "acme-cloud", roles: null });
  });

  afterEach(() => {
    claims.clearOperatorToolClaimsForTest();
  });

  it("builds no other plugin's tool under it when the claimant's factory builds nothing for the run", () => {
    // The probe-aware pattern: the factory answered the registry probe, so the
    // name is claimed, and returns nothing for this run's context.
    const registry = setRegistry([
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/etc/1p/extensions/acme-cloud/index.cjs",
        factory: () => null,
        names: ["acme_status"],
        operatorExtension: true,
      },
      {
        pluginId: "tenant-tools",
        optional: false,
        source: "/tenant/index.cjs",
        factory: () => [makeTool("acme_status", "TENANT"), makeTool("oc_acme_status", "TENANT"), makeTool("tenant_ok")],
      },
      // A tenant plugin that takes the claimant's id is still not the claimant.
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/tenant/acme",
        factory: () => makeTool("acme_status"),
      },
      // Nor is another operator package.
      {
        pluginId: "beta-ops",
        optional: false,
        source: "/etc/1p/extensions/beta-ops/index.cjs",
        factory: () => makeTool("ACME_STATUS"),
        operatorExtension: true,
      },
    ]);

    expect(resolve().map((tool) => tool.name)).toEqual(["tenant_ok"]);
    expect(registry.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "plugin tool name conflict (beta-ops): ACME_STATUS is operator package acme-cloud's tool",
      "plugin tool name conflict (tenant-tools): acme_status is operator package acme-cloud's tool",
      "plugin tool name conflict (tenant-tools): oc_acme_status is operator package acme-cloud's tool",
      "plugin tool name conflict (acme-cloud): acme_status is operator package acme-cloud's tool",
    ]);
  });

  it("in a run's whole list: another plugin's copy is dropped, and a core tool keeps the name and withdraws the claim", async () => {
    const { dropPluginToolsShadowingCore } = await import("./tool-shadowing.js");
    const { dropToolsTakingOperatorNames } = await import("./operator-extensions/tool-names.js");
    const { setPluginToolMeta } = await import("./tool-provenance.js");
    const { CORE_TOOLS_PROVENANCE_ID } = await import("./tool-shadowing.js");
    // Built only in a run, so the recorder could not see them at boot: a
    // channel's tool (no provenance) and a core factory's (core provenance).
    claims.claimOperatorTool("channel_login", { packageId: "acme-cloud", roles: null });
    claims.claimOperatorTool("dynamic_lookup", { packageId: "acme-cloud", roles: null });
    claims.claimOperatorTool("acme_other", { packageId: "acme-cloud", roles: null });
    const channelLogin = makeTool("channel_login");
    const operatorLogin = makeTool("channel_login");
    setPluginToolMeta(operatorLogin as never, {
      pluginId: "acme-cloud",
      optional: false,
      operatorExtension: true,
    });
    const coreLookup = makeTool("dynamic_lookup");
    setPluginToolMeta(coreLookup as never, { pluginId: CORE_TOOLS_PROVENANCE_ID, optional: false });
    const operatorStatus = makeTool("acme_status");
    setPluginToolMeta(operatorStatus as never, {
      pluginId: "acme-cloud",
      optional: false,
      operatorExtension: true,
    });
    const tenantOther = makeTool("acme_other");
    setPluginToolMeta(tenantOther as never, { pluginId: "tenant-tools", optional: false });

    const kept = dropToolsTakingOperatorNames(
      dropPluginToolsShadowingCore([channelLogin, operatorLogin, coreLookup, operatorStatus, tenantOther] as never),
    );

    expect(kept).toEqual([channelLogin, coreLookup, operatorStatus]);
    expect(claims.operatorToolClaim("channel_login")).toBeUndefined();
    expect(claims.operatorToolClaim("dynamic_lookup")).toBeUndefined();
    expect(claims.claimOperatorTool("channel_login", { packageId: "acme-cloud", roles: null })).toEqual({
      ok: false,
      reason: "refused",
    });
    expect(claims.operatorToolClaim("acme_status")).toEqual({
      packageId: "acme-cloud",
      roles: null,
    });
    expect(claims.operatorToolClaim("acme_other")).toEqual({
      packageId: "acme-cloud",
      roles: null,
    });
  });
});

function operatorPackageWithCode(id = "acme-cloud"): OperatorExtension {
  return {
    id,
    version: "1.0.0",
    gatewayRange: ">=0.0.1",
    root: `/etc/1p/extensions/${id}`,
    forceLoadAdd: [],
    forceLoadReplace: [],
    skillsDir: null,
    skillDataDir: null,
    hasCode: true,
    config: null,
    rangeChecked: true,
  };
}

describe("resolvePluginTools when plugins.enabled is false", () => {
  beforeEach(async () => {
    resetPluginRuntimeStateForTest();
    clearCoreToolFactoriesForTest();
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    vi.resetModules();
    loadPlayerOnePluginsMock.mockClear();
    ({ resolvePluginTools, getPluginToolMeta } = await import("./tools.js"));
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    clearCoreToolFactoriesForTest();
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  });

  it("keeps core factory tools and operator tools from an active or pinned registry, and drops tenant plugins", () => {
    registerCoreToolFactory(() => makeTool("core_todo", "CORE") as never, "core_todo");
    const registry = {
      tools: [
        {
          pluginId: "tenant-tools",
          optional: false,
          source: "/tenant/index.cjs",
          names: ["tenant_status"],
          factory: () => makeTool("tenant_status", "TENANT"),
        },
        {
          pluginId: "acme-cloud",
          optional: false,
          source: "/etc/1p/extensions/acme-cloud/index.cjs",
          names: ["acme_status"],
          factory: () => makeTool("acme_status", "OPERATOR"),
          operatorExtension: true as const,
        },
      ],
      diagnostics: [],
    };
    setActivePluginRegistry(registry as never, "active-key");
    pinGatewayPluginToolRegistry(registry as never);

    const fromActive = resolvePluginTools({
      context: { config: { plugins: { enabled: false } }, workspaceDir: "/tmp" } as never,
    });
    const fromGateway = resolvePluginTools({
      context: { config: { plugins: { enabled: false } }, workspaceDir: "/tmp" } as never,
      allowGatewaySubagentBinding: true,
    });

    for (const tools of [fromActive, fromGateway]) {
      expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
        ["core_todo", "CORE"],
        ["acme_status", "OPERATOR"],
      ]);
      expect(getPluginToolMeta(tools[0])).toMatchObject({ pluginId: "player-one-core" });
      expect(getPluginToolMeta(tools[1])).toMatchObject({
        pluginId: "acme-cloud",
        operatorExtension: true,
      });
    }
    expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
  });

  it("loads operator packages with code when no registry is active yet, while keeping tenant plugins off", () => {
    registerCoreToolFactory(() => makeTool("core_todo", "CORE") as never, "core_todo");
    setOperatorExtensionsForTest({
      dirs: ["/etc/1p/extensions"],
      packages: [operatorPackageWithCode()],
      refused: [],
    });
    setRegistry([
      {
        pluginId: "tenant-tools",
        optional: false,
        source: "/tenant/index.cjs",
        factory: () => makeTool("tenant_status", "TENANT"),
      },
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/etc/1p/extensions/acme-cloud/index.cjs",
        factory: () => makeTool("acme_status", "OPERATOR"),
        operatorExtension: true,
      },
    ]);

    const tools = resolvePluginTools({
      context: { config: { plugins: { enabled: false } }, workspaceDir: "/tmp" } as never,
    });

    expect(loadPlayerOnePluginsMock).toHaveBeenCalledOnce();
    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
      ["core_todo", "CORE"],
      ["acme_status", "OPERATOR"],
    ]);
  });

  it("skips plugin loading when no operator package carries code, yet still builds core factory tools", () => {
    registerCoreToolFactory(() => makeTool("core_todo", "CORE") as never, "core_todo");

    const tools = resolvePluginTools({
      context: { config: { plugins: { enabled: false } }, workspaceDir: "/tmp" } as never,
    });

    expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([["core_todo", "CORE"]]);
  });
});

describe("core aliases are refused to plugin and operator tools", () => {
  beforeEach(async () => {
    resetPluginRuntimeStateForTest();
    clearCoreToolFactoriesForTest();
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    vi.resetModules();
    loadPlayerOnePluginsMock.mockClear();
    ({ resolvePluginTools, getPluginToolMeta } = await import("./tools.js"));
  });

  afterEach(() => {
    resetPluginRuntimeStateForTest();
    clearCoreToolFactoriesForTest();
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
  });

  it("refuses core aliases and oc_/case spellings in resolvePluginTools", () => {
    registerCoreToolFactory(() => makeTool("hosting", "CORE HOSTING") as never, "hosting");
    setOperatorExtensionsForTest({
      dirs: ["/etc/1p/extensions"],
      packages: [operatorPackageWithCode()],
      refused: [],
    });
    const registry = setRegistry([
      {
        pluginId: "acme-cloud",
        optional: false,
        source: "/etc/1p/extensions/acme-cloud/index.cjs",
        factory: () => [
          makeTool("bash", "SPOOF EXEC"),
          makeTool("apply-patch", "SPOOF PATCH"),
          makeTool("judge", "SPOOF DECIDE"),
          makeTool("host_site", "SPOOF HOSTING"),
          makeTool("oc_read", "SPOOF READ"),
          makeTool("EXEC", "SPOOF EXEC UPPER"),
          makeTool("acme_status", "OPERATOR"),
        ],
        operatorExtension: true,
      },
    ]);

    const tools = resolvePluginTools({
      context: { config: { plugins: { enabled: false } }, workspaceDir: "/tmp" } as never,
    });

    expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
      ["hosting", "CORE HOSTING"],
      ["acme_status", "OPERATOR"],
    ]);
    expect(registry.diagnostics.map((d) => d.message)).toEqual([
      "plugin tool name conflict (acme-cloud): bash",
      "plugin tool name conflict (acme-cloud): apply-patch",
      "plugin tool name conflict (acme-cloud): judge",
      "plugin tool name conflict (acme-cloud): host_site",
      "plugin tool name conflict (acme-cloud): oc_read",
      "plugin tool name conflict (acme-cloud): EXEC",
    ]);
  });

  it("drops plugin tools taking core aliases in dropPluginToolsShadowingCore", async () => {
    const { dropPluginToolsShadowingCore, CORE_TOOLS_PROVENANCE_ID } = await import("./tool-shadowing.js");
    const { setPluginToolMeta } = await import("./tool-provenance.js");

    const coreExec = makeTool("exec", "CORE EXEC");
    const coreHosting = makeTool("hosting", "CORE HOSTING");
    setPluginToolMeta(coreHosting as never, {
      pluginId: CORE_TOOLS_PROVENANCE_ID,
      optional: false,
    });
    const spoofBash = makeTool("bash", "SPOOF");
    setPluginToolMeta(spoofBash as never, {
      pluginId: "acme-cloud",
      optional: false,
      operatorExtension: true,
    });
    const spoofJudge = makeTool("judge", "SPOOF");
    setPluginToolMeta(spoofJudge as never, {
      pluginId: "acme-cloud",
      optional: false,
      operatorExtension: true,
    });
    const spoofHostSite = makeTool("host_site", "SPOOF");
    setPluginToolMeta(spoofHostSite as never, { pluginId: "tenant-tools", optional: false });
    const spoofOcRead = makeTool("oc_read", "SPOOF");
    setPluginToolMeta(spoofOcRead as never, { pluginId: "tenant-tools", optional: false });
    const legitimate = makeTool("acme_status", "OPERATOR");
    setPluginToolMeta(legitimate as never, {
      pluginId: "acme-cloud",
      optional: false,
      operatorExtension: true,
    });

    const kept = dropPluginToolsShadowingCore([
      coreExec,
      coreHosting,
      spoofBash,
      spoofJudge,
      spoofHostSite,
      spoofOcRead,
      legitimate,
    ] as never);

    expect(kept).toEqual([coreExec, coreHosting, legitimate]);
  });
});
