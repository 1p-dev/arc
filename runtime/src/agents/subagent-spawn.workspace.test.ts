import { beforeEach, describe, expect, it, vi } from "vitest";
import { installAcceptedSubagentGatewayMock } from "./test-helpers/subagent-gateway.js";

type TestAgentConfig = {
  id?: string;
  workspace?: string;
  subagents?: {
    allowAgents?: string[];
  };
};

type TestConfig = {
  agents?: {
    list?: TestAgentConfig[];
  };
};

const hoisted = vi.hoisted(() => ({
  callGatewayMock: vi.fn(),
  configOverride: {} as Record<string, unknown>,
  loadConfigMock: vi.fn(),
  registerSubagentRunMock: vi.fn(),
}));

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => hoisted.callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => hoisted.loadConfigMock(),
  };
});

vi.mock("@earendil-works/pi-ai/oauth", async () => {
  const actual = await vi.importActual<typeof import("@earendil-works/pi-ai/oauth")>("@earendil-works/pi-ai/oauth");
  return {
    ...actual,
    getOAuthApiKey: () => "",
    getOAuthProviders: () => [],
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return {
    ...actual,
    countActiveRunsForSession: () => 0,
    registerSubagentRun: (args: unknown) => hoisted.registerSubagentRunMock(args),
  };
});

vi.mock("./subagent-announce.js", () => ({
  buildSubagentSystemPrompt: () => "system-prompt",
  captureSubagentCompletionReply: vi.fn(),
  runSubagentAnnounceFlow: vi.fn(),
}));

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("./session-model-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./session-model-authority.js")>();
  return {
    ...actual,
    // This suite is about workspace inheritance, not model choice: keep the
    // spawn pinning nothing so no session patch depends on a catalogue.
    resolveSessionModelChoice: () => ({ source: "chain", effortSource: "ladder" }),
  };
});

vi.mock("./sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatus: () => ({ sandboxed: false }),
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

vi.mock("../utils/delivery-context.js", () => ({
  normalizeDeliveryContext: (value: unknown) => value,
}));

vi.mock("./tools/sessions-helpers.js", () => ({
  resolveMainSessionAlias: () => ({ mainKey: "main", alias: "main" }),
  resolveInternalSessionKey: ({ key }: { key?: string }) => key ?? "agent:main:main",
  resolveDisplaySessionKey: ({ key }: { key?: string }) => key ?? "agent:main:main",
}));

vi.mock("../projects/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projects/store.js")>();
  return {
    ...actual,
    inheritSessionProjectId: () => "default",
  };
});

function createConfigOverride(overrides?: Record<string, unknown>) {
  return {
    session: {
      mainKey: "main",
      scope: "per-sender",
    },
    agents: {
      list: [
        {
          id: "main",
          workspace: "/tmp/workspace-main",
        },
      ],
    },
    ...overrides,
  };
}

function setupGatewayMock() {
  installAcceptedSubagentGatewayMock(hoisted.callGatewayMock);
}

function getRegisteredRun() {
  return hoisted.registerSubagentRunMock.mock.calls.at(0)?.[0] as Record<string, unknown> | undefined;
}

async function expectAcceptedWorkspace(params: { agentId: string; expectedWorkspaceDir: string }) {
  const { spawnSubagentDirect } = await import("./subagent-spawn.js");
  const result = await spawnSubagentDirect(
    {
      task: "inspect workspace",
      agentId: params.agentId,
    },
    {
      agentSessionKey: "agent:main:main",
      agentChannel: "telegram",
      agentAccountId: "123",
      agentTo: "456",
      workspaceDir: "/tmp/requester-workspace",
      resolveAgentProjectScope: ({ cfg }) => ({
        projectId: "default",
        agentIds: new Set((cfg as TestConfig).agents?.list?.flatMap((entry) => (entry.id ? [entry.id] : [])) ?? []),
      }),
    },
  );

  expect(result.status, JSON.stringify(result)).toBe("accepted");
  expect(hoisted.loadConfigMock).toHaveBeenCalled();
  expect(hoisted.callGatewayMock).toHaveBeenCalled();
  expect(getRegisteredRun()).toMatchObject({
    workspaceDir: params.expectedWorkspaceDir,
  });
}

