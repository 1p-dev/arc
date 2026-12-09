import { describe, expect, it, vi } from "vitest";
import { ConnectionFailure } from "../../connections/failures.js";
import { VaultAccessDeniedError } from "../../vault/service.js";
import { createConnectionsTool } from "./connections-tool.js";

function ownerTool(runtime: Record<string, unknown>) {
  return createConnectionsTool(
    {
      agentId: "main",
      sessionKey: "agent:main:chat-1",
      senderIsOwner: true,
    },
    {
      getRuntime: () => runtime as any,
      getProjectId: () => "project-1",
    },
  );
}

async function execute(tool: ReturnType<typeof createConnectionsTool>, args: unknown) {
  return await tool.execute("call-1", args as any, {} as any);
}

describe("connections tool", () => {
  it("tells any agent the owner is talking to what is connected, and where to connect more", async () => {
    const list = vi.fn(async () => [{ adapter: "dropbox", gives: ["storage"] }]);
    const tool = createConnectionsTool(
      { agentId: "general", sessionKey: "agent:general:chat-1", senderIsOwner: true },
      {
        getRuntime: () => ({ list, catalogue: vi.fn(async () => []) }) as any,
        getProjectId: () => "project-1",
        getEmailAccounts: () => ["work"],
      },
    );
    const result = JSON.stringify(await execute(tool, { action: "list" }));

    expect(list).toHaveBeenCalledWith({ projectId: "project-1" });
    expect(result).toContain("dropbox");
    expect(result).toContain("work");
    expect(result).toContain("/admin/connections");
  });

  it("refuses list to someone who is not the owner, and setup to an agent other than main, pointing at the page", async () => {
    const list = vi.fn();
    const stranger = createConnectionsTool(
      { agentId: "main", sessionKey: "agent:main:chat-1", senderIsOwner: false },
      { getRuntime: () => ({ list }) as any, getProjectId: () => "project-1", getEmailAccounts: () => [] },
    );
    expect(JSON.stringify(await execute(stranger, { action: "list" }))).toContain("access_denied");
    expect(list).not.toHaveBeenCalled();

    const start = vi.fn();
    const worker = createConnectionsTool(
      { agentId: "general", sessionKey: "agent:general:chat-1", senderIsOwner: true },
      { getRuntime: () => ({ start }) as any, getProjectId: () => "project-1", getEmailAccounts: () => [] },
    );
    const refused = JSON.stringify(await execute(worker, { action: "start", adapter: "dropbox" }));
    expect(refused).toContain("access_denied");
    expect(refused).toContain("/admin/connections");
    expect(start).not.toHaveBeenCalled();
  });

  it("returns generic adapter manifests from the catalogue", async () => {
    const catalogue = vi.fn(async () => [{ id: "google-workspace", setup: { steps: [] } }]);
    const result = await execute(ownerTool({ catalogue }), {
      action: "catalogue",
      adapter: "google-workspace",
    });

    expect(catalogue).toHaveBeenCalledWith({ adapter: "google-workspace", projectId: "project-1" });
    expect(JSON.stringify(result)).toContain("google-workspace");
  });

  it("passes manifest form answers through generic options", async () => {
    const requirements = vi.fn(async () => ({
      callbackUrl: "https://tenant.example.test/callback",
    }));
    await execute(ownerTool({ requirements }), {
      action: "requirements",
      adapter: "google-workspace",
      options: {
        administrator: "self",
        instanceScope: "current",
        services: ["calendar"],
        access: "readwrite",
      },
    });

    expect(requirements).toHaveBeenCalledWith({
      adapter: "google-workspace",
      options: {
        administrator: "self",
        instanceScope: "current",
        services: ["calendar"],
        access: "readwrite",
      },
    });
  });

  it("rejects a connection reference from another adapter", async () => {
    const status = vi.fn();
    const result = await execute(ownerTool({ status }), {
      action: "status",
      adapter: "google-workspace",
      connectionRef: {
        source: "connection",
        provider: "player-one",
        adapter: "slack",
        id: "connection-1",
      },
    });

    expect(status).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).toContain("connection_adapter_mismatch");
  });
});

