import { describe, expect, it, vi } from "vitest";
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
      { getRuntime: () => ({ list }) as any, getProjectId: () => "project-1", getEmailAccounts: () => ["work"] },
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

    expect(catalogue).toHaveBeenCalledWith({ adapter: "google-workspace" });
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