describe("spawnSubagentDirect workspace inheritance", () => {
  beforeEach(() => {
    vi.resetModules();
    hoisted.callGatewayMock.mockClear();
    hoisted.loadConfigMock.mockReset();
    hoisted.registerSubagentRunMock.mockClear();
    hoisted.configOverride = createConfigOverride();
    hoisted.loadConfigMock.mockImplementation(() => hoisted.configOverride);
    setupGatewayMock();
  });

  it("uses the target agent workspace for cross-agent spawns", async () => {
    hoisted.configOverride = createConfigOverride({
      agents: {
        list: [
          {
            id: "main",
            workspace: "/tmp/workspace-main",
            subagents: {
              allowAgents: ["ops"],
            },
          },
          {
            id: "ops",
            workspace: "/tmp/workspace-ops",
          },
        ],
      },
    });

    await expectAcceptedWorkspace({
      agentId: "ops",
      expectedWorkspaceDir: "/tmp/workspace-ops",
    });
  });

  it("preserves the inherited workspace for same-agent spawns", async () => {
    await expectAcceptedWorkspace({
      agentId: "main",
      expectedWorkspaceDir: "/tmp/requester-workspace",
    });
  });

  it("rejects an allowlisted registered target outside the requester Project", async () => {
    hoisted.configOverride = createConfigOverride({
      agents: {
        list: [
          {
            id: "main",
            subagents: { allowAgents: ["ops"] },
          },
          { id: "ops" },
        ],
      },
    });

    const { spawnSubagentDirect } = await import("./subagent-spawn.js");
    await expect(
      spawnSubagentDirect(
        { task: "inspect workspace", agentId: "ops" },
        {
          agentSessionKey: "agent:main:main",
          resolveAgentProjectScope: () => ({
            projectId: "default",
            agentIds: new Set(["main"]),
          }),
        },
      ),
    ).resolves.toMatchObject({
      status: "forbidden",
      error: expect.stringContaining("not available in this Project"),
    });
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.registerSubagentRunMock).not.toHaveBeenCalled();
  });

  it("rejects the reserved Engram agent before creating a child session", async () => {
    hoisted.configOverride = createConfigOverride({
      agents: {
        list: [
          {
            id: "main",
            workspace: "/tmp/workspace-main",
            subagents: { allowAgents: ["engram"] },
          },
          { id: "engram", workspace: "/tmp/workspace-engram" },
        ],
      },
    });

    const { spawnSubagentDirect } = await import("./subagent-spawn.js");
    await expect(
      spawnSubagentDirect(
        { task: "bypass the coordinator", agentId: "engram" },
        { agentSessionKey: "agent:main:main" },
      ),
    ).resolves.toEqual({
      status: "forbidden",
      error: "Engram runs are owned by the gateway sleep coordinator.",
    });
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "a different registered agent",
      params: { sessionKey: "agent:scout:subagent:cross-principal" },
      config: {
        agents: { list: [{ id: "main" }, { id: "scout" }] },
      },
      expectedAgent: "main",
    },
    {
      label: "the requester instead of the admitted target",
      params: {
        agentId: "scout",
        sessionKey: "agent:main:subagent:cross-principal",
      },
      config: {
        agents: {
          list: [{ id: "main", subagents: { allowAgents: ["scout"] } }, { id: "scout" }],
        },
      },
      expectedAgent: "scout",
    },
    {
      label: "an ACP runtime",
      params: { sessionKey: "agent:main:acp:cross-runtime" },
      config: { agents: { list: [{ id: "main" }] } },
      expectedAgent: "main",
    },
  ])("rejects a custom session key for $label before mutation", async (testCase) => {
    hoisted.configOverride = createConfigOverride(testCase.config);
    const { spawnSubagentDirect } = await import("./subagent-spawn.js");

    await expect(
      spawnSubagentDirect(
        { task: "do not create this child", ...testCase.params },
        {
          agentSessionKey: "agent:main:main",
          resolveAgentProjectScope: () => ({
            projectId: "default",
            agentIds: new Set(["main", "scout"]),
          }),
        },
      ),
    ).resolves.toEqual({
      status: "error",
      error: `sessionKey must be a canonical subagent key for agent "${testCase.expectedAgent}".`,
    });
    expect(hoisted.callGatewayMock).not.toHaveBeenCalled();
    expect(hoisted.registerSubagentRunMock).not.toHaveBeenCalled();
  });
});
