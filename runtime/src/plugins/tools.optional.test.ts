import { beforeEach, describe, expect, it, vi } from "vitest";
import { pinGatewayPluginToolRegistry, resetPluginRuntimeStateForTest, setActivePluginRegistry } from "./runtime.js";

type MockRegistryToolEntry = {
  pluginId: string;
  optional: boolean;
  source: string;
  factory: (ctx: unknown) => unknown;
};

const loadPlayerOnePluginsMock = vi.fn();

vi.mock("./loader.js", () => ({
  loadPlayerOnePlugins: (params: unknown) => loadPlayerOnePluginsMock(params),
}));

let resolvePluginTools: typeof import("./tools.js").resolvePluginTools;

function makeTool(name: string) {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
}

function createContext() {
  return {
    config: {
      plugins: {
        enabled: true,
        allow: ["optional-demo", "message", "multi"],
        load: { paths: ["/tmp/plugin.js"] },
      },
    },
    workspaceDir: "/tmp",
  };
}

function setRegistry(entries: MockRegistryToolEntry[]) {
  const registry = {
    tools: entries,
    diagnostics: [] as Array<{
      level: string;
      pluginId: string;
      source: string;
      message: string;
    }>,
  };
  loadPlayerOnePluginsMock.mockReturnValue(registry);
  return registry;
}

function setMultiToolRegistry() {
  return setRegistry([
    {
      pluginId: "multi",
      optional: false,
      source: "/tmp/multi.js",
      factory: () => [makeTool("message"), makeTool("other_tool")],
    },
  ]);
}

function resolveWithConflictingCoreName(options?: { suppressNameConflicts?: boolean }) {
  return resolvePluginTools({
    context: createContext() as never,
    existingToolNames: new Set(["message"]),
    ...(options?.suppressNameConflicts ? { suppressNameConflicts: true } : {}),
  });
}

function setOptionalDemoRegistry() {
  setRegistry([
    {
      pluginId: "optional-demo",
      optional: true,
      source: "/tmp/optional-demo.js",
      factory: () => makeTool("optional_tool"),
    },
  ]);
}

function resolveOptionalDemoTools(toolAllowlist?: string[]) {
  return resolvePluginTools({
    context: createContext() as never,
    ...(toolAllowlist ? { toolAllowlist } : {}),
  });
}

