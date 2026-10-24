import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetPluginRuntimeStateForTest } from "./runtime.js";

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
    expect(meta.tenant_status).toEqual({ pluginId: "tenant-tools", pluginInstance: undefined, optional: false });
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
      { pluginId: "acme-cloud", optional: false, source: "/tenant/acme", factory: () => makeTool("acme_status") },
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
    setPluginToolMeta(operatorLogin as never, { pluginId: "acme-cloud", optional: false, operatorExtension: true });
    const coreLookup = makeTool("dynamic_lookup");
    setPluginToolMeta(coreLookup as never, { pluginId: CORE_TOOLS_PROVENANCE_ID, optional: false });
    const operatorStatus = makeTool("acme_status");
    setPluginToolMeta(operatorStatus as never, { pluginId: "acme-cloud", optional: false, operatorExtension: true });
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
    expect(claims.operatorToolClaim("acme_status")).toEqual({ packageId: "acme-cloud", roles: null });
    expect(claims.operatorToolClaim("acme_other")).toEqual({ packageId: "acme-cloud", roles: null });
  });
});
