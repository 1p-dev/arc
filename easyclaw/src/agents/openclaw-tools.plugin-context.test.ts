import { beforeEach, describe, expect, it, vi } from "vitest";

const { resolvePluginToolsMock } = vi.hoisted(() => ({
  resolvePluginToolsMock: vi.fn((params?: unknown) => {
    void params;
    return [];
  }),
}));

vi.mock("../plugins/tools.js", () => ({
  resolvePluginTools: resolvePluginToolsMock,
  getPluginToolMeta: vi.fn(() => undefined),
}));

let createOpenClawTools: typeof import("./openclaw-tools.js").createOpenClawTools;
let createOpenClawCodingTools: typeof import("./pi-tools.js").createOpenClawCodingTools;

describe("createOpenClawTools plugin context", () => {
  beforeEach(async () => {
    vi.resetModules();
    resolvePluginToolsMock.mockClear();
    ({ createOpenClawTools } = await import("./openclaw-tools.js"));
    ({ createOpenClawCodingTools } = await import("./pi-tools.js"));
  });

  it("forwards trusted requester sender identity to plugin tool context", () => {
    createOpenClawTools({
      config: {} as never,
      requesterSenderId: "trusted-sender",
      senderIsOwner: true,
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          requesterSenderId: "trusted-sender",
          senderIsOwner: true,
        }),
      }),
    );
  });

  it("forwards ephemeral sessionId to plugin tool context", () => {
    createOpenClawTools({
      config: {} as never,
      agentSessionKey: "agent:main:telegram:direct:12345",
      sessionId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          sessionKey: "agent:main:telegram:direct:12345",
          sessionId: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        }),
      }),
    );
  });

  it("forwards gateway subagent binding for plugin tools", () => {
    createOpenClawTools({
      config: {} as never,
      allowGatewaySubagentBinding: true,
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowGatewaySubagentBinding: true,
      }),
    );
  });

  it("forwards gateway subagent binding through coding tools", () => {
    createOpenClawCodingTools({
      config: {} as never,
      allowGatewaySubagentBinding: true,
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowGatewaySubagentBinding: true,
      }),
    );
  });

  it("constructs required runtime tools for an ordinary minimal agent in an a2a session", () => {
    createOpenClawCodingTools({
      config: {
        agents: {
          list: [
            {
              id: "scout",
              tools: {
                profile: "minimal",
                alsoAllow: ["context_search", "web_search", "web_fetch"],
              },
            },
          ],
        },
      } as never,
      sessionKey: "agent:scout:subagent:a2a-test",
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolAllowlist: expect.arrayContaining(["tools_load", "teammate", "operator_notify"]),
      }),
    );
  });

  it("keeps operator_notify reachable under an exclusive allow that omits it", () => {
    createOpenClawCodingTools({
      config: {
        agents: {
          list: [
            {
              id: "support",
              tools: {
                allow: ["read"],
              },
            },
          ],
        },
      } as never,
      sessionKey: "agent:support:main",
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        toolAllowlist: expect.arrayContaining(["tools_load", "operator_notify"]),
      }),
    );
    const call = resolvePluginToolsMock.mock.calls.at(-1)?.[0] as { toolAllowlist: string[] };
    expect(call.toolAllowlist).not.toContain("teammate");
  });

  it("forwards the current model attempt through coding tools", () => {
    createOpenClawCodingTools({
      config: {} as never,
      modelProvider: "openai-codex",
      modelId: "gpt-5.6-terra",
    });

    expect(resolvePluginToolsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          modelProvider: "openai-codex",
          modelId: "gpt-5.6-terra",
        }),
      }),
    );
  });
});
