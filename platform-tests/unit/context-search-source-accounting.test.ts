/**
 * context_search source accounting -- issue #676.
 *
 * The defect: a pinned Fold source produced nothing and the tool reported
 * success. The result was indistinguishable from "that Memory Space has
 * nothing relevant", so an agent asked a documentation question, got nothing,
 * and answered from inference.
 *
 * These pins state the contract the fix owes, for EVERY provider strand and
 * not only Fold: a strand that ran and matched nothing says so; a strand that
 * never ran says so with its reason; a strand that failed keeps the existing
 * `[<label>] error:` surface; and a strand whose rows were dropped after the
 * merge is named rather than vanishing. The three classes are distinguishable
 * from each other in the text the model reads.
 *
 * The Fold half runs against a REAL local HTTP server through the REAL
 * FoldClient, so the strand is exercised from `sources: ["fold:<slug>"]` all
 * the way to the POST and back. Only `getClientForSource` is doubled, and only
 * to point the client at the fixture (or to reproduce the "no client" branch).
 */
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const contextSourceMocks = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  searchTools: vi.fn(),
  searchSkills: vi.fn(),
  searchForgeTemplates: vi.fn(),
}));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: contextSourceMocks.getClientForSource,
}));

vi.mock("../../runtime/src/agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/registry/catalog.js")>()),
  searchTools: contextSourceMocks.searchTools,
}));

vi.mock("../../runtime/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/skills/sync.js")>()),
  searchSkills: contextSourceMocks.searchSkills,
}));

// The Forge gallery is live and matches almost any prose, so left alone it
// would make "this strand ran and matched nothing" untestable for the one
// provider that never comes back empty.
vi.mock("../../runtime/src/agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/forge/template-search.js")>()),
  searchForgeTemplates: contextSourceMocks.searchForgeTemplates,
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { upsertSource } from "../../runtime/src/context-sources/service.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { FoldClient } from "../../runtime/src/knowledge/fold-client.js";
import {
  allocateGroupedSessionResults,
  interleaveResults,
} from "../../runtime/src/search/context-search-rank.js";
import { type UnifiedResult } from "../../runtime/src/search/context-search-shared.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { handleSearchWithHits } from "../../runtime/src/search/context-search.js";
import { createProject } from "player-one/plugin-sdk/projects";

const FOLD_PROJECT_ID = "c93e60a1-d579-4235-9e12-dd193b96d06d";
const SOURCE_ID = "fold:player-one-docs";
/** The note every hit here names. */
const HIT_PATH = "library/docs/technical/reference/configuration.md";

let directory: string;
let server: Server;
let baseUrl: string;
/** Every search body the fixture server received, so a case can prove the
 *  strand reached the wire (or prove that it never did). */
let requests: Array<{ project: string; body: Record<string, unknown> }>;
/** What the next search answers with. A function so a case can vary it. */
let respond: (project: string) => { status: number; body: unknown };

/** One hit, shaped exactly like the live answer quoted in #676. */
function oneHit(): { query: string; results: unknown[] } {
  return {
    query: "Flowdown compiler accepted build",
    results: [
      {
        id: "hit-1",
        title: "Configuration",
        content: "The compiler accepts a build when every artifact resolves.",
        snippet: "The compiler accepts a build when every artifact resolves.",
        score: 0.545,
        strength: 0.9995,
        combined_score: 0.681,
        metadata: { file_path: HIT_PATH },
        created_at: new Date().toISOString(),
        line_start: 12,
        line_end: 40,
      },
    ],
  };
}

