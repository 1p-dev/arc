/**
 * `fold_status {scope:"all"}` is a listing, not a dump.
 *
 * Measured on mai (2026-09-12, 88 sources): one call returned ~138,000 tokens
 * and, because a tool result joins the cached prefix, wrote $5.37 of 1h cache
 * in a single $5.92 turn. The payload was the whole inventory with its
 * associations, a health object per project, and the per-file unindexed detail
 * for each. An agent asking "which of my indexes need attention" needs one line
 * per index.
 *
 * These cases pin the shape, the cap and the SIZE: the reply for 87 sources is
 * measured here so the number cannot drift back without a test saying so.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetFoldUnindexedCacheForTests,
  writeFoldUnindexedEntries,
  type FoldUnindexedEntry,
} from "../../runtime/src/knowledge/fold-unindexed.js";
import {
  capFoldStatusListing,
  createFoldStatusTool,
  FOLD_STATUS_ALL_REPLY_CHAR_CAP,
  foldStatusListingLine,
} from "../../runtime/src/knowledge/fold-runtime/status-tool.js";
import type { FoldRuntimeItem } from "../../runtime/src/knowledge/fold-runtime/service.js";

function replyText(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0]!.text;
}

function payload(result: unknown): Record<string, unknown> {
  return JSON.parse(replyText(result)) as Record<string, unknown>;
}

function item(overrides: Partial<FoldRuntimeItem> & { runtime_id: string; name: string }): FoldRuntimeItem {
  return {
    runtime_id: overrides.runtime_id,
    project: { id: `${overrides.runtime_id}-p`, slug: overrides.name.toLowerCase(), name: overrides.name },
    available: overrides.available ?? true,
    reason: overrides.reason ?? null,
    stale_ref: null,
    mutation_allowed: true,
    memory_count: 12,
    associations: {
      projects: [{ id: "proj-1", name: "A project this index is attached to" }],
      memories: [{ slug: "mem-1", name: "A memory space" }],
      workspaces: [],
      sources: [{ id: "src-1", name: "A context source" }],
    },
  };
}

/** A cache block with only the fields the listing reads; the rest never reach it. */
function block(overrides: { verdict?: string | null; actionable?: number; retrying?: number }) {
  return {
    seen: 400,
    indexed: 380,
    skipped: 12,
    failed: 8,
    byReason: { file_too_large: 3, binary_file: 5 },
    byReasonComplete: true,
    byStage: {},
    unaccounted: 0,
    actionable: overrides.actionable ?? 0,
    retrying: overrides.retrying ?? 0,
    notSent: 0,
    // The per-file detail is the expensive half, and `all` must never carry it.
    files: Array.from({ length: 20 }, (_index, position) => ({
      path: `some/long/path/to/a/file-that-fold-could-not-index-${position}.md`,
      size: 26_214_400,
      reason: "file_too_large",
      failure_stage: null,
      transient: false,
      origin: "indexer",
      last_attempt: "2026-09-12T09:57:44Z",
    })),
    filesTotal: 40,
    hasMore: true,
    verdict: overrides.verdict === undefined ? "healthy" : overrides.verdict,
    summary: "Some files were not indexed.",
    retryingSummary: null,
    source: "health_report",
    checkedAt: "2026-09-12T12:30:06.053Z",
    healHistory: [],
    lastIndexJob: null,
    lastReindexJob: null,
  } as unknown as FoldUnindexedEntry["block"];
}

function serviceFor(items: FoldRuntimeItem[]) {
  return {
    list: vi.fn(async () => ({ items, total: items.length, configured: true })),
    health: vi.fn(async () => ({ items: [], totals: { requested: 0, succeeded: 0, unavailable: 0 } })),
    usage: vi.fn(async () => ({
      items: items.map((row) => ({ runtime_id: row.runtime_id, ok: true, project: row.project })),
      aggregate: { from: null, until: null, totals: { total_tokens: 7 }, daily: [], included: 1, unavailable: 0 },
    })),
  };
}

