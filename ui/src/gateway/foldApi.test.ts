import { describe, expect, it, vi } from "vitest";

import type { GatewayClient } from "@/gateway/client";
import { createFoldApi } from "@/gateway/foldApi";

describe("Fold API", () => {
  it("normalises the runtime inventory, health and usage contract", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          configured: true,
          total: 1,
          items: [
            {
              runtime_id: "runtime-1",
              project: { id: "fold-1", slug: "project-one", name: "Project One" },
              available: true,
              mutation_allowed: false,
              memory_count: 12,
              associations: {
                projects: [{ id: "player-one-1", name: "Player One Project" }],
                memories: [{ slug: "memory-one", name: "Memory One" }],
                workspaces: [],
                sources: [],
              },
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          items: [
            {
              runtime_id: "runtime-1",
              ok: true,
              health: {
                status: "indexing",
                indexing: {
                  processed_items: 3,
                  total_items: 12,
                  progress_percent: 25,
                  last_indexed_at: "2026-07-30T12:00:00Z",
                  token_usage: { total_tokens: 240 },
                },
                errors: { issues: [] },
              },
              stats: { total_memories: 12, files_skipped: 4, skipped_by_reason: { tiny_file: 3, no_chunks: 1 } },
            },
          ],
          totals: { requested: 1, succeeded: 1, unavailable: 0 },
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          items: [
            {
              runtime_id: "runtime-1",
              ok: true,
              usage: {
                from: "2026-07-29T12:00:00Z",
                until: "2026-07-30T12:00:00Z",
                totals: {
                  total_tokens: 500,
                  indexing_tokens: 400,
                  search_tokens: 100,
                  requests: 4,
                },
                daily: [],
              },
            },
          ],
          aggregate: {
            totals: {
              total_tokens: 500,
              indexing_tokens: 400,
              search_tokens: 100,
              requests: 4,
            },
            included: 1,
            unavailable: 0,
          },
        },
      });
    const api = createFoldApi({ request } as unknown as GatewayClient);

    const inventory = await api.listRuntime();
    expect(inventory.items[0]).toMatchObject({
      runtime_id: "runtime-1",
      project_id: "fold-1",
      name: "Project One",
      mutation_allowed: false,
      associations: {
        memory_spaces: [{ slug: "memory-one", title: "Memory One" }],
      },
    });

    const health = await api.getRuntimeHealth(["runtime-1"]);
    expect(health.items[0]).toMatchObject({
      files_skipped: 4,
      skipped_by_reason: { tiny_file: 3, no_chunks: 1 },
      status: "indexing",
      memory_count: 12,
      last_indexed: "2026-07-30T12:00:00Z",
      progress: { completed: 3, total: 12, percent: 25 },
    });

    const usage = await api.getRuntimeUsage("24h", ["runtime-1"]);
    expect(usage.items[0].usage).toMatchObject({
      total_tokens: 500,
      indexing_tokens: 400,
      search_tokens: 100,
      requests: 4,
    });
    expect(usage.aggregate.total_tokens).toBe(500);
  });

  it("sends the server-side full re-index confirmation", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: { job_id: "job-1", status: "queued", message: "Queued" },
    });
    const api = createFoldApi({ request } as unknown as GatewayClient);

    await api.reindexWorkspace("workspace-1", true, true);

    expect(request).toHaveBeenCalledWith("fold.reindex", {
      workspaceId: "workspace-1",
      force: true,
      confirm_full_reindex: true,
    });
  });

  it("normalises the nested Memory Space runtime health item", async () => {
    const request = vi.fn().mockResolvedValue({
      ok: true,
      payload: {
        status: {
          status: "live",
          fold_project: "memory-one",
          fold_project_id: "fold-1",
          shared_with_workspace: false,
          project_slug: "memory-one",
          root_path: null,
          memory_count: 12,
        },
        runtime_id: "runtime-1",
        runtime_health: {
          runtime_id: "runtime-1",
          ok: true,
          project: { id: "fold-1", slug: "memory-one", name: "Memory One" },
          health: {
            status: "indexing",
            indexing: {
              processed_items: 3,
              total_items: 12,
              progress_percent: 25,
              token_usage: { total_tokens: 240 },
            },
            errors: { issues: [] },
          },
          stats: { total_memories: 12 },
        },
      },
    });
    const api = createFoldApi({ request } as unknown as GatewayClient);

    const status = await api.getMemoryStatus("memory-one");

    expect(status.runtime_health).toMatchObject({
      runtime_id: "runtime-1",
      status: "indexing",
      memory_count: 12,
      progress: { completed: 3, total: 12, percent: 25 },
      indexing: { token_usage: { total_tokens: 240 } },
    });
  });
});

describe("describeFoldSkipReasons", () => {
  it("labels known reasons, falls back to the raw reason, and returns undefined for nothing to say", async () => {
    const { describeFoldSkipReasons } = await import("./foldApi");
    expect(describeFoldSkipReasons({ tiny_file: 2, no_chunks: 1 })).toBe(
      "2 too small to index, 1 no indexable sections",
    );
    expect(describeFoldSkipReasons({ future_reason: 3 })).toBe("3 future reason");
    expect(describeFoldSkipReasons({ tiny_file: 0 })).toBeUndefined();
    expect(describeFoldSkipReasons(null)).toBeUndefined();
    expect(describeFoldSkipReasons(undefined)).toBeUndefined();
  });
});
