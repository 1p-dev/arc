import { describe, expect, it } from "vitest";
import { SourceNotSearchedError, type UnifiedResult } from "../context-search-shared.js";
import { runPlannedSources } from "./run.js";
import type { PlannedSource, SearchSource, SourceQuery } from "./types.js";

/**
 * The run asks every planned source for every angle that carries what the
 * source needs, and accounts for each answer: rows, nothing, not searched or
 * failed. A source that plugs into the registry gets exactly this, with no
 * line in the run about it.
 */

function source(ref: string, overrides: Partial<SearchSource> = {}): SearchSource {
  return {
    ref,
    provider: "this instance",
    bucket: "full text",
    limitName: "fts5",
    needs: "keywords",
    dateFilter: true,
    own: false,
    billed: "automatic",
    deadlineMs: 1000,
    gated: false,
    search: async (query) => [{ provider: ref, path: `${ref}:${query.keywords}`, snippet: "" }],
    ...overrides,
  };
}

const planned = (...sources: SearchSource[]): PlannedSource[] => sources.map((s) => ({ source: s, limit: 3 }));
const ANGLES: SourceQuery[] = [
  { query: "how do we deploy", keywords: "deploy" },
  { query: "release steps", keywords: "release steps" },
];

describe("the source run", () => {
  it("asks each source in every angle that carries what it needs, in plan order", async () => {
    const asked: string[] = [];
    const record = (ref: string) => async (query: SourceQuery, limit: number) => {
      asked.push(`${ref}:${query.query ?? query.keywords}:${limit}`);
      return [];
    };
    await runPlannedSources(
      planned(
        source("keywords", { search: record("keywords") }),
        source("semantic", { needs: "query", search: record("semantic") }),
      ),
      [{ keywords: "deploy" }, { query: "release steps", keywords: "release steps" }],
    );
    expect(asked).toEqual(["keywords:deploy:3", "keywords:release steps:3", "semantic:release steps:3"]);
  });

  it("stamps each hit with the bucket its source declares, angle by angle", async () => {
    const run = await runPlannedSources(planned(source("chat-meaning", { bucket: "memory" })), ANGLES);
    expect(run.buckets.map((bucket) => bucket.results.map((hit) => [hit.path, hit.bucket]))).toEqual([
      [["chat-meaning:deploy", "memory"]],
      [["chat-meaning:release steps", "memory"]],
    ]);
  });

  it("tells ran with rows, ran empty, not searched and failed apart", async () => {
    const run = await runPlannedSources(
      planned(
        source("rows"),
        source("empty", { search: async () => [] }),
        source("refused", {
          search: async () => {
            throw new SourceNotSearchedError("this source cannot yet bound a search by date");
          },
        }),
        source("broken", {
          search: async () => {
            throw new Error("index unavailable");
          },
        }),
      ),
      [ANGLES[0]],
    );
    expect([...run.strandRan]).toEqual(["rows", "empty"]);
    expect([...run.strandReturnedRows]).toEqual(["rows"]);
    expect(run.rejectedLabels).toEqual(["refused", "broken"]);
    expect(run.buckets[0].errors).toEqual([
      "[refused] not searched: this source cannot yet bound a search by date",
      "[broken] error: index unavailable",
    ]);
  });

  it("stops waiting for an in-process source at its deadline, and leaves a gated one to its own", async () => {
    const never = () => new Promise<UnifiedResult[]>(() => {});
    const late = (rows: UnifiedResult[]) =>
      new Promise<UnifiedResult[]>((resolve) => setTimeout(() => resolve(rows), 60));
    const run = await runPlannedSources(
      planned(
        source("slow", { deadlineMs: 20, search: never }),
        source("gated", {
          deadlineMs: 20,
          gated: true,
          search: () => late([{ provider: "gated", path: "g", snippet: "" }]),
        }),
      ),
      [ANGLES[0]],
    );
    expect(run.buckets[0].errors).toEqual(["[slow] timed out (20ms)"]);
    expect(run.buckets[0].results.map((hit) => hit.path)).toEqual(["g"]);
  });

  it("runs nothing for an angle with neither a query nor keywords", async () => {
    const run = await runPlannedSources(planned(source("rows")), [{ keywords: "" }]);
    expect(run.buckets).toEqual([{ query: undefined, keywords: "", results: [], errors: [] }]);
    expect(run.strandRan.size).toBe(0);
  });
});
