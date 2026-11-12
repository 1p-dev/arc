import { describe, expect, it } from "vitest";
import type { FoldSearchResult } from "../knowledge/fold-client.js";
import { createFoldBackend, hitFromFoldResult, type FoldBackendClient } from "./fold-backend.js";
import { sourceBackendKind } from "./source-backend.js";

function foldResult(over: Partial<FoldSearchResult>): FoldSearchResult {
  return {
    id: "m1",
    content: "",
    snippet: "",
    score: 0.5,
    strength: 0,
    combined_score: 0.5,
    metadata: {},
    created_at: "2026-11-01T00:00:00Z",
    ...over,
  };
}

function clientWith(over: Partial<FoldBackendClient>): FoldBackendClient {
  return {
    search: async () => ({ query: "", results: [] }),
    readFile: async () => "",
    ...over,
  };
}

describe("a source's backend is the one its stored config names", () => {
  it("reads a row with no backend as bundled Fold, so rows older than Fold Spaces keep working", () => {
    expect(sourceBackendKind({ config: { slug: "docs", projectId: "p1" } })).toBe("fold");
    expect(sourceBackendKind({ config: null })).toBe("fold");
    expect(sourceBackendKind({ config: { backend: "something-else" } })).toBe("fold");
  });

  it("reads fold-spaces only when the config says so", () => {
    expect(sourceBackendKind({ config: { backend: "fold-spaces", slug: "notes" } })).toBe("fold-spaces");
  });
});

describe("a bundled Fold hit keeps every fact the search row is built from", () => {
  it("takes the path from metadata, the ranked score, the span and the origin", () => {
    const hit = hitFromFoldResult(
      foldResult({
        title: "Configuration",
        content: "full text",
        snippet: "cut text",
        score: 0.4,
        combined_score: 0.7,
        metadata: { file_path: "docs/config.md" },
        line_start: 12,
        line_end: 40,
        source: "file",
      }),
    );
    expect(hit).toEqual({
      filePath: "docs/config.md",
      title: "Configuration",
      text: "full text",
      score: 0.7,
      lineStart: 12,
      lineEnd: 40,
      createdAt: "2026-11-01T00:00:00Z",
      origin: "file",
      sections: [],
    });
  });

  it("falls back to the snippet when the hit has no content, and to no path for a memory that is not a file", () => {
    const hit = hitFromFoldResult(foldResult({ snippet: "cut text", metadata: { file_path: 7 } }));
    expect(hit.text).toBe("cut text");
    expect(hit.filePath).toBeUndefined();
  });

  it("gives a grouped section its match-centred snippet before its content", () => {
    const hit = hitFromFoldResult(
      foldResult({
        related_sections: [
          foldResult({
            title: "Ports",
            content: "whole section",
            snippet: "the match",
            combined_score: 0.6,
            line_start: 50,
          }),
          foldResult({ content: "only content", score: 0.3, combined_score: undefined as unknown as number }),
        ],
      }),
    );
    expect(hit.sections).toEqual([
      { title: "Ports", lineStart: 50, score: 0.6, text: "the match" },
      { score: 0.3, text: "only content" },
    ]);
  });
});

describe("the bundled Fold backend asks one project", () => {
  it("searches the project it was built for with the caller's limits and dates", async () => {
    const calls: unknown[][] = [];
    const backend = createFoldBackend(
      clientWith({
        search: async (...args) => {
          calls.push(args);
          return { query: "q", results: [foldResult({ content: "x" })] };
        },
      }),
      "project-1",
    );
    const gate = { priority: 1 } as never;
    const hits = await backend.search({ query: "q", limit: 15, after: "2026-01-01T00:00:00Z" }, gate);
    expect(calls).toEqual([["project-1", { query: "q", limit: 15, after: "2026-01-01T00:00:00Z" }, gate]]);
    expect(hits).toHaveLength(1);
    expect(backend.kind).toBe("fold");
    expect(backend.capabilities.dateFilter).toBe(true);
  });

  it("answers null for a file the project does not hold, so the caller can try the next candidate path", async () => {
    const backend = createFoldBackend(
      clientWith({
        readFile: async (_project, filePath) => {
          throw new Error(`Fold file read failed (404): ${filePath}`);
        },
      }),
      "project-1",
    );
    await expect(backend.readFile("missing.md")).resolves.toBeNull();
  });

  it("throws every other read failure, so an outage is never reported as a missing file", async () => {
    const backend = createFoldBackend(
      clientWith({
        readFile: async () => {
          throw new Error("Fold file read failed (503): upstream");
        },
      }),
      "project-1",
    );
    await expect(backend.readFile("a.md")).rejects.toThrow("(503)");
  });
});
