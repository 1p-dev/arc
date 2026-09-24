/**
 * Workspace shares, as an approved permission request makes them: all of them
 * or none.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  workspaces: new Map<string, { id: string; localPath: string }>(),
  shares: new Set<string>(),
}));

vi.mock("../../workspaces/manager.js", () => ({
  workspaceGet: async (idOrSlug: string) =>
    store.workspaces.get(idOrSlug) ?? [...store.workspaces.values()].find((ws) => ws.id === idOrSlug) ?? null,
}));

vi.mock("../../workspaces/sandbox.js", () => ({
  getShare: (agentId: string, workspaceId: string) => (store.shares.has(`${agentId}/${workspaceId}`) ? {} : null),
  insertShare: ({ agentId, workspaceId }: { agentId: string; workspaceId: string }) => {
    store.shares.add(`${agentId}/${workspaceId}`);
  },
  deleteShare: (agentId: string, workspaceId: string) => store.shares.delete(`${agentId}/${workspaceId}`),
}));

const { applyWorkspaceShares } = await import("./workspace-shares.js");

describe("applying workspace shares", () => {
  beforeEach(() => {
    store.workspaces.clear();
    store.shares.clear();
    store.workspaces.set("docs", { id: "ws-docs-uuid", localPath: "/w/docs" });
    store.workspaces.set("brand", { id: "ws-brand-uuid", localPath: "/w/brand" });
  });

  it("shares by the workspace's id, and stops sharing under either key", async () => {
    store.shares.add("website/brand");

    await applyWorkspaceShares({ agentId: "website", share: ["docs"], unshare: ["brand"], sharedBy: "main" });

    expect([...store.shares]).toEqual(["website/ws-docs-uuid"]);
  });

  it("shares nothing when one of the workspaces does not exist", async () => {
    await expect(
      applyWorkspaceShares({ agentId: "website", share: ["docs", "missing"], unshare: [], sharedBy: "main" }),
    ).rejects.toThrow('There is no workspace "missing"');

    expect(store.shares.size).toBe(0);
  });
});
