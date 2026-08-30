import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMemorySystem: vi.fn(),
  getProjectStats: vi.fn(),
  reindexProject: vi.fn(),
}));

vi.mock("../../easyclaw/src/knowledge/memory-systems.js", () => ({
  getMemorySystem: mocks.getMemorySystem,
}));

vi.mock("../../easyclaw/src/knowledge/fold-client.js", () => ({
  getFoldClient: vi.fn(async () => ({
    getProjectStats: mocks.getProjectStats,
    reindexProject: mocks.reindexProject,
  })),
}));

import { createMemorySystemRebuildFoldTool } from "../../easyclaw/src/knowledge/memory-system-rebuild-fold.js";

describe("memory_system_rebuild_fold", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getMemorySystem.mockReturnValue({
      slug: "notes",
      fold_project: "similar-looking-slug",
      fold_project_id: "registered-project-id",
    });
    mocks.getProjectStats.mockResolvedValue({
      total_memories: 12,
      total_vectors: 7,
    });
  });

  it("uses only the registered Fold project ID and reports the effective force mode", async () => {
    mocks.reindexProject.mockResolvedValue({
      job_id: "force-job",
      status: "pending",
      message: "Force reindex queued",
      requested_force: true,
      effective_force: true,
      deduplicated: false,
    });
    const tool = createMemorySystemRebuildFoldTool();

    const result = await tool.execute("call-1", {
      slug: "notes",
      confirm_full_rebuild: true,
    });

    expect(mocks.getProjectStats).toHaveBeenCalledWith("registered-project-id");
    expect(mocks.reindexProject).toHaveBeenCalledWith("registered-project-id", { force: true });
    expect(result).toMatchObject({
      status: "ok",
      fold_project_id: "registered-project-id",
      requested_force: true,
      effective_force: true,
      before: { total_memories: 12, total_vectors: 7 },
    });
  });

  it("rejects a force request that Fold mapped to an active normal job", async () => {
    mocks.reindexProject.mockResolvedValue({
      job_id: "normal-job",
      status: "running",
      message: "Reindex already in progress",
      requested_force: true,
      effective_force: false,
      deduplicated: true,
    });
    const tool = createMemorySystemRebuildFoldTool();

    const result = await tool.execute("call-2", {
      slug: "notes",
      confirm_full_rebuild: true,
    });

    expect(result).toMatchObject({
      status: "error",
      error: "force_reindex_not_effective",
      job_id: "normal-job",
      requested_force: true,
      effective_force: false,
      deduplicated: true,
    });
  });

  it("refuses to guess a Fold target when the immutable registry ID is missing", async () => {
    mocks.getMemorySystem.mockReturnValue({
      slug: "notes",
      fold_project: "similar-looking-slug",
      fold_project_id: null,
    });
    const tool = createMemorySystemRebuildFoldTool();

    const result = await tool.execute("call-3", {
      slug: "notes",
      confirm_full_rebuild: true,
    });

    expect(result).toMatchObject({ status: "error", error: "fold_project_id_missing" });
    expect(mocks.getProjectStats).not.toHaveBeenCalled();
    expect(mocks.reindexProject).not.toHaveBeenCalled();
  });
});