function seedMemorySpace(config: Record<string, unknown>): string {
  const projectId = createProject({ name: "Docs project" }).id;
  const systemRoot = join(directory, "player-one-docs");
  mkdirSync(join(systemRoot, "memory", "inbox"), { recursive: true });
  // A search leaves out a hit whose note is not in the Space's folder.
  const note = join(systemRoot, "memory", HIT_PATH);
  mkdirSync(dirname(note), { recursive: true });
  writeFileSync(note, "note\n");
  const now = new Date().toISOString();
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`)
    .run(
      "player-one-docs",
      join(directory, "docs-workspace"),
      systemRoot,
      JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: true, w: true, s: true } } }),
      "player-one-docs",
      FOLD_PROJECT_ID,
      now,
      now,
    );
  setProjectMemoryAccess({ projectId, memoryId: "player-one-docs", linkPolicy: "use" });
  // The name is the fallback slug when the config carries none, so the result
  // tag reads `fold:player-one-docs` in every case here.
  upsertSource({ id: SOURCE_ID, type: "fold", name: "player-one-docs", config });
  return projectId;
}

/** The ordinary seeding: the source names the same Fold project the fixture
 *  server answers for. */
function seedHealthySource(): string {
  return seedMemorySpace({ slug: "player-one-docs", projectId: FOLD_PROJECT_ID });
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "context-search-accounting-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  requests = [];
  respond = () => ({ status: 200, body: oneHit() });

  server = createServer((req, res) => {
    const match = /^\/projects\/([^/]+)\/search$/.exec(req.url ?? "");
    if (!match || req.method !== "POST") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const project = decodeURIComponent(match[1]);
      requests.push({ project, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      const answer = respond(project);
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  contextSourceMocks.getClientForSource
    .mockReset()
    .mockImplementation(async () => new FoldClient(baseUrl, "fixture-token"));
  contextSourceMocks.searchTools.mockReset().mockReturnValue([]);
  contextSourceMocks.searchSkills.mockReset().mockReturnValue([]);
  contextSourceMocks.searchForgeTemplates.mockReset().mockResolvedValue([]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("context_search accounts for every source it was asked for", () => {
  it("returns the Fold strand when the fixture answers -- the control for every case below", async () => {
    const projectId = seedHealthySource();

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].project).toBe(FOLD_PROJECT_ID);
    expect(result.text).toContain("[fold:player-one-docs memory-space:player-one-docs]");
    expect(result.text).toContain("library/docs/technical/reference/configuration.md:12-40");
    // The structured twin of the text's accounting: a source that answered is
    // not in it, so a caller keeping only the hits can trust an empty list.
    expect(result.unsearchedSourceIds).toEqual([]);
  });

  it("says the pinned source was searched and matched nothing", async () => {
    const projectId = seedHealthySource();
    respond = () => ({ status: 200, body: { query: "q", results: [] } });

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    // It reached the wire...
    expect(requests).toHaveLength(1);
    // ...and the answer says so, naming the source and the Fold project that
    // was actually queried -- the fact that turns "the space is empty" into
    // "compare this project id with the one you think it is".
    expect(result.text).toMatch(/^No matches: .*fold:player-one-docs/m);
    expect(result.text).toContain(FOLD_PROJECT_ID);
    expect(result.text).not.toMatch(/^Skipped: .*fold:player-one-docs/m);
    // Matched nothing is an answer, so the source is not "unsearched".
    expect(result.unsearchedSourceIds).toEqual([]);
  });

  it("distinguishes never-queried from queried-and-empty for the same pinned source", async () => {
    const projectId = seedHealthySource();

    // Keywords only: Fold is a semantic source and cannot run without `query`.
    const result = await handleSearchWithHits(
      "main",
      { keywords: "flowdown compiler", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(requests).toHaveLength(0);
    expect(result.text).toMatch(/^Skipped: .*fold:player-one-docs/m);
    expect(result.text).toMatch(/fold:player-one-docs \([^)]*query[^)]*\)/);
    // The two classes never collapse into one another.
    expect(result.text).not.toMatch(/^No matches: .*fold:player-one-docs/m);
    expect(result.unsearchedSourceIds).toEqual([SOURCE_ID]);
  });

  it("surfaces a source with no resolvable client instead of returning nothing", async () => {
    const projectId = seedHealthySource();
    contextSourceMocks.getClientForSource.mockResolvedValue(null);

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(requests).toHaveLength(0);
    expect(result.text).toContain("[fold:player-one-docs]");
    expect(result.text).toMatch(/\[fold:player-one-docs\] not searched: .*client/);
    expect(result.text).not.toMatch(/^No matches: .*fold:player-one-docs/m);
    expect(result.unsearchedSourceIds).toEqual([SOURCE_ID]);
  });

  it("surfaces a source with no Fold project reference instead of returning nothing", async () => {
    // The source row names no project id and no slug -- the second way a
    // strand used to return an empty array without having asked Fold anything.
    // The Memory Space still resolves to it by the legacy `fold:<slug>` id.
    const projectId = seedMemorySpace({});
    getDb().prepare("UPDATE memory_systems SET fold_project_id = NULL WHERE slug = 'player-one-docs'").run();

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(requests).toHaveLength(0);
    expect(result.text).toMatch(/\[fold:player-one-docs\] not searched: .*project/);
  });

  it("keeps surfacing a Fold failure through the existing error line", async () => {
    const projectId = seedHealthySource();
    respond = () => ({ status: 500, body: { error: { message: "embedding provider unavailable" } } });

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(result.text).toMatch(/\[fold:player-one-docs\] error: /);
    expect(result.text).toContain("embedding provider unavailable");
    expect(result.text).not.toMatch(/^No matches: .*fold:player-one-docs/m);
    // A failure empties the Fold hits exactly as "no matches" does; this is
    // the field that tells the two apart once the text is dropped.
    expect(result.hits.filter((hit) => hit.provider.startsWith("fold:"))).toEqual([]);
    expect(result.unsearchedSourceIds).toEqual([SOURCE_ID]);
  });

  it("names an embedding outage as its own condition, not as an HTTP failure", async () => {
    // Fold 0.5.52 answers a search during a provider outage with a typed
    // `503 EMBEDDING_UNAVAILABLE` (its issue #39) so that a caller can say
    // "retry later". Rendered as `[fold:player-one-docs] error: Fold API POST ...
    // failed (503)` the agent cannot tell a quota outage that clears itself
    // from a broken index, which is the #676 collapse in a new place.
    const projectId = seedHealthySource();
    respond = () => ({
      status: 503,
      body: { error: { code: "EMBEDDING_UNAVAILABLE", message: "All embedding providers failed: 429" } },
    });

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(requests).toHaveLength(1);
    expect(result.text).toContain("[fold:player-one-docs] Fold's embedding provider is unavailable; retry later");
    expect(result.text).not.toMatch(/\[fold:player-one-docs\] error: /);
    // It is an error, not an empty answer: the strand must not read as
    // "searched and matched nothing".
    expect(result.text).toContain("1 error(s)");
    expect(result.text).not.toMatch(/^No matches: .*fold:player-one-docs/m);
  });

  it("names every built-in strand that ran and matched nothing, not just Fold", async () => {
    const projectId = seedHealthySource();
    respond = () => ({ status: 200, body: { query: "q", results: [] } });

    // A workspace, so the flows strand runs too and the census covers every
    // provider named in the issue rather than only the ones that happen to be
    // reachable from a session with none.
    const result = await handleSearchWithHits(
      "main",
      // Nonsense words: the tool ranker scores request words one by one now,
      // so "nothing matches this at all" found tools ("match" is in many
      // descriptions) and the tools strand left the empty census.
      { query: "zzqxv plorfwib", sources: [SOURCE_ID] },
      directory,
      projectId,
    );

    const line = /^No matches: (.*)$/m.exec(result.text)?.[1] ?? "";
    for (const label of ["fts5", "skills", "tools", "flows", "triggers", "agents"]) {
      expect(line).toContain(label);
    }
    // Forge templates are opt-in (default 0) since 2026-09-16: the strand did
    // not run, so it is not "searched and matched nothing".
    expect(line).not.toContain("forge_templates");
    expect(line).toContain("fold:player-one-docs");
  });

  it("keeps the pinned source's hit when unpinned strands fill the limit", async () => {
    // The measured cause on the tenant (2026-09-03): `sources: ["fold:player-one-docs"]`
    // with `limit: 5`, five non-empty unpinned strands and one Fold hit. The
    // round-robin hands one slot per provider group in PUSH order and Fold is
    // pushed last, so the only source the call named was the one that fell
    // outside the cap: five results, no fold strand, reported success.
    // Reproduced here with the same arithmetic and fewer live providers -- two
    // unpinned groups and a limit of two. The tenant's own six-group,
    // five-slot shape is pinned directly on the interleave below.
    const projectId = seedHealthySource();
    contextSourceMocks.searchSkills.mockReturnValue(
      Array.from({ length: 3 }, (_, index) => ({
        name: `skill-${index}`,
        description: `Skill ${index}`,
        tags: [],
        tier: "deferred" as const,
        path: `/skills/skill-${index}/SKILL.md`,
      })),
    );
    contextSourceMocks.searchTools.mockReturnValue([
      { name: "one", source: "core", description: "A tool that matches." },
      { name: "two", source: "core", description: "Another tool that matches." },
    ]);

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID], limit: 2 },
      undefined,
      projectId,
    );

    expect(result.hits.some((hit) => hit.provider.includes("fold:player-one-docs"))).toBe(true);
    expect(result.text).toContain("[fold:player-one-docs memory-space:player-one-docs]");
  });

  it("names a strand whose rows were dropped by the result cap", async () => {
    const projectId = seedHealthySource();
    contextSourceMocks.searchTools.mockReturnValue([
      { name: "one", source: "core", description: "A tool that matches." },
      { name: "two", source: "core", description: "Another tool that matches." },
    ]);

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID], limit: 1, providers: { tools: 2 } },
      undefined,
      projectId,
    );

    // One row survives, and it is the PINNED one. The strand that lost is
    // named rather than vanishing, because "success with N results" is exactly
    // the shape that hides a requested source -- the residual case the
    // priority rule above cannot fix, when even the pinned rows exceed the cap.
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].provider).toContain("fold:player-one-docs");
    expect(result.text).toMatch(/^Not shown \(result cap\): tools/m);
  });

  it("keeps the pinned source's own row when another file's snippet opens the same way", async () => {
    // Issue #677, the accounting's blind spot. The content dedup used to key
    // on the first 60 snippet characters, so a skills row (pushed before Fold)
    // whose description opened with the same sentence absorbed the Fold hit:
    // the Fold result object was discarded and only its provider name stayed,
    // as `skills+fold:player-one-docs`. The accounting below reads exactly that tag
    // to decide a strand was displayed, so the loss showed up in no line at
    // all -- not `No matches`, not `Not shown (result cap)`.
    const projectId = seedHealthySource();
    const opening = "The compiler accepts a build when every artifact resolves and the ledger agrees.";
    // No line span on the Fold hit: that is the case the 2026-07-18
    // `hasLineInfo` rescue cannot save, and the one #677 reports.
    respond = () => ({
      status: 200,
      body: {
        query: "q",
        results: [
          {
            id: "hit-1",
            title: "Configuration",
            content: `${opening} The Fold copy then states the rule the reader wants.`,
            score: 0.545,
            combined_score: 0.681,
            metadata: { file_path: HIT_PATH },
            created_at: new Date().toISOString(),
          },
        ],
      },
    });
    contextSourceMocks.searchSkills.mockReturnValue([
      {
        name: "flow-compiler",
        description: `${opening} The skill then explains how to run it.`,
        tags: [],
        tier: "deferred" as const,
        path: "/skills/flow-compiler/SKILL.md",
      },
    ]);

    const result = await handleSearchWithHits(
      "main",
      { query: "Flowdown compiler accepted build", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    // Two files, two results. The Fold row is its own row -- not a tag on the
    // skills row -- and it still carries the path and score Fold gave it.
    const foldHits = result.hits.filter((hit) => hit.provider.split("+").includes("fold:player-one-docs"));
    expect(foldHits).toHaveLength(1);
    expect(foldHits[0].provider).toBe("fold:player-one-docs");
    expect(foldHits[0].path).toBe("library/docs/technical/reference/configuration.md");
    expect(foldHits[0].score).toBeCloseTo(0.681, 5);
    expect(result.hits.some((hit) => hit.provider === "skills")).toBe(true);
    // ...and the three accounting classes stay truthful: the strand was
    // displayed, so it is neither empty nor trimmed.
    expect(result.text).not.toMatch(/^No matches: .*fold:player-one-docs/m);
    expect(result.text).not.toMatch(/^Not shown \(result cap\):.*fold:player-one-docs/m);
  });

  it("says the flows strand did not run when the session has no workspace", async () => {
    const projectId = seedHealthySource();
    respond = () => ({ status: 200, body: { query: "q", results: [] } });

    const result = await handleSearchWithHits(
      "main",
      { query: "flow that compiles", sources: [SOURCE_ID] },
      undefined,
      projectId,
    );

    expect(result.text).toMatch(/^Skipped: .*flows \(/m);
  });
});

describe("the interleave gives a pinned source the first slot", () => {
  /** One row per provider, in the order the fan-out pushes its strands. */
  function tenantShape(): UnifiedResult[] {
    return ["fts5", "skills", "tools", "flows", "triggers", "fold:player-one-docs"].map((provider, index) => ({
      provider,
      path: `${provider}-hit`,
      snippet: `${provider} hit`,
      score: 0.5 - index * 0.01,
    }));
  }

  it("evicts the pinned Fold row without the priority set -- the tenant's arithmetic", () => {
    // Six non-empty groups, five slots, Fold pushed last. This is the shape
    // measured on the tenant and the reason the answer read as a success with
    // five results and no Fold strand.
    const kept = allocateGroupedSessionResults(interleaveResults(tenantShape()), 5);
    expect(kept.map((result) => result.provider)).toEqual(["fts5", "skills", "tools", "flows", "triggers"]);
  });

  it("keeps it when the caller pinned that source", () => {
    // The priority is the named source's row tag, so the caller's other Fold
    // sources (its own Memory Spaces) do not ride in with it.
    const kept = allocateGroupedSessionResults(interleaveResults(tenantShape(), new Set(["fold:player-one-docs"])), 5);
    expect(kept.map((result) => result.provider)).toContain("fold:player-one-docs");
    // The unpinned strands keep their own order behind it; only the group the
    // caller asked for moves.
    expect(kept.map((result) => result.provider)).toEqual(["fold:player-one-docs", "fts5", "skills", "tools", "flows"]);
  });
});