describe("connections tool: using a connection", () => {
  const ref = { source: "connection", provider: "player-one", adapter: "dropbox", id: "item-1" };
  const dropbox = { id: "dropbox", label: "Dropbox", presentation: { gives: ["storage"] } };
  const build = (runtime: Record<string, unknown>, agentId = "worker") =>
    createConnectionsTool(
      { agentId, sessionKey: `agent:${agentId}:main`, senderIsOwner: true },
      { getRuntime: () => runtime as any, getProjectId: () => "project-1", getEmailAccounts: () => [] },
    );
  const answer = async (runtime: Record<string, unknown>, args: Record<string, unknown>) =>
    JSON.parse(JSON.stringify(await execute(build(runtime), args)));

  it("lets any agent the owner is talking to open a provider's API, leaving the rest to Vault", async () => {
    const prepareUse = vi.fn(async () => ({
      status: "ready",
      connectionRef: ref,
      bindingId: "binding-1",
      consumer: "dropbox",
      purpose: "use",
    }));
    const result = JSON.stringify(
      await answer({ prepareUse }, { action: "use", connectionRef: ref, capability: "api" }),
    );
    expect(prepareUse).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionRef: ref,
        capability: "api",
        transport: "proxy",
        caller: expect.objectContaining({ agentId: "worker", projectId: "project-1" }),
      }),
    );
    expect(result).toContain("binding-1");
    expect(result).toContain("vaultBinding");
  });

  it.each([
    ["not_connected", true],
    ["needs_reconnect", true],
    ["missing_capability", false],
    ["not_allowed", false],
  ] as const)("answers %s by name, with a Connect card only where one helps", async (code, offersCard) => {
    const prepareUse = vi.fn(async () => {
      throw new ConnectionFailure(code, "plain words", "dropbox");
    });
    const catalogue = vi.fn(async () => [dropbox]);
    const result = JSON.stringify(
      await answer({ prepareUse, catalogue }, { action: "use", connectionRef: ref, capability: "api" }),
    );
    expect(result).toContain(code);
    expect(result).toContain("plain words");
    expect(result.includes("connectCard") && result.includes("/admin/connections?connect=dropbox")).toBe(offersCard);
  });

  it("gives a sandboxed agent, or the passthrough agent, no connected account at all, as oc_vault gives them nothing", async () => {
    const runtime = { list: vi.fn(), prepareUse: vi.fn(), request: vi.fn() };
    const callers = [
      { agentId: "worker", sandboxed: true },
      { agentId: "passthrough", sandboxed: false },
    ];
    for (const { agentId, sandboxed } of callers) {
      const tool = createConnectionsTool(
        { agentId, sessionKey: `agent:${agentId}:main`, senderIsOwner: true, sandboxed },
        { getRuntime: () => runtime as any, getProjectId: () => "project-1", getEmailAccounts: () => [] },
      );
      for (const args of [
        { action: "list" },
        { action: "use", connectionRef: ref, capability: "api" },
        {
          action: "request",
          connectionRef: ref,
          capability: "api",
          method: "GET",
          path: "/2/users/get_current_account",
        },
      ]) {
        const result = JSON.stringify(await execute(tool, args));
        expect(result, `${agentId} ${args.action}`).toContain("access_denied");
      }
    }
    expect(runtime.list).not.toHaveBeenCalled();
    expect(runtime.prepareUse).not.toHaveBeenCalled();
    expect(runtime.request).not.toHaveBeenCalled();
  });

  it("tells an agent whose call was wrong to correct it, and not to send the person to reconnect", async () => {
    const request = vi.fn(async () => {
      throw new ConnectionFailure(
        "invalid_request",
        "The path must be a plain path that starts with a slash.",
        "dropbox",
      );
    });
    const result = await answer(
      { request },
      { action: "request", connectionRef: ref, capability: "api", method: "POST", path: "2/files/list_folder" },
    );
    const text = JSON.stringify(result);
    expect(text).toContain("invalid_request");
    expect(text).toContain("call again");
    expect(text).not.toContain("connectCard");
    expect(text).not.toContain("reconnecting it on the Connections page");
  });

  it("names a refusal from Vault not_allowed", async () => {
    const prepareUse = vi.fn(async () => {
      throw new VaultAccessDeniedError();
    });
    const result = JSON.stringify(
      await answer({ prepareUse }, { action: "use", connectionRef: ref, capability: "api" }),
    );
    expect(result).toContain("not_allowed");
    expect(result).toContain("access_request");
  });

  it("offers a Connect card for each provider not connected, and none for one that is", async () => {
    const list = vi.fn(async () => [{ adapter: "dropbox", gives: ["storage"] }]);
    const catalogue = vi.fn(async () => [dropbox, { id: "box", label: "Box", presentation: { gives: ["storage"] } }]);
    const result = await answer({ list, catalogue }, { action: "list" });
    const text = JSON.stringify(result);
    expect(text).toContain("/admin/connections?connect=box");
    expect(text).not.toContain("/admin/connections?connect=dropbox");
  });
});

describe("connections tool: the installation's own main agent", () => {
  const start = vi.fn(async () => ({ connectionId: "intent-1", authorizationUrl: "https://provider.test" }));
  const build = (agentId: string) =>
    createConnectionsTool(
      { agentId, sessionKey: `agent:${agentId}:main`, senderIsOwner: true },
      {
        getRuntime: () => ({ start }) as any,
        getProjectId: () => "project-1",
        getEmailAccounts: () => [],
        // An installation whose default agent is dev, with no agent called main.
        isOwnerAgent: (id) => id === "dev",
      },
    );
  const startArgs = {
    action: "start",
    adapter: "dropbox",
    credentialRef: { source: "vault", provider: "player-one", id: "item-1" },
  };

  it("lets the default agent set a connection up, whatever it is called", async () => {
    expect(JSON.stringify(await execute(build("dev"), startArgs))).toContain("intent-1");
  });

  it("refuses setup to an agent called main that is not this installation's default", async () => {
    start.mockClear();
    expect(JSON.stringify(await execute(build("main"), startArgs))).toContain("access_denied");
    expect(start).not.toHaveBeenCalled();
  });
});
