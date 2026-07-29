import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { findWorkspace } from "@/gateway/workspaceLookup";
import type { NamedWorkspace } from "@/gateway/jobsApi";

function workspace(
  id: string,
  values: Partial<NamedWorkspace> = {},
): NamedWorkspace {
  return {
    id,
    slug: id,
    name: id,
    localPath: `/tmp/${id}`,
    isDefault: false,
    isManual: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...values,
  };
}

describe("findWorkspace", () => {
  it("requests one matching row without Git enrichment", async () => {
    const request = vi.fn(async () => ({
      ok: true,
      payload: [workspace("agent-alpha", { agentId: "alpha", kind: "agent" })],
    }));
    const gateway = { request } as unknown as GatewayClient;

    const result = await findWorkspace(gateway, {
      agentId: "alpha",
      kind: "agent",
    });

    expect(result?.id).toBe("agent-alpha");
    expect(request).toHaveBeenCalledWith("workspace.list", {
      agentId: "alpha",
      kind: "agent",
      includeGit: false,
      limit: 1,
    });
  });
});
