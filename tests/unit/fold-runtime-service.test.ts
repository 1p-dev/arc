import { describe, expect, it } from "vitest";

import {
  aggregateFoldRuntimeUsage,
  foldRuntimeId,
  mapFoldRuntimeWithConcurrency,
  sanitiseFoldRuntimeError,
  type FoldRuntimeUsageItem,
} from "../../easyclaw/src/knowledge/fold-runtime/service.js";
import { FoldApiError } from "../../easyclaw/src/knowledge/fold-client.js";

function usageItem(
  runtimeId: string,
  date: string,
  values: {
    total: number;
    llm: number;
    semantic: number;
    indexing: number;
    search: number;
  },
): FoldRuntimeUsageItem {
  const counters = {
    input_tokens: values.total, // secret-scan-ok: usage metric
    output_tokens: 0, // secret-scan-ok: usage metric
    total_tokens: values.total, // secret-scan-ok: usage metric
    llm_tokens: values.llm, // secret-scan-ok: usage metric
    semantic_tokens: values.semantic, // secret-scan-ok: usage metric
    indexing_tokens: values.indexing, // secret-scan-ok: usage metric
    search_tokens: values.search, // secret-scan-ok: usage metric
    other_tokens: 0, // secret-scan-ok: usage metric
    requests: 1,
    estimated_requests: 0,
  };
  return {
    runtime_id: runtimeId,
    ok: true,
    project: { id: runtimeId, slug: runtimeId, name: runtimeId },
    usage: {
      from: `${date}T00:00:00Z`,
      until: `${date}T23:59:59Z`,
      totals: counters,
      daily: [{ date, ...counters }],
    },
  };
}

describe("Fold runtime service primitives", () => {
  it("normalises endpoint identity while keeping different endpoints distinct", () => {
    expect(foldRuntimeId("https://FOLD.example.test:443/", "project-id")).toBe(
      foldRuntimeId("https://fold.example.test", "project-id"),
    );
    expect(foldRuntimeId("https://one.example.test", "project-id")).not.toBe(
      foldRuntimeId("https://two.example.test", "project-id"),
    );
  });

  it("aggregates UTC days and parallel token breakdowns without adding them together", () => {
    const aggregate = aggregateFoldRuntimeUsage([
      usageItem("one", "2026-07-29", {
        total: 100,
        llm: 60,
        semantic: 40,
        indexing: 80,
        search: 20,
      }),
      usageItem("two", "2026-07-29", {
        total: 50,
        llm: 20,
        semantic: 30,
        indexing: 10,
        search: 40,
      }),
      {
        runtime_id: "unavailable",
        ok: false,
        project: { id: "unavailable", slug: null, name: "Unavailable" },
        error: { code: "unavailable", message: "Unavailable." },
      },
    ]);

    expect(aggregate.totals).toMatchObject({
      total_tokens: 150,
      llm_tokens: 80,
      semantic_tokens: 70,
      indexing_tokens: 90,
      search_tokens: 60,
    });
    expect(aggregate.daily).toHaveLength(1);
    expect(aggregate.daily[0].total_tokens).toBe(150);
    expect(aggregate).toMatchObject({ included: 2, unavailable: 1 });
  });

  it("bounds concurrent bulk work and preserves input order", async () => {
    let active = 0;
    let maximum = 0;
    const output = await mapFoldRuntimeWithConcurrency(
      [1, 2, 3, 4, 5, 6],
      2,
      async (value) => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, value % 2 === 0 ? 2 : 1));
        active -= 1;
        return value * 10;
      },
    );

    expect(maximum).toBe(2);
    expect(output).toEqual([10, 20, 30, 40, 50, 60]);
  });

  it("maps security-relevant Fold statuses without returning raw diagnostics", () => {
    const error = new FoldApiError({
      status: 403,
      code: "FORBIDDEN",
      method: "PUT",
      path: "/projects/id/pause",
      message: "raw diagnostic",
    });

    expect(sanitiseFoldRuntimeError(error)).toEqual({
      code: "read_only",
      message: "This search index is available with read-only access.",
    });
  });
});
