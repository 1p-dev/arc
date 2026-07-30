import { describe, expect, it, vi } from "vitest";

import {
  FoldReindexActionError,
  reindexFoldProject,
} from "../../plugin/src/fold-runtime/reindex.js";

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
});
