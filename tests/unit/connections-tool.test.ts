import { describe, expect, it, vi } from "vitest";
import { MAIN_EXTRA_TOOLS } from "../../plugin/src/agent-groups-access.js";
import { createConnectionsTool } from "../../plugin/src/tools/connections.js";

function output(result: { content: Array<{ text: string }> }) {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

function runtime() {
  return {
    requirements: vi.fn(async () => ({ callbackUrl: "https://tenant.test/oauth/x/callback" })),
    start: vi.fn(async () => ({
      connectionId: "intent-1",
      authorizationUrl: "https://google.test",
    })),
    status: vi.fn(async () => ({ status: "pending" })),
    disconnect: vi.fn(async () => ({ status: "disconnected" })),
  };
}

describe("connections tool", () => {
  it("is provisioned to the owner-facing main agent", () => {
    expect(MAIN_EXTRA_TOOLS).toContain("connections");
  });

  it("passes the trusted registration chat context to the gateway runtime", async () => {
    const calls = runtime();
    const tool = createConnectionsTool(
      {
        agentId: "main",
        sessionKey: "agent:main:real-chat",
        projectId: "project-a",
        senderIsOwner: true,
        messageChannel: "webchat",
        agentAccountId: "owner",
        messageTo: "chat-a",
        messageThreadId: "thread-a",
      },
      calls as never,
    );
    const ref = { source: "vault", provider: "easy", id: "vault-item-1" };

    const result = await tool.execute("call-1", {
      action: "start",
      adapter: "google-workspace",
      services: ["calendar"],
      access: "readonly",
      credentialRef: ref,
      sessionKey: "agent:main:forged-chat",
      projectId: "forged-project",
    });

    expect(output(result)).toMatchObject({ status: "ok", connectionId: "intent-1" });
    expect(calls.start).toHaveBeenCalledWith({
      adapter: "google-workspace",
      credentialRef: ref,
      options: { services: ["calendar"], access: "readonly" },
      caller: {
        sessionKey: "agent:main:real-chat",
        agentId: "main",
        projectId: "project-a",
        origin: {
          provider: "webchat",
          accountId: "owner",
          to: "chat-a",
          threadId: "thread-a",
        },
      },
    });
  });

  it("accepts only native Vault references and only from the owner-facing main agent", async () => {
    const calls = runtime();
    const mainTool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      calls as never,
    );
    const bad = await mainTool.execute("call-2", {
      action: "start",
      adapter: "google-workspace",
      services: ["drive"],
      credentialRef: "raw-client-json", // secret-scan-ok: rejected fixture
    });
    expect(output(bad)).toMatchObject({ status: "error", error: "credential_ref_required" });
    expect(calls.start).not.toHaveBeenCalled();

    const workerTool = createConnectionsTool(
      { agentId: "worker", sessionKey: "agent:worker:chat", senderIsOwner: true },
      calls as never,
    );
    const denied = await workerTool.execute("call-3", {
      action: "requirements",
      adapter: "google-workspace",
      services: ["drive"],
    });
    expect(output(denied)).toMatchObject({ status: "error", error: "access_denied" });
    expect(calls.requirements).not.toHaveBeenCalled();
  });
});
