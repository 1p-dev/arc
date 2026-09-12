import { describe, expect, it, vi } from "vitest";

import { FoldRuntimeServiceError } from "../../runtime/src/knowledge/fold-runtime/service.js";
import { createFoldIndexingTool } from "../../runtime/src/knowledge/fold-runtime/indexing-tool.js";
import { createFoldStatusTool } from "../../runtime/src/knowledge/fold-runtime/status-tool.js";

/**
 * The two Fold runtime tools that had no test naming them, pinned before they
 * move to the runtime. Both take an injectable service provider, so these cases
 * drive the REAL tool bodies against a hand-written service rather than mocking
 * a module.
 *
 * What matters here is the refusals. Both tools are the operator's control
 * surface over indexing, and every guard below either prevents a costly
 * irreversible action or stops a Fold server's own words reaching a tenant.
 */
type Payload = { ok?: boolean; error?: string; message?: string; details?: unknown };

function payload(result: unknown): Payload {
  const blocks = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(blocks[0]!.text) as Payload;
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

const service = () => ({
  list: vi.fn(async () => [{ runtime_id: "r-1", label: "Primary" }]),
  health: vi.fn(async () => [{ runtime_id: "r-1", status: "healthy" }]),
  usage: vi.fn(async () => [{ runtime_id: "r-1", tokens: 10 }]),
  pause: vi.fn(async () => ({ ok: true })),
  resume: vi.fn(async () => ({ ok: true })),
  reindex: vi.fn(async () => ({ ok: true })),
});

describe("fold_status", () => {
  it("refuses a scope it does not recognise, before touching the service", async () => {
    const svc = service();
    const out = await createFoldStatusTool(svc as never).execute("1", { scope: "everything" });
    expect(isError(out)).toBe(true);
    expect(payload(out)).toMatchObject({ ok: false, error: "invalid_scope" });
    expect(svc.list).not.toHaveBeenCalled();
  });

  it("requires a runtime_id for a single index", async () => {
    const out = await createFoldStatusTool(service() as never).execute("1", { scope: "one" });
    expect(payload(out)).toMatchObject({ error: "runtime_id_required" });
  });

  it("accepts only the two usage ranges", async () => {
    const out = await createFoldStatusTool(service() as never).execute("1", {
      scope: "all", range: "90d",
    });
    expect(payload(out)).toMatchObject({ error: "invalid_range" });
  });

  it("reads health for all indexes, and usage only when asked", async () => {
    const svc = service();
    await createFoldStatusTool(svc as never).execute("1", { scope: "all" });
    expect(svc.health).toHaveBeenCalledWith(undefined);
    // Usage is a separate, costlier call: it must not ride along by default.
    expect(svc.usage).not.toHaveBeenCalled();

    await createFoldStatusTool(svc as never).execute("2", { scope: "all", include_usage: true });
    expect(svc.usage).toHaveBeenCalled();
  });

  it("never lets an unexpected error's own words reach the caller", async () => {
    const svc = { ...service(), list: vi.fn(async () => { throw new Error("connect ECONNREFUSED 10.1.2.3:8080 for admin@fold.internal"); }) };
    const out = await createFoldStatusTool(svc as never).execute("1", { scope: "all" });
    const body = JSON.stringify(payload(out));

    // A FoldRuntimeServiceError passes its code through; anything else goes via
    // sanitiseFoldRuntimeError, so an upstream host, port or credential-looking
    // string never reaches a tenant's agent.
    expect(isError(out)).toBe(true);
    expect(body).not.toContain("10.1.2.3");
    expect(body).not.toContain("fold.internal");
  });

  it("passes a service error's own code and message through unchanged", async () => {
    const svc = { ...service(), list: vi.fn(async () => { throw new FoldRuntimeServiceError("fold_unreachable", "The search service is unavailable."); }) };
    const out = await createFoldStatusTool(svc as never).execute("1", { scope: "all" });
    expect(payload(out)).toMatchObject({
      error: "fold_unreachable",
      message: "The search service is unavailable.",
    });
  });
});

describe("fold_indexing", () => {
  it("is owner-only on its definition", () => {
    expect(createFoldIndexingTool(service() as never)).toMatchObject({
      name: "fold_indexing",
      ownerOnly: true,
    });
  });

  it("allows scope all only for pause and resume", async () => {
    const svc = service();
    const out = await createFoldIndexingTool(svc as never).execute("1", {
      action: "index", scope: "all", confirm_all: true,
    });
    // Queueing or re-indexing EVERY index at once is not offered at all, so
    // there is no confirmation that would let it through.
    expect(payload(out)).toMatchObject({ error: "invalid_bulk_action" });
    expect(svc.reindex).not.toHaveBeenCalled();
  });

  it("requires confirm_all before changing every index, and writes nothing without it", async () => {
    const svc = service();
    const out = await createFoldIndexingTool(svc as never).execute("1", {
      action: "pause", scope: "all",
    });
    expect(payload(out)).toMatchObject({ error: "confirmation_required" });
    expect(svc.pause).not.toHaveBeenCalled();

    // Control: the same call with the confirmation does reach the service, so
    // the assertion above is the guard and not an inert fixture.
    await createFoldIndexingTool(svc as never).execute("2", {
      action: "pause", scope: "all", confirm_all: true,
    });
    expect(svc.pause).toHaveBeenCalled();
  });
});

describe("fold_status unindexed block", () => {
  it("hands the agent the counts, a capped file list and a legend for the reasons present", async () => {
    const { writeFoldUnindexedEntries, buildFoldUnindexedBlockFromReport, resetFoldUnindexedCacheForTests } =
      await import("../../runtime/src/knowledge/fold-unindexed.js");
    resetFoldUnindexedCacheForTests();
    const files = Array.from({ length: 25 }, (_, index) => ({
      path: `exports/chat-${index}.json`,
      size: 40_000_000,
      reason: "file_too_large",
      last_attempt: null,
      job_id: null,
    }));
    writeFoldUnindexedEntries([
      {
        runtimeId: "r-1",
        project: { id: "p-1", slug: "train-the-brain", name: "train-the-brain" },
        block: buildFoldUnindexedBlockFromReport({
          projectName: "train-the-brain",
          report: {
            files_seen: 747,
            files_indexed: 722,
            files_skipped: 25,
            files_failed: 0,
            unindexed: files,
            page: { page: 0, limit: 200, total: 25, has_more: false },
            last_jobs: { index: null, reindex: null },
            heal: null,
            verdict: "degraded",
          },
        }),
      },
    ]);

    const svc = {
      ...service(),
      list: vi.fn(async () => ({ items: [{ runtime_id: "r-1", project: { id: "p-1", name: "train-the-brain" } }] })),
      health: vi.fn(async () => ({ items: [] })),
    };
    const out = payload(await createFoldStatusTool(svc as never).execute("1", { scope: "all" })) as Payload & {
      unindexed?: Array<Record<string, unknown>>;
    };

    const block = out.unindexed?.[0] as Record<string, any>;
    expect(block.actionable).toBe(25);
    expect(block.summary).toBe("25 files not indexed in train-the-brain: 25 over the size limit.");
    // Capped at twenty with the remainder counted, so a corpus with hundreds of
    // unindexed files cannot fill a reply nobody can read.
    expect(block.files).toHaveLength(20);
    expect(block.more).toBe(5);
    // A legend only for reasons that actually appear.
    expect(Object.keys(block.reason_legend)).toEqual(["file_too_large"]);
    expect(block.detail).toBe("Fold reported the file list.");
    resetFoldUnindexedCacheForTests();
  });

  it("says the server cannot list the files rather than showing an empty list", async () => {
    const { writeFoldUnindexedEntries, buildFoldUnindexedBlockFromStats, resetFoldUnindexedCacheForTests } =
      await import("../../runtime/src/knowledge/fold-unindexed.js");
    resetFoldUnindexedCacheForTests();
    writeFoldUnindexedEntries([
      {
        runtimeId: "r-1",
        project: { id: "p-1", slug: "corpus", name: "corpus" },
        block: buildFoldUnindexedBlockFromStats({
          projectName: "corpus",
          stats: null,
          status: { filesystem: { indexable_files_estimate: 745, indexed_files_count: 722 } },
          lastJob: null,
        }),
      },
    ]);

    const svc = {
      ...service(),
      list: vi.fn(async () => ({ items: [{ runtime_id: "r-1", project: { id: "p-1", name: "corpus" } }] })),
      health: vi.fn(async () => ({ items: [] })),
    };
    const out = payload(await createFoldStatusTool(svc as never).execute("1", { scope: "all" })) as Payload & {
      unindexed?: Array<Record<string, any>>;
    };

    expect(out.unindexed?.[0].actionable).toBe(23);
    expect(out.unindexed?.[0].files).toEqual([]);
    expect(out.unindexed?.[0].detail).toMatch(/does not report a file list yet/u);
    resetFoldUnindexedCacheForTests();
  });

  it("says nothing about an index with nothing actionable", async () => {
    const { resetFoldUnindexedCacheForTests } = await import("../../runtime/src/knowledge/fold-unindexed.js");
    resetFoldUnindexedCacheForTests();
    const svc = {
      ...service(),
      list: vi.fn(async () => ({ items: [{ runtime_id: "r-1", project: { id: "p-1", name: "clean" } }] })),
      health: vi.fn(async () => ({ items: [] })),
    };
    const out = payload(await createFoldStatusTool(svc as never).execute("1", { scope: "all" }));
    expect("unindexed" in out).toBe(false);
  });
});
