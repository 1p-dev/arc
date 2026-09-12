/**
 * The Fold summary label (operator ruling 2026-09-12): a result set that
 * carries any Fold hit opens with one line saying the hits are index
 * summaries and that the span must be read before a specific is quoted.
 * Nothing is expanded on the search path; the agent has the read tool and
 * the line range. A result set with no Fold hit carries no such line.
 */
import { describe, expect, it } from "vitest";

import { FOLD_SUMMARY_LABEL, formatResults } from "../../runtime/src/search/context-search-format.js";
import type { UnifiedResult } from "../../runtime/src/search/context-search-shared.js";

function format(results: UnifiedResult[]): string {
  return formatResults({
    buckets: [{ query: "refund window", results, errors: [] }],
    results,
    skipped: [],
    elapsed: 12,
    agentId: "main",
    foldRootPathBySlug: new Map(),
    memoryProvenanceByFoldSlug: new Map(),
    detail: false,
  });
}

const foldHit: UnifiedResult = {
  provider: "fold:train-the-brain",
  path: "xSupport/analysis/refund-policy.md:1-40",
  snippet: "Refund policy evolution and the current windows for the two products.",
  score: 0.78,
  filePath: "xSupport/analysis/refund-policy.md",
  lineStart: 1,
  lineEnd: 40,
};

const skillHit: UnifiedResult = {
  provider: "skills",
  path: "skill:refund-handling",
  snippet: "How to answer a refund question.",
  score: 0.5,
};

describe("the Fold summary label", () => {
  it("opens a result set that carries a Fold hit, once, before the groups", () => {
    const text = format([foldHit, skillHit]);
    expect(text).toContain(FOLD_SUMMARY_LABEL);
    expect(text.split(FOLD_SUMMARY_LABEL)).toHaveLength(2);
    expect(text.indexOf(FOLD_SUMMARY_LABEL)).toBeLessThan(text.indexOf("[fold:train-the-brain]"));
  });

  it("names the pointer the agent must follow, not an expansion", () => {
    expect(FOLD_SUMMARY_LABEL).toContain("read path:lines");
    expect(FOLD_SUMMARY_LABEL).toContain("number, date, URL, quote or name");
    const text = format([foldHit]);
    expect(text).not.toContain("expanded");
  });

  it("is absent when no hit came from Fold", () => {
    const text = format([skillHit]);
    expect(text).not.toContain(FOLD_SUMMARY_LABEL);
    expect(text).toContain("Skill matches are candidates.");
  });
});
