import { describe, expect, it, vi } from "vitest";

import {
  FoldReindexActionError,
  reindexFoldProject,
} from "../../easyclaw/src/knowledge/fold-runtime/reindex.js";

function stats() {
  return {
    project_id: "project-id",
    project_slug: "notes",
    total_memories: 12,
    memories_by_type: {},
    memories_by_source: {},
    total_links: 0,
    total_vectors: 7,
  };
}

describe("shared Fold re-index guard", () => {
  it("reads scale and rejects an unconfirmed full re-index before mutation", async () => {
    const client = {
      getProjectStats: vi.fn(async () => stats()),
      reindexProject: vi.fn(),
    };

    const error = await reindexFoldProject(client as never, "project-id", {
      force: true,
      confirmFullReindex: false,
    }).catch((value) => value);

    expect(error).toBeInstanceOf(FoldReindexActionError);
    expect(error).toMatchObject({
      code: "confirmation_required",
      details: { before: { total_memories: 12, total_vectors: 7 } },
    });
    expect(client.reindexProject).not.toHaveBeenCalled();
  });

  it("rejects a full re-index that joined an active incremental job", async () => {
    const client = {
      getProjectStats: vi.fn(async () => stats()),
      reindexProject: vi.fn(async () => ({
        job_id: "normal-job",
        status: "running",
        message: "Already running.",
        requested_force: true,
        effective_force: false,
        deduplicated: true,
      })),
    };

    const error = await reindexFoldProject(client as never, "project-id", {
      force: true,
      confirmFullReindex: true,
    }).catch((value) => value);

    expect(error).toMatchObject({
      code: "force_reindex_not_effective",
      details: {
        job_id: "normal-job",
        requested_force: true,
        effective_force: false,
        deduplicated: true,
      },
    });
  });

  it("refuses a full re-index Fold would not confirm the mode of", async () => {
    // `effective_force: null` is "the server would not let us verify it", which
    // the update gate must NOT read as a confirmed rebuild -- queueing another
    // full re-index on top of an unknown job is the thing this refusal buys.
    const client = {
      getProjectStats: vi.fn(async () => stats()),
      reindexProject: vi.fn(async () => ({
        job_id: "unverified-job",
        status: "queued",
        message: "Queued.",
        requested_force: true,
        effective_force: null,
        deduplicated: false,
      })),
    };

    const error = await reindexFoldProject(client as never, "project-id", {
      force: true,
      confirmFullReindex: true,
    }).catch((value) => value);

    expect(error).toBeInstanceOf(FoldReindexActionError);
    expect(error).toMatchObject({
      code: "force_reindex_unverified",
      details: { job_id: "unverified-job", effective_force: null },
    });
    // The two refusals are told apart by the message as well as the code: one
    // says wait for the running job, the other says check it first.
    expect((error as FoldReindexActionError).message).toContain("did not confirm the mode");
  });

  it("accepts a confirmed full re-index the server verified, and reports the scale it started from", async () => {
    const client = {
      getProjectStats: vi.fn(async () => stats()),
      reindexProject: vi.fn(async () => ({
        job_id: "force-job",
        status: "queued",
        message: "Queued.",
        requested_force: true,
        effective_force: true,
        deduplicated: false,
      })),
    };

    await expect(
      reindexFoldProject(client as never, "project-id", { force: true, confirmFullReindex: true }),
    ).resolves.toEqual({
      job_id: "force-job",
      status: "queued",
      message: "Queued.",
      requested_force: true,
      effective_force: true,
      deduplicated: false,
      before: { total_memories: 12, total_vectors: 7 },
    });
    expect(client.reindexProject).toHaveBeenCalledWith("project-id", { force: true });
  });

  it("queues an incremental index without confirmation, whatever the effective mode says", async () => {
    // Only a FORCE request is gated. An incremental pass that Fold deduplicated
    // into an existing job is a normal outcome, not a refusal.
    const client = {
      getProjectStats: vi.fn(async () => stats()),
      reindexProject: vi.fn(async () => ({
        job_id: "incremental-job",
        status: "running",
        message: "Already running.",
        requested_force: false,
        effective_force: false,
        deduplicated: true,
      })),
    };

    await expect(reindexFoldProject(client as never, "project-id")).resolves.toMatchObject({
      job_id: "incremental-job",
      before: { total_memories: 12, total_vectors: 7 },
    });
    expect(client.reindexProject).toHaveBeenCalledWith("project-id", { force: false });
  });
});