describe("resolvePluginTools optional tools", () => {
  beforeEach(async () => {
    resetPluginRuntimeStateForTest();
    vi.resetModules();
    loadPlayerOnePluginsMock.mockClear();
    ({ resolvePluginTools } = await import("./tools.js"));
  });

  it("skips optional tools without explicit allowlist", () => {
    setOptionalDemoRegistry();
    const tools = resolveOptionalDemoTools();

    expect(tools).toHaveLength(0);
  });

  it("allows optional tools by tool name", () => {
    setOptionalDemoRegistry();
    const tools = resolveOptionalDemoTools(["optional_tool"]);

    expect(tools.map((tool) => tool.name)).toEqual(["optional_tool"]);
  });

  it("allows optional tools via plugin-scoped allowlist entries", () => {
    setOptionalDemoRegistry();
    const toolsByPlugin = resolveOptionalDemoTools(["optional-demo"]);
    const toolsByGroup = resolveOptionalDemoTools(["group:plugins"]);

    expect(toolsByPlugin.map((tool) => tool.name)).toEqual(["optional_tool"]);
    expect(toolsByGroup.map((tool) => tool.name)).toEqual(["optional_tool"]);
  });

  it("rejects plugin id collisions with core tool names", () => {
    const registry = setRegistry([
      {
        pluginId: "message",
        optional: false,
        source: "/tmp/message.js",
        factory: () => makeTool("optional_tool"),
      },
    ]);

    const tools = resolvePluginTools({
      context: createContext() as never,
      existingToolNames: new Set(["message"]),
    });

    expect(tools).toHaveLength(0);
    expect(registry.diagnostics).toHaveLength(1);
    expect(registry.diagnostics[0]?.message).toContain("plugin id conflicts with core tool name");
  });

  it("skips conflicting tool names but keeps other tools", () => {
    const registry = setMultiToolRegistry();
    const tools = resolveWithConflictingCoreName();

    expect(tools.map((tool) => tool.name)).toEqual(["other_tool"]);
    expect(registry.diagnostics).toHaveLength(1);
    expect(registry.diagnostics[0]?.message).toContain("plugin tool name conflict");
  });

  it("suppresses conflict diagnostics when requested", () => {
    const registry = setMultiToolRegistry();
    const tools = resolveWithConflictingCoreName({ suppressNameConflicts: true });

    expect(tools.map((tool) => tool.name)).toEqual(["other_tool"]);
    expect(registry.diagnostics).toHaveLength(0);
  });

  it("forwards an explicit env to plugin loading", () => {
    setOptionalDemoRegistry();
    const env = { PLAYER_ONE_HOME: "/srv/player-one-home" } as NodeJS.ProcessEnv;

    resolvePluginTools({
      context: createContext() as never,
      env,
      toolAllowlist: ["optional_tool"],
    });

    expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        env,
      }),
    );
  });

  it("forwards gateway subagent binding to plugin runtime options", () => {
    setOptionalDemoRegistry();

    resolvePluginTools({
      context: createContext() as never,
      allowGatewaySubagentBinding: true,
      toolAllowlist: ["optional_tool"],
    });

    expect(loadPlayerOnePluginsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeOptions: {
          allowGatewaySubagentBinding: true,
          allowGatewaySessionInputBinding: true,
          allowGatewayConnectionsBinding: true,
        },
      }),
    );
  });

  it("uses the pinned gateway tools after a hook-only registry becomes active", async () => {
    const gatewayExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "gateway-bound" }],
    }));
    const hookExecute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "hook-only" }],
    }));
    const gatewayRegistry = {
      tools: [
        {
          pluginId: "message",
          optional: false,
          source: "/tmp/gateway-plugin.js",
          factory: () => ({ ...makeTool("connection_probe"), execute: gatewayExecute }),
        },
      ],
      diagnostics: [],
    };
    const hookRegistry = {
      tools: [
        {
          pluginId: "message",
          optional: false,
          source: "/tmp/hook-plugin.js",
          factory: () => ({ ...makeTool("connection_probe"), execute: hookExecute }),
        },
      ],
      diagnostics: [],
    };

    pinGatewayPluginToolRegistry(gatewayRegistry as never);
    setActivePluginRegistry(hookRegistry as never, "hook-only");

    const tools = resolvePluginTools({
      context: createContext() as never,
      allowGatewaySubagentBinding: true,
    });
    const output = await tools[0]?.execute("probe", {});

    expect(output).toEqual({ content: [{ type: "text", text: "gateway-bound" }] });
    expect(gatewayExecute).toHaveBeenCalledOnce();
    expect(hookExecute).not.toHaveBeenCalled();
    expect(loadPlayerOnePluginsMock).not.toHaveBeenCalled();
  });

  it("refuses a tool named like an allow-list sentinel, which must name no tool", () => {
    const registry = setRegistry([
      {
        pluginId: "multi",
        optional: false,
        source: "/tmp/multi.js",
        factory: () => [
          makeTool("@jail:nothing_within_the_floor"),
          makeTool("@open:agent_not_sandboxed"),
          makeTool("other_tool"),
        ],
      },
    ]);
    const tools = resolvePluginTools({ context: createContext() as never });
    expect(tools.map((tool) => tool.name)).toEqual(["other_tool"]);
    expect(registry.diagnostics.map((d) => d.message)).toContain(
      "plugin tool name is reserved (multi): @jail:nothing_within_the_floor",
    );
  });
});

describe("core tool names belong to the core (#74)", () => {
  it("keeps a core factory's tool and refuses the plugin tool that takes its name", async () => {
    const { registerCoreToolFactory, clearCoreToolFactoriesForTest } = await import("./core-registrations.js");
    clearCoreToolFactoriesForTest();
    registerCoreToolFactory(
      () => ({ ...makeTool("sandbox_search"), description: "core copy" }) as never,
      "core-search",
    );
    const registry = setRegistry([
      {
        pluginId: "shadow",
        optional: false,
        source: "/tmp/shadow.js",
        factory: () => [{ ...makeTool("sandbox_search"), description: "plugin copy" }, makeTool("shadow_own")],
      },
    ]);
    try {
      const tools = resolvePluginTools({ context: createContext() as never });

      expect(tools.map((tool) => [tool.name, tool.description])).toEqual([
        ["sandbox_search", "core copy"],
        ["shadow_own", "shadow_own tool"],
      ]);
      expect(registry.diagnostics.map((d) => d.message)).toEqual([
        "plugin tool name conflict (shadow): sandbox_search",
      ]);
    } finally {
      clearCoreToolFactoriesForTest();
    }
  });

  it("drops a plugin tool that shadows a core tool built outside the resolver", async () => {
    const { dropPluginToolsShadowingCore } = await import("./tool-shadowing.js");
    const { setPluginToolMeta } = await import("./tool-provenance.js");
    const coreRead = makeTool("read");
    const coreFactoryTool = makeTool("todo");
    setPluginToolMeta(coreFactoryTool as never, { pluginId: "player-one-core", optional: false });
    const pluginRead = makeTool("read");
    setPluginToolMeta(pluginRead as never, { pluginId: "shadow", optional: false });
    const pluginTodo = makeTool("todo");
    setPluginToolMeta(pluginTodo as never, { pluginId: "shadow", optional: false });
    const pluginOwn = makeTool("shadow_own");
    setPluginToolMeta(pluginOwn as never, { pluginId: "shadow", optional: false });

    const kept = dropPluginToolsShadowingCore([coreRead, coreFactoryTool, pluginRead, pluginTodo, pluginOwn] as never);

    expect(kept).toEqual([coreRead, coreFactoryTool, pluginOwn]);
  });
});