/** mai's own shape: 87 indexes, ten of them degraded, one carrying 1,168 files. */
function maiInventory(): { items: FoldRuntimeItem[]; entries: FoldUnindexedEntry[] } {
  const items: FoldRuntimeItem[] = [];
  const entries: FoldUnindexedEntry[] = [];
  for (let index = 0; index < 87; index++) {
    const runtimeId = `fold_${index.toString(16).padStart(24, "0")}`;
    const name = index === 0 ? "Player One" : `Search index number ${index}`;
    const row = item({ runtime_id: runtimeId, name });
    items.push(row);
    entries.push({
      runtimeId,
      project: row.project,
      block: block(
        index === 0
          ? { verdict: "degraded", actionable: 1168 }
          : index < 10
            ? { verdict: "degraded", actionable: index, retrying: 1 }
            : { verdict: "healthy" },
      ),
    });
  }
  return { items, entries };
}

describe("foldStatusListingLine", () => {
  it("says what an index is, whether it answers, and whether anything needs doing", () => {
    expect(
      foldStatusListingLine(item({ runtime_id: "fold_a", name: "Player One" }), block({ verdict: "degraded", actionable: 1168 })),
    ).toBe("fold_a | Player One | available | degraded | 1168 actionable");
  });

  it("leaves out the counters that are zero", () => {
    expect(foldStatusListingLine(item({ runtime_id: "fold_b", name: "Tala" }), block({}))).toBe(
      "fold_b | Tala | available | healthy",
    );
  });

  it("names why an index does not answer", () => {
    expect(
      foldStatusListingLine(
        item({ runtime_id: "fold_c", name: "Gone", available: false, reason: "project_missing" }),
        null,
      ),
    ).toBe("fold_c | Gone | unavailable (project_missing) | not checked yet");
  });

  it("says 'not checked yet' rather than 'healthy' for an index the sweep has not read", () => {
    // The two are different answers and only one of them is safe to show.
    expect(foldStatusListingLine(item({ runtime_id: "fold_d", name: "New" }), null)).toContain("not checked yet");
  });

  it("counts retries separately from the files that need a person", () => {
    expect(
      foldStatusListingLine(item({ runtime_id: "fold_e", name: "Busy" }), block({ actionable: 2, retrying: 5 })),
    ).toBe("fold_e | Busy | available | healthy | 2 actionable | 5 retrying");
  });
});

describe("capFoldStatusListing", () => {
  it("keeps everything that fits", () => {
    const lines = ["a".repeat(50), "b".repeat(50)];
    expect(capFoldStatusListing(lines, 1000)).toEqual({ listed: lines, more: 0 });
  });

  it("stops at the budget and counts what it left out", () => {
    const lines = Array.from({ length: 100 }, (_value, index) => `line-${index}`.padEnd(88, "."));
    const capped = capFoldStatusListing(lines, 1000);
    expect(capped.listed.length).toBe(10);
    expect(capped.more).toBe(90);
    expect(capped.listed.length + capped.more).toBe(100);
  });
});

