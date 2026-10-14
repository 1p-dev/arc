import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPerSenderSessionConfig } from "./test-helpers/session-config.js";

let configOverride: ReturnType<(typeof import("../config/config.js"))["loadConfig"]> = {
  session: createPerSenderSessionConfig(),
};

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => configOverride,
    resolveGatewayPort: () => 18789,
  };
});

// Without this the registry reads <state>/agents/<id>/profile.json from the
// real state dir, so name/description become environment-dependent.
vi.mock("./agent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./agent-registry.js")>();
  return {
    ...actual,
    loadAgentRegistry: (cfg: { agents?: { list?: Array<{ id?: string; name?: string }> } }) => {
      const map = new Map();
      for (const entry of cfg.agents?.list ?? []) {
        if (!entry?.id) {
          continue;
        }
        map.set(entry.id, {
          agentId: entry.id,
          entry,
          profile: null,
          name: entry.name ?? entry.id,
          sandbox: false,
          brief: "",
        });
      }
      return map;
    },
  };
});

vi.mock("./agent-project-scope.js", () => ({
  resolveAgentProjectScope: ({ cfg }: { cfg: { agents?: { list?: Array<{ id?: string }> } } }) => ({
    projectId: "default",
    agentIds: new Set(cfg.agents?.list?.flatMap((entry) => (entry.id ? [entry.id] : [])) ?? ["main"]),
  }),
}));

import "./test-helpers/fast-core-tools.js";

describe("agents_list", () => {
  type AgentConfig = NonNullable<NonNullable<typeof configOverride.agents>["list"]>[number];

  function setConfigWithAgentList(agentList: AgentConfig[]) {
    configOverride = {
      session: createPerSenderSessionConfig(),
      agents: {
        list: agentList,
      },
    };
  }

  async function requireAgentsListTool() {
    const { createPlayerOneTools } = await import("./player-one-tools.js");
    const tool = createPlayerOneTools({
      agentSessionKey: "main",
    }).find((candidate) => candidate.name === "oc_agents_list");
    if (!tool) {
      throw new Error("missing oc_agents_list tool");
    }
    return tool;
  }

  function readAgentList(result: unknown) {
    return (
      result as {
        details?: { agents?: Array<{ id: string; name: string; description: string }> };
      }
    ).details?.agents;
  }

  beforeEach(() => {
    vi.resetModules();
    configOverride = {
      session: createPerSenderSessionConfig(),
    };
  });

  it("defaults to the requester agent only", async () => {
    const tool = await requireAgentsListTool();
    const result = await tool.execute("call1", {});
    expect(result.details).toMatchObject({
      requester: "main",
      allowAny: false,
    });
    const agents = readAgentList(result);
    expect(agents?.map((agent) => agent.id)).toEqual(["main"]);
  });

  it("includes allowlisted targets plus requester", async () => {
    setConfigWithAgentList([
      {
        id: "main",
        name: "Main",
        subagents: {
          allowAgents: ["research"],
        },
      },
      {
        id: "research",
        name: "Research",
      },
    ]);

    const tool = await requireAgentsListTool();
    const result = await tool.execute("call2", {});
    const agents = readAgentList(result);
    expect(agents?.map((agent) => agent.id)).toEqual(["main", "research"]);
  });

  it("returns configured agents when allowlist is *", async () => {
    setConfigWithAgentList([
      {
        id: "main",
        subagents: {
          allowAgents: ["*"],
        },
      },
      {
        id: "research",
        name: "Research",
      },
      {
        id: "coder",
        name: "Coder",
      },
    ]);

    const tool = await requireAgentsListTool();
    const result = await tool.execute("call3", {});
    expect(result.details, JSON.stringify(result.details)).toMatchObject({
      allowAny: true,
    });
    const agents = readAgentList(result);
    expect(agents?.map((agent) => agent.id)).toEqual(["main", "coder", "research"]);
  });

  it("omits allowlisted-but-unregistered agents", async () => {
    setConfigWithAgentList([
      {
        id: "main",
        subagents: {
          allowAgents: ["research"],
        },
      },
    ]);

    const tool = await requireAgentsListTool();
    const result = await tool.execute("call4", {});
    const agents = readAgentList(result);
    expect(agents?.map((agent) => agent.id)).toEqual(["main"]);
  });
});
