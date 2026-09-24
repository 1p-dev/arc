import { beforeEach, describe, expect, it, vi } from "vitest";
import { installAcceptedSubagentGatewayMock } from "./test-helpers/subagent-gateway.js";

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

function lineagePatch(): Record<string, unknown> | undefined {
  const call = hoisted.callGatewayMock.mock.calls.find(([request]) => {
    const req = request as { method?: string; params?: Record<string, unknown> };
    return req.method === "sessions.patch" && typeof req.params?.spawnedBy === "string";
  });
  return (call?.[0] as { params?: Record<string, unknown> } | undefined)?.params;
}

async function spawnFrom(operatorDeviceTurn: Record<string, unknown> | undefined) {
  const { spawnSubagentDirect } = await import("./subagent-spawn.js");
  return spawnSubagentDirect({ task: "look at the PC", agentId: "main" }, {
    agentSessionKey: "agent:main:main",
    agentChannel: "whatsapp",
    ...(operatorDeviceTurn ? { operatorDeviceTurn } : {}),
    resolveAgentProjectScope: () => ({ projectId: "default", agentIds: new Set(["main"]) }),
  } as never);
}

/**
 * A helper started by a turn that may not reach the operator's paired devices
 * inherits that for good: the spawn stamps the child's session on the same
 * patch that records its parentage (`agents/tools/policy/operator-devices.ts`).
 */
describe("spawnSubagentDirect and the operator's paired devices", () => {
  beforeEach(() => {
    vi.resetModules();
    hoisted.callGatewayMock.mockClear();
    hoisted.loadConfigMock.mockReset();
    hoisted.registerSubagentRunMock.mockClear();
    hoisted.loadConfigMock.mockImplementation(() => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { list: [{ id: "main", workspace: "/tmp/workspace-main" }] },
    }));
    installAcceptedSubagentGatewayMock(hoisted.callGatewayMock);
  });

  it("stamps a helper a channel stranger's turn starts", async () => {
    const result = await spawnFrom({ sessionKey: "agent:main:main", messageChannel: "whatsapp", senderIsOwner: false });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ spawnedBy: "agent:main:main", operatorDeviceDenial: "channel-stranger" });
  });

  it("leaves a helper the operator's own turn starts unstamped", async () => {
    const result = await spawnFrom({ sessionKey: "agent:main:main", messageChannel: "whatsapp", senderIsOwner: true });
    expect(result.status, JSON.stringify(result)).toBe("accepted");
    expect(lineagePatch()).toMatchObject({ spawnedBy: "agent:main:main" });
    expect(lineagePatch()).not.toHaveProperty("operatorDeviceDenial");
  });
});