describe("fold_status scope all", () => {
  beforeEach(() => {
    resetFoldUnindexedCacheForTests();
  });

  afterEach(() => {
    resetFoldUnindexedCacheForTests();
  });

  it("answers one line per index plus the totals, and nothing else", async () => {
    const { items, entries } = maiInventory();
    writeFoldUnindexedEntries(entries.slice(0, 3));
    const svc = serviceFor(items.slice(0, 3));
    const body = payload(await createFoldStatusTool(svc as never).execute("1", { scope: "all" }));

    expect(body.ok).toBe(true);
    expect(body.indexes).toHaveLength(3);
    expect((body.indexes as string[])[0]).toBe(
      "fold_000000000000000000000000 | Player One | available | degraded | 1168 actionable",
    );
    expect(body.totals).toEqual({
      sources: 3,
      available: 3,
      unavailable: 0,
      not_checked: 0,
      with_actionable_files: 3,
      actionable_files: 1168 + 1 + 2,
      retrying_files: 2,
    });
    // The dump's three ingredients, gone.
    expect(body.health).toBeUndefined();
    expect(body.unindexed).toBeUndefined();
    expect(replyText({ content: [{ text: JSON.stringify(body) }] })).not.toContain("file-that-fold-could-not-index");
    expect(JSON.stringify(body)).not.toContain("A context source");
  });

  it("never reads Fold for the listing: no health fan-out, no per-index usage rows", async () => {
    const { items, entries } = maiInventory();
    writeFoldUnindexedEntries(entries);
    const svc = serviceFor(items);
    await createFoldStatusTool(svc as never).execute("1", { scope: "all" });
    expect(svc.health).not.toHaveBeenCalled();

    const withUsage = payload(await createFoldStatusTool(svc as never).execute("2", {
      scope: "all",
      include_usage: true,
    }));
    // The aggregate only. 87 per-index usage rows would rebuild the dump.
    expect(withUsage.usage).toMatchObject({ totals: { total_tokens: 7 } });
    expect((withUsage.usage as Record<string, unknown>).items).toBeUndefined();
  });

  it("fits 87 sources inside the cap, and states the size it lands at", async () => {
    const { items, entries } = maiInventory();
    writeFoldUnindexedEntries(entries);
    const out = await createFoldStatusTool(serviceFor(items) as never).execute("1", { scope: "all" });
    const text = replyText(out);

    // The number the report quotes: 8,059 characters, roughly 2,000 tokens,
    // for mai's own 87 sources through the real tool body. The call this
    // replaces was ~138,000 tokens. The band is deliberately narrow so a
    // field creeping back into the line fails here rather than on a bill.
    expect(text.length).toBeLessThanOrEqual(FOLD_STATUS_ALL_REPLY_CHAR_CAP);
    expect(text.length).toBeGreaterThan(6_000);
    expect(text.length).toBeLessThan(9_000);
    expect(payload(out).indexes).toHaveLength(87);
    expect(payload(out).more_sources).toBeUndefined();
  });

  it("truncates a listing that will not fit and says how many it did not name", async () => {
    const items = Array.from({ length: 400 }, (_value, index) =>
      item({ runtime_id: `fold_${index.toString(16).padStart(24, "0")}`, name: `Search index number ${index}` }),
    );
    const out = await createFoldStatusTool(serviceFor(items) as never).execute("1", { scope: "all" });
    const body = payload(out);

    expect(replyText(out).length).toBeLessThanOrEqual(FOLD_STATUS_ALL_REPLY_CHAR_CAP);
    expect((body.indexes as string[]).length).toBeLessThan(400);
    expect((body.indexes as string[]).length + (body.more_sources as number)).toBe(400);
    expect((body.totals as Record<string, number>).sources).toBe(400);
  });

  it("tells the agent where the detail is", async () => {
    const { items } = maiInventory();
    const body = payload(await createFoldStatusTool(serviceFor(items.slice(0, 2)) as never).execute("1", {
      scope: "all",
    }));
    expect(String(body.detail)).toContain("scope one");
  });

  it("still gives scope one the full detail", async () => {
    const { items, entries } = maiInventory();
    writeFoldUnindexedEntries(entries);
    const svc = serviceFor(items);
    const body = payload(
      await createFoldStatusTool(svc as never).execute("1", { scope: "one", runtime_id: items[0].runtime_id }),
    );

    expect(svc.health).toHaveBeenCalledWith([items[0].runtime_id]);
    expect(body.health).toBeDefined();
    expect(body.indexes).toHaveLength(1);
    const unindexed = body.unindexed as Array<Record<string, unknown>>;
    expect(unindexed).toHaveLength(1);
    expect((unindexed[0].files as unknown[]).length).toBe(20);
  });
});
