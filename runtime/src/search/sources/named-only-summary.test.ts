import { describe, expect, it } from "vitest";
import type { FanOutRan } from "../context-search-fanout.js";
import { labelledEntry } from "../context-search-format.js";
import { notSearchedNote } from "../context-search-ranked.js";
import { formatNamedOnlySummary } from "./named-only-summary.js";

function fan(overrides: Partial<FanOutRan>): FanOutRan {
  return {
    kind: "ran",
    startTime: 0,
    buckets: [],
    skipped: [],
    strandRan: new Set(),
    strandReturnedRows: new Set(),
    rejectedLabels: [],
    backpressureSkips: 0,
    foldSources: [],
    trimmedSources: [],
    unusableSourceIds: [],
    searchedSourceCount: 0,
    foldRoots: new Map(),
    ignoredSourceIds: [],
    namedSourceIds: new Set(),
    sourceRefs: new Map(),
    spaceLabels: new Map(),
    resourceSnapshot: { memories: [], workspaces: [], memoryProvenanceByFoldSlug: new Map() },
    ...overrides,
  };
}

describe("formatNamedOnlySummary", () => {
  it("returns null when no named-only sources were omitted", () => {
    expect(formatNamedOnlySummary({ count: 0, surface: "agent" })).toBeNull();
    expect(formatNamedOnlySummary({ count: -1, surface: "operator" })).toBeNull();
  });

  it("formats compact agent summaries pointing to the read-only named_sources action", () => {
    expect(formatNamedOnlySummary({ count: 1, surface: "agent", kinds: ["memory_spaces"] })).toBe(
      '1 named-only memory space (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
    expect(formatNamedOnlySummary({ count: 45, surface: "agent", kinds: ["memory_spaces"] })).toBe(
      '45 named-only memory spaces (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
    expect(formatNamedOnlySummary({ count: 2, surface: "agent", kinds: ["sources"] })).toBe(
      '2 named-only Fold sources (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
    expect(formatNamedOnlySummary({ count: 1, surface: "agent", kinds: ["workspaces"] })).toBe(
      '1 named-only workspace (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
    expect(formatNamedOnlySummary({ count: 3, surface: "agent", kinds: ["workspaces", "memory_spaces"] })).toBe(
      '3 named-only sources (list refs with context_search({ action: "named_sources" }), then pass in `sources`)',
    );
  });

  it("formats compact operator/MCP summaries pointing to memory_spaces, never a native action", () => {
    const one = formatNamedOnlySummary({ count: 1, surface: "operator" });
    const many = formatNamedOnlySummary({ count: 23, surface: "operator" });

    expect(one).toBe("1 named-only memory space (call memory_spaces for refs, then pass in `sources`)");
    expect(many).toBe("23 named-only memory spaces (call memory_spaces for refs, then pass in `sources`)");
    expect(many).not.toContain("context_connections");
    expect(many).not.toContain("named_sources");
    expect(many).not.toContain('action: "sources"');
  });

  it("passes cleanly through notSearchedNote and labelledEntry alongside actionable warnings", () => {
    const summary = formatNamedOnlySummary({ count: 45, surface: "agent", kinds: ["memory_spaces"] })!;
    const note = notSearchedNote(
      fan({
        buckets: [{ results: [], errors: ["[fold:broken] error: 500"] }],
        skipped: ["skills (no timestamp support)", "tools (no timestamp support)", summary],
      }),
    );

    expect(note).toBe(`Not searched: [fold:broken] error: 500; skills, tools (no timestamp support); ${summary}`);
    expect(labelledEntry(summary, new Map())).toBe(summary);
  });
});
