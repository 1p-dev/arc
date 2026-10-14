import { describe, expect, it, vi } from "vitest";
import { createConnectionsTool } from "../../runtime/src/agents/tools/connections-tool.js";
import { VaultAccessDeniedError } from "../../runtime/src/vault/service.js";
import { MAIN_EXTRA_TOOLS } from "player-one/plugin-sdk/tool-policy";
import { isOwnerOnlyToolName } from "../../runtime/src/agents/tools/policy/owner-only.js";
import { searchTools } from "../../runtime/src/agents/tools/registry/catalog.js";

// `AgentToolResult` blocks are `TextContent | ImageContent`, so the leading
// block is the text one by contract, not by type. Checked rather than asserted:
// a result that leads with an image is a real failure, and this says so.
function output(result: { content: readonly unknown[] }) {
  const first = result.content[0];
  if (typeof (first as { text?: unknown } | undefined)?.text !== "string") {
    throw new Error(`expected a leading text block, got ${JSON.stringify(first)}`);
  }
  return JSON.parse((first as { text: string }).text) as Record<string, unknown>;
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
    // Two separate facts, asserted at their two separate owners.
    //
    // Provisioning: main gets the tool at all.
    expect(MAIN_EXTRA_TOOLS).toContain("connections");
    // Discoverability: it is findable through tools_search, and it is a
    // runtime tool rather than a plugin one.
    expect(searchTools("connections")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "connections", source: "player-one" }),
      ]),
    );
    // Owner-only: asserted at the SINGLE SOURCE, not as a flag on the
    // catalogue row. Chunk 07 stage two retired that flag precisely because it
    // was a mirror of this set and had already drifted once (`whatsapp_login`
    // was never in it), and `registry/catalog.ts` now says so in a comment.
    // Reading it here instead of restating it is what keeps that true.
    expect(isOwnerOnlyToolName("connections")).toBe(true);
  });

  it("passes the trusted registration chat context to the gateway runtime", async () => {
    const calls = runtime();
    const tool = createConnectionsTool(
      {
        agentId: "main",
        sessionKey: "agent:main:real-chat",
        senderIsOwner: true,
        messageChannel: "webchat",
        agentAccountId: "owner",
        messageTo: "chat-a",
        messageThreadId: "thread-a",
      },
      { getRuntime: () => calls as never, getProjectId: () => "project-a" },
    );
    const ref = { source: "vault", provider: "player-one", id: "vault-item-1" };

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

  it("passes the opt-in Gmail settings choice through requirements and start", async () => {
    const calls = runtime();
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      { getRuntime: () => calls as never, getProjectId: () => "project-a" },
    );
    const connectionRef = {
      source: "connection",
      provider: "player-one",
      adapter: "google-workspace",
      id: "vault-item-connected",
    };

    await tool.execute("call-settings-1", {
      action: "requirements",
      adapter: "google-workspace",
      services: ["gmail"],
      access: "readwrite",
      gmailSettings: true,
    });
    expect(calls.requirements).toHaveBeenCalledWith({
      adapter: "google-workspace",
      options: { services: ["gmail"], access: "readwrite", gmailSettings: true },
    });

    // Turning it on for an existing connection reuses the connected item for re-consent.
    const started = output(
      await tool.execute("call-settings-2", {
        action: "start",
        connectionRef,
        services: ["gmail"],
        access: "readwrite",
        gmailSettings: true,
      }),
    );
    expect(started).toMatchObject({ status: "ok", authorizationUrl: "https://google.test" });
    expect(calls.start).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: "google-workspace",
        credentialRef: { source: "vault", provider: "player-one", id: "vault-item-connected" },
        options: { services: ["gmail"], access: "readwrite", gmailSettings: true },
      }),
    );

    // Absent means absent: a call that does not mention it sends no gmailSettings key.
    await tool.execute("call-settings-3", {
      action: "requirements",
      adapter: "google-workspace",
      services: ["gmail"],
      access: "readwrite",
    });
    expect(calls.requirements).toHaveBeenLastCalledWith({
      adapter: "google-workspace",
      options: { services: ["gmail"], access: "readwrite" },
    });
    const schema = tool.parameters as unknown as { properties: Record<string, { type?: string }> };
    expect(schema.properties.gmailSettings?.type).toBe("boolean");
  });

  it("accepts only native Vault references and only from the owner-facing main agent", async () => {
    const calls = runtime();
    const mainTool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      { getRuntime: () => calls as never, getProjectId: () => "project-a" },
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
      { getRuntime: () => calls as never, getProjectId: () => "project-a" },
    );
    const denied = await workerTool.execute("call-3", {
      action: "requirements",
      adapter: "google-workspace",
      services: ["drive"],
    });
    expect(output(denied)).toMatchObject({ status: "error", error: "access_denied" });
    expect(calls.requirements).not.toHaveBeenCalled();
  });

  it("returns a normal non-retriable result when the gateway service is unavailable", async () => {
    const getRuntime = vi.fn(() => undefined);
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      { getRuntime },
    );

    const first = output(
      await tool.execute("call-4", {
        action: "requirements",
        adapter: "google-workspace",
        services: ["calendar"],
      }),
    );
    const second = output(
      await tool.execute("call-5", {
        action: "requirements",
        adapter: "google-workspace",
        services: ["calendar"],
      }),
    );

    expect(first).toMatchObject({
      status: "error",
      error: "connection_unavailable",
      errorContext: { kind: "config", retriable: false },
    });
    expect(second).toMatchObject({
      status: "error",
      error: "connection_unavailable",
      errorContext: { kind: "config", retriable: false },
    });
    expect(getRuntime).toHaveBeenCalledTimes(2);
  });

  it("contains a runtime exception instead of throwing or retrying", async () => {
    const calls = runtime();
    calls.requirements.mockRejectedValueOnce(new Error("adapter unavailable"));
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      { getRuntime: () => calls as never },
    );

    const failed = output(
      await tool.execute("call-6", {
        action: "requirements",
        adapter: "google-workspace",
        services: ["calendar"],
      }),
    );

    expect(failed).toMatchObject({
      status: "error",
      error: "connection_failed",
      message: "adapter unavailable",
      errorContext: { kind: "config", retriable: false },
    });
    expect(calls.requirements).toHaveBeenCalledTimes(1);
  });

  it("surfaces Vault policy denial without inviting an automatic retry", async () => {
    const calls = runtime();
    calls.start.mockRejectedValueOnce(new VaultAccessDeniedError());
    const tool = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat", senderIsOwner: true },
      { getRuntime: () => calls as never, getProjectId: () => "project-testing" },
    );

    const failed = output(
      await tool.execute("call-7", {
        action: "start",
        adapter: "google-workspace",
        services: ["calendar"],
        access: "readwrite",
        credentialRef: { source: "vault", provider: "player-one", id: "vault-item-home" },
      }),
    );

    expect(failed).toMatchObject({
      status: "error",
      error: "vault_access_denied",
      errorContext: { kind: "policy", retriable: false },
    });
    expect(JSON.stringify(failed)).toContain("same Vault reference");
    expect(calls.start).toHaveBeenCalledTimes(1);
  });
});
