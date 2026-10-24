import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetPluginRuntimeStateForTest } from "./runtime.js";

// An operator package's tools resolve before every tenant or bundled plugin's,
// so a tenant tool that takes an operator tool's name is the one refused, and
// only an operator registration's tools carry the operator provenance the
// grant reads (agents/tools/policy/operator-tool-grant.ts).

type MockRegistryToolEntry = {
  pluginId: string;
  optional: boolean;
  source: string;
  factory: (ctx: unknown) => unknown;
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
  const registry = { tools: entries, diagnostics: [] as Array<{ pluginId: string; message: string }> };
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

describe("an operator tool beside a core tool of its name", () => {
  it("is dropped, and the package's claim on the name goes with it for good", async () => {
    const claims = await import("../agents/tools/policy/operator-tool-claims.js");
    const { dropPluginToolsShadowingCore } = await import("./tool-shadowing.js");
    const { setPluginToolMeta } = await import("./tool-provenance.js");
    claims.clearOperatorToolClaimsForTest();
    // A channel's tool, say: built only in a run, so the recorder could not see it at boot.
    claims.claimOperatorTool("channel_login", { packageId: "acme-cloud", roles: null });
    claims.claimOperatorTool("acme_status", { packageId: "acme-cloud", roles: null });
    const coreLogin = makeTool("channel_login");
    const operatorLogin = makeTool("channel_login");
    setPluginToolMeta(operatorLogin as never, { pluginId: "acme-cloud", optional: false, operatorExtension: true });
    const operatorStatus = makeTool("acme_status");
    setPluginToolMeta(operatorStatus as never, { pluginId: "acme-cloud", optional: false, operatorExtension: true });

    const kept = dropPluginToolsShadowingCore([coreLogin, operatorLogin, operatorStatus] as never);

    expect(kept).toEqual([coreLogin, operatorStatus]);
    expect(claims.operatorToolClaim("channel_login")).toBeUndefined();
    expect(claims.claimOperatorTool("channel_login", { packageId: "acme-cloud", roles: null })).toEqual({
      ok: false,
      reason: "refused",
    });
    expect(claims.operatorToolClaim("acme_status")).toEqual({ packageId: "acme-cloud", roles: null });
    claims.clearOperatorToolClaimsForTest();
  });
});
