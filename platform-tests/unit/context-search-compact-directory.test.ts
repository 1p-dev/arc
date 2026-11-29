/**
 * Regression suite for compact named-only source summaries on native
 * `context_search` (T-7167e40c142b):
 * - Successive ordinary searches with ~45 named-only connected memory spaces
 *   (including `attach: []`, `limit: 1` and `raw: true`) emit one compact
 *   count + `context_connections` discovery hint instead of repeating the full
 *   ~4.4 KB UUID directory.
 * - The exact discovery hint works on demand (`context_connections` inspect),
 *   returns usable refs (`ref` / `slug`), and naming one in `sources` searches
 *   that space while leaving scope and permissions unchanged.
 * - After compaction (`compactionCount` increments), subsequent searches still
 *   surface the compact count + discovery hint so sources remain discoverable.
 * - Actionable non-directory warnings (Fold errors, unindexed spaces) stay
 *   visible alongside the compact summary.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
  getClientForSource: vi.fn(),
  compactionCount: 0,
  judgeScoreByContains: new Map<string, number>(),
}));

vi.mock("../../runtime/src/context-sources/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/context-sources/service.js")>()),
  getClientForSource: stubs.getClientForSource,
}));
vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/sessions/session-files.js")>()),
  loadSessionMetaPoint: () => ({ compactionCount: stubs.compactionCount }),
}));
vi.mock("../../runtime/src/agents/routing/helper-model.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/routing/helper-model.runtime.js")>()),
  createHelperModelChooser: () => ({
    choose: () => ({ kind: "judgement" as const, provider: "typesafe", model: "jev-1.13.0", step: "judgement" }),
    noModelReason: () => undefined,
  }),
}));
vi.mock("../../runtime/src/judge/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/judge/service.js")>()),
  judge: async (input: { questions: Record<string, { instructions?: string }> }) => ({
    model: "jev-1.13.0",
    latencyMs: 5,
    answers: Object.fromEntries(
      Object.entries(input.questions).map(([key, question]) => {
        let noul = 0.84;
        for (const [needle, score] of stubs.judgeScoreByContains) {
          if ((question.instructions ?? "").includes(needle)) {
            noul = score;
          }
        }
        return [key, { type: "noul" as const, noul }];
      }),
    ),
  }),
}));
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({ run: async () => ({}), close: async () => undefined }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { createProject, setSessionProjectId } from "player-one/plugin-sdk/projects";
import { createContextConnectionsTool } from "../../runtime/src/context-connections/tool.js";
import { setProjectSources, upsertSource } from "../../runtime/src/context-sources/service.js";
import { setProjectMemoryAccess } from "../../runtime/src/memory-space-registry/attach.js";
import { saveConnectedMemorySpace } from "../../runtime/src/memory-space-registry/store.js";
import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
import { setKnowledgeSetting } from "../../runtime/src/projects/knowledge-settings.js";
import { resetExplanationsForTests } from "../../runtime/src/search/context-search-explained.js";
import { createContextSearchTool } from "../../runtime/src/search/context-search.js";
import { runHarnessSearch } from "../../runtime/src/search/harness-search.js";

const PUBLIC_HOST = "arc.example.com";
const SESSION_KEY = "agent:main:aa:compact-directory-session";
const FOLD_ONLY = {
  fts5: 0,
  skills: 0,
  flows: 0,
  triggers: 0,
  tools: 0,
  forge_templates: 0,
  agents: 0,
  fold: 3,
};

let directory: string;
let searchedProjects: string[];

function seedMemorySpace(opts: {
  slug: string;
  title: string;
  projectId: string | null;
  summary?: string;
}): { memoryId: string; ref: string; foldProjectId: string | null } {
  const systemRoot = join(directory, "spaces", opts.slug);
  mkdirSync(join(systemRoot, "memory"), { recursive: true });
  const now = new Date().toISOString();
  const foldSlug = opts.projectId ? `${opts.slug}-fold` : null;
  getDb()
    .prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, title, summary, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
    ) VALUES (?, ?, ?, 'internal', NULL, ?, ?, '[]', ?, ?, ?, 0, ?, ?, 'shared', NULL)`)
    .run(
      opts.slug,
      directory,
      systemRoot,
      opts.title,
      opts.summary ?? `${opts.title} notes`,
      JSON.stringify({ audience: "internal", owners: [], agents: {} }),
      foldSlug,
      opts.projectId,
      now,
      now,
    );
  const memoryId = (
    getDb().prepare("SELECT memory_id FROM memory_systems WHERE slug = ?").get(opts.slug) as { memory_id: string }
  ).memory_id;
  if (foldSlug && opts.projectId) {
    upsertSource({
      id: `fold:${foldSlug}`,
      type: "fold",
      name: foldSlug,
      config: { slug: foldSlug, projectId: opts.projectId },
    });
  }
  return { memoryId, ref: `arc://${PUBLIC_HOST}/${memoryId}`, foldProjectId: opts.projectId };
}

function seedManyNamedOnlyProject(namedOnlyCount = 45) {
  const project = createProject({ name: "Arc Engineering" });
  setSessionProjectId(SESSION_KEY, project.id);

  // Automatic space searched on every call.
  const autoSpace = seedMemorySpace({
    slug: "core-notes",
    title: "Core Engineering Memory",
    projectId: "0b6f0c1e-5d52-4f7a-9d1c-000000000001",
    summary: "Core engineering decisions",
  });
  setProjectMemoryAccess({ projectId: project.id, memoryId: autoSpace.memoryId, linkPolicy: "use" });

  // Unconnected space: must stay unreachable and out of linked inspect results.
  const unconnected = seedMemorySpace({
    slug: "secret-other-team",
    title: "Other Team Private Memory",
    projectId: "0b6f0c1e-5d52-4f7a-9d1c-000000000002",
  });

  // Connect an external account for repository spaces so we mirror the real mix of
  // instance division spaces + Fold Community repository spaces.
  getPlayerOneDb()
    .prepare(
      `INSERT INTO memory_accounts (id, provider, name, url, place, confirmed_at, created_at, updated_at)
       VALUES ('fold-community:1', 'fold-community', 'Our Fold', 'https://fold.example.com', 'automatic', 1, 1, 1)`,
    )
    .run();

  const namedOnlyRefs: string[] = [];
  const namedOnlyBySlug = new Map<string, { ref: string; foldProjectId: string }>();
  const instanceNamedCount = Math.floor(namedOnlyCount / 2);
  for (let i = 0; i < instanceNamedCount; i++) {
    const slug = `div-space-${String(i).padStart(2, "0")}`;
    const foldProjectId = `0b6f0c1e-5d52-4f7a-9d1c-2000000000${String(i).padStart(2, "0")}`;
    const space = seedMemorySpace({
      slug,
      title: `Division ${String(i).padStart(2, "0")} Memory`,
      projectId: foldProjectId,
      summary: `Decisions and runbooks for division ${i}`,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: space.memoryId, linkPolicy: "use" });
    setKnowledgeSetting({
      projectId: project.id,
      itemType: "memory",
      itemId: space.memoryId,
      searchMode: "named",
    });
    namedOnlyRefs.push(space.ref);
    namedOnlyBySlug.set(slug, { ref: space.ref, foldProjectId });
  }

  for (let i = instanceNamedCount; i < namedOnlyCount; i++) {
    const slug = `repo-space-${String(i).padStart(2, "0")}`;
    const spaceId = `0b6f0c1e-5d52-4f7a-9d1c-3000000000${String(i).padStart(2, "0")}`;
    upsertSource({
      id: `manual-fold:${slug}`,
      type: "fold",
      name: slug,
      config: { slug, projectId: spaceId },
    });
    const connected = saveConnectedMemorySpace({
      provider: "fold-community",
      spaceId,
      title: `Repository ${String(i).padStart(2, "0")} (example-org/${slug})`,
      account: "fold-community:1",
      indexSource: `manual-fold:${slug}`,
      repository: { owner: "example-org", repo: slug, branch: "main" },
    });
    // Repository spaces default to named-only once linked to a project.
    setProjectMemoryAccess({ projectId: project.id, memoryId: connected.id, linkPolicy: "use" });
    const ref = `fold-community://fold.example.com/${spaceId}`;
    namedOnlyRefs.push(ref);
    namedOnlyBySlug.set(slug, { ref, foldProjectId: spaceId });
  }

  return { project, autoSpace, unconnected, namedOnlyRefs, namedOnlyBySlug };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-compact-dir-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", join(directory, "state"));
  vi.stubEnv("PLAYER_ONE_PUBLIC_URL", `https://${PUBLIC_HOST}`);
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  resetExplanationsForTests();
  stubs.compactionCount = 0;
  stubs.judgeScoreByContains.clear();
  searchedProjects = [];

  stubs.getClientForSource.mockReset().mockImplementation(async () => ({
    search: async (project: string) => {
      searchedProjects.push(project);
      return {
        query: "q",
        results: [
          {
            id: `${project}:doc.md:1`,
            title: "Architecture decision",
            content: `Recorded decision in ${project}.`,
            snippet: `Recorded decision in ${project}.`,
            score: 0.85,
            combined_score: 0.85,
            metadata: { file_path: "decisions/architecture.md" },
            line_start: 1,
            line_end: 12,
          },
        ],
      };
    },
  }));
});

afterEach(() => {
  resetExplanationsForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("native context_search compacts the named-only source directory", () => {
  it("keeps repeated minimal searches compact, discovers usable refs via context_connections, and survives compaction", async () => {
    const { project, autoSpace, unconnected, namedOnlyRefs, namedOnlyBySlug } = seedManyNamedOnlyProject(45);
    const searchTool = createContextSearchTool("main", undefined, SESSION_KEY);
    const expectedSummary =
      '45 named-only memory spaces (list refs with context_connections({ action: "inspect", kind: "memory_spaces", membership: "linked" }) and pass in `sources`)';

    // 1. Successive ordinary ranked searches with attach: [] and limit: 1.
    const first = String(
      await searchTool.execute("c1", {
        brief: "Checking core engineering decisions.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    const second = String(
      await searchTool.execute("c2", {
        brief: "Checking a second core engineering decision.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );

    // Only the automatic space was searched; none of the 45 named-only spaces ran.
    expect(searchedProjects).toEqual([autoSpace.foldProjectId, autoSpace.foldProjectId]);

    for (const output of [first, second]) {
      const notSearchedLine = output.split("\n").find((line) => line.startsWith("Not searched:"));
      expect(notSearchedLine).toBe(`Not searched: ${expectedSummary}`);
      expect(Buffer.byteLength(notSearchedLine!, "utf8")).toBeLessThan(250);
      expect(output).not.toContain("memory_spaces for refs");
      for (const ref of namedOnlyRefs) {
        expect(output).not.toContain(ref);
      }
    }
    // Second search in the same session also omits the one-time ranked header explanation.
    expect(first).toContain("Unranked full list:");
    expect(second).not.toContain("Unranked full list:");

    // Raw mode also emits the compact Skipped summary instead of the 45-space UUID list.
    const raw = String(
      await searchTool.execute("c3", {
        query: "architecture decision",
        raw: true,
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    const skippedLine = raw.split("\n").find((line) => line.startsWith("Skipped:"));
    expect(skippedLine).toBe(`Skipped: ${expectedSummary}`);
    for (const ref of namedOnlyRefs) {
      expect(raw).not.toContain(ref);
    }

    // 2. Discoverability after compaction: increment compactionCount and search again.
    stubs.compactionCount = 1;
    const afterCompaction = String(
      await searchTool.execute("c4", {
        brief: "Finding decisions after context compaction.",
        query: "architecture decision",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(afterCompaction).toContain("Unranked full list:");
    expect(afterCompaction).toContain(`Not searched: ${expectedSummary}`);
    for (const ref of namedOnlyRefs) {
      expect(afterCompaction).not.toContain(ref);
    }

    // 3. Follow the exact on-demand discovery hint via context_connections and search by the returned ref.
    const connectionsTool = createContextConnectionsTool("main", SESSION_KEY);
    const inspectResult = await connectionsTool.execute("c5", {
      action: "inspect",
      kind: "memory_spaces",
      membership: "linked",
      query: "div-space-10",
    });
    const inspected = JSON.parse(inspectResult.content[0]!.text) as {
      items: Array<{ slug?: string; ref?: string; searchMode?: string; linked?: boolean }>;
    };
    const found = inspected.items.find((item) => item.slug === "div-space-10");
    expect(found).toBeDefined();
    expect(found?.searchMode).toBe("named");
    expect(found?.ref).toBe(namedOnlyBySlug.get("div-space-10")!.ref);

    // Unconnected space is NOT exposed by linked inspect and stays refused in context_search.
    const secretInspect = JSON.parse(
      (
        await connectionsTool.execute("c6", {
          action: "inspect",
          kind: "memory_spaces",
          membership: "linked",
          query: "Other Team Private",
        })
      ).content[0]!.text,
    ) as { items: unknown[] };
    expect(secretInspect.items).toEqual([]);

    searchedProjects = [];
    const targeted = String(
      await searchTool.execute("c7", {
        brief: "Reading division 10 decisions.",
        query: "architecture decision",
        sources: [found!.ref!],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).toEqual([namedOnlyBySlug.get("div-space-10")!.foldProjectId]);
    expect(targeted).not.toContain("named-only memory space");

    searchedProjects = [];
    const forbidden = String(
      await searchTool.execute("c8", {
        brief: "Trying an unconnected space.",
        query: "architecture decision",
        sources: [unconnected.ref],
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );
    expect(searchedProjects).not.toContain(unconnected.foldProjectId);
    expect(forbidden).toContain("Not searchable from this chat:");

    // Also verify a repository space discovered via inspect works identically.
    const repoInspect = JSON.parse(
      (
        await connectionsTool.execute("c9", {
          action: "inspect",
          kind: "memory_spaces",
          membership: "linked",
          query: "Repository 30",
        })
      ).content[0]!.text,
    ) as { items: Array<{ name: string; ref?: string; searchMode?: string }> };
    const foundRepo = repoInspect.items.find((item) => item.name.includes("Repository 30"));
    expect(foundRepo?.searchMode).toBe("named");
    expect(foundRepo?.ref).toBe(namedOnlyBySlug.get("repo-space-30")!.ref);

    searchedProjects = [];
    await searchTool.execute("c10", {
      brief: "Reading repository 30 notes.",
      query: "architecture decision",
      sources: [foundRepo!.ref!],
      attach: [],
      limit: 1,
      providers: FOLD_ONLY,
    });
    expect(searchedProjects).toEqual([namedOnlyBySlug.get("repo-space-30")!.foldProjectId]);

    // Sanity check project ID stays bound throughout.
    expect(project.id).toBeTruthy();

    // 4. Verify harness MCP doors with populated ranked hits:
    //    - session `context_search` uses the agent/context_connections hint
    //    - operator `memory_search` uses the MCP/memory_spaces hint
    const sessionMcp = await runHarnessSearch(
      { kind: "session", agentId: "main", sessionKey: SESSION_KEY },
      {
        brief: "Checking core engineering decisions from harness session.",
        query: "architecture decision",
        limit: 1,
        providers: FOLD_ONLY,
      },
    );
    expect(sessionMcp.text).toContain(`Not searched: ${expectedSummary}`);
    expect(sessionMcp.text).not.toContain("memory_spaces for refs");

    const operatorMcp = await runHarnessSearch(
      { kind: "operator", kinds: ["memory"] },
      {
        brief: "Checking core engineering decisions from MCP memory_search.",
        query: "architecture decision",
        limit: 1,
      },
    );
    // 23 of the 45 seeded spaces are Fold Community repository spaces (named-only on operator reach).
    expect(operatorMcp.text).toContain(
      "Not searched: 23 named-only memory spaces (call memory_spaces for refs, then pass in `sources`)",
    );
    expect(operatorMcp.text).not.toContain("context_connections");
    const repoRefs = namedOnlyRefs.filter((ref) => ref.startsWith("fold-community://"));
    expect(repoRefs).toHaveLength(23);
    for (const ref of repoRefs) {
      expect(operatorMcp.text).not.toContain(ref);
    }
  });

  it("retains actionable non-directory warnings and names mixed kinds when standalone sources are also named-only", async () => {
    const { project, autoSpace } = seedManyNamedOnlyProject(10);

    // Add an unindexed automatic space (actionable warning).
    const unindexed = seedMemorySpace({
      slug: "unindexed-ops",
      title: "Unindexed Ops",
      projectId: null,
    });
    setProjectMemoryAccess({ projectId: project.id, memoryId: unindexed.memoryId, linkPolicy: "use" });

    // Add a standalone Fold source set to named-only so kinds are mixed.
    upsertSource({
      id: "fold:extra-code",
      type: "fold",
      name: "extra-code",
      config: { slug: "extra-code", projectId: "0b6f0c1e-5d52-4f7a-9d1c-999999999999" },
    });
    getPlayerOneDb().prepare("UPDATE fold_sources SET is_manual = 1 WHERE id = ?").run("fold:extra-code");
    setProjectSources(project.id, ["fold:extra-code"]);
    setKnowledgeSetting({
      projectId: project.id,
      itemType: "source",
      itemId: "fold:extra-code",
      searchMode: "named",
    });

    // Make the automatic space's Fold search fail with a 500 error (actionable warning).
    stubs.getClientForSource.mockImplementation(async () => ({
      search: async (foldProject: string) => {
        searchedProjects.push(foldProject);
        if (foldProject === autoSpace.foldProjectId) {
          throw new Error("Fold API POST /projects/core/search failed (500)");
        }
        return { query: "q", results: [] };
      },
    }));

    const searchTool = createContextSearchTool("main", undefined, SESSION_KEY);
    const output = String(
      await searchTool.execute("c-warn", {
        brief: "Checking errors and warnings.",
        query: "deployment status",
        attach: [],
        limit: 1,
        providers: FOLD_ONLY,
      }),
    );

    const notSearchedLine = output.split("\n").find((line) => line.startsWith("Not searched:"));
    expect(notSearchedLine).toBeDefined();
    expect(notSearchedLine).toContain("failed (500)");
    expect(notSearchedLine).toContain(`Unindexed Ops (${unindexed.ref}) (no search index here`);
    expect(notSearchedLine).toContain(
      '11 named-only sources (list refs with context_connections({ action: "inspect", kind: "memory_spaces" | "sources", membership: "linked" }) and pass in `sources`)',
    );
  });
});
