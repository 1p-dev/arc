import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getMemorySystem: vi.fn(),
  getProjectStats: vi.fn(),
  reindexProject: vi.fn(),
  getJob: vi.fn(),
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({
  getMemorySystem: mocks.getMemorySystem,
}));

vi.mock("../../runtime/src/knowledge/fold-client.js", () => ({
  getFoldClient: vi.fn(async () => ({
    getProjectStats: mocks.getProjectStats,
    reindexProject: mocks.reindexProject,
    getJob: mocks.getJob,
  })),
}));

import { createMemorySystemRebuildFoldTool } from "../../runtime/src/knowledge/memory-system-rebuild-fold.js";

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

  it("reads the queued job and reports a paused one as waiting, with its failed files", async () => {
    // fold#41: `paused` is Fold holding the work for a provider outage and
    // resuming it itself, not a failure and not something to requeue (#681).
    // The rebuild tool is where an operator sees the answer, so the reading
    // belongs in its result rather than only in the raw status string.
    mocks.reindexProject.mockResolvedValue({
      job_id: "rebuild-job",
      status: "pending",
      message: "Force reindex queued",
      requested_force: true,
      effective_force: true,
      deduplicated: false,
    });
    mocks.getJob.mockResolvedValue({
      id: "rebuild-job",
      job_type: "reindex_repo",
      status: "paused",
      blocked_reason: "provider_unavailable",
      failed_items: 2,
      processed_items: 40,
      total_items: 133,
    });
    const tool = createMemorySystemRebuildFoldTool();

    const result = await tool.execute("call-4", { slug: "notes", confirm_full_rebuild: true });

    expect(mocks.getJob).toHaveBeenCalledWith("rebuild-job");
    expect(result).toMatchObject({
      status: "ok",
      job_id: "rebuild-job",
      job: {
        phase: "waiting",
        waiting: true,
        failed: false,
        blockedReason: "provider_unavailable",
        failedItems: 2,
        progressPercent: 30,
      },
    });
  });

  it("still answers when the job read fails, because the rebuild was queued either way", async () => {
    mocks.reindexProject.mockResolvedValue({
      job_id: "rebuild-job",
      status: "pending",
      message: "Force reindex queued",
      requested_force: true,
      effective_force: true,
      deduplicated: false,
    });
    mocks.getJob.mockRejectedValue(new Error("connection reset"));
    const tool = createMemorySystemRebuildFoldTool();

    const result = await tool.execute("call-5", { slug: "notes", confirm_full_rebuild: true });

    expect(result).toMatchObject({ status: "ok", job_id: "rebuild-job", job: null });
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
