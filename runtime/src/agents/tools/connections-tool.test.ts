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
