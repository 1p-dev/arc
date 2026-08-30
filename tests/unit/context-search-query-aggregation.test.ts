import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  searchForgeTemplates: vi.fn(),
  searchSkills: vi.fn(),
  searchTools: vi.fn(),
  searchToolsets: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

// The tools provider also emits toolset rows. They come from the real
// catalogue, so leaving them live would tie these aggregation assertions to
// whichever groups happen to mention "model" -- stub them, and drive them
// explicitly in the toolset test below. TWO doubles, not one: the tool search
// and the toolset search came off a single seam subpath, and the fan-out now
// imports them from two separate gateway modules. Left as one seam double,
// both would be inert and this suite would fail on counts rather than loudly.
vi.mock("../../easyclaw/src/agents/tools/registry/catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/registry/catalog.js")>()),
  searchTools: mocks.searchTools,
}));

vi.mock("../../easyclaw/src/agents/tools/registry/toolsets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/registry/toolsets.js")>()),
  searchToolsets: mocks.searchToolsets,
}));

vi.mock("../../easyclaw/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/skills/sync.js")>()),
  searchSkills: mocks.searchSkills,
}));

vi.mock("../../easyclaw/src/agents/forge/template-search.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/forge/template-search.js")>()),
  searchForgeTemplates: mocks.searchForgeTemplates,
}));

import {
  closeEasyDb,
  setEasyDbPathForTests,
} from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import { handleSearchWithHits } from "../../easyclaw/src/search/context-search.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-query-aggregation-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));

  mocks.searchTools.mockReset().mockReturnValue([
    {
      name: "models",
      source: "plugin",
      description: "The live model catalogue and this session's model switch.",
    },
  ]);
  mocks.searchToolsets.mockReset().mockReturnValue([]);
  mocks.searchSkills.mockReset().mockImplementation((_query: string, limit: number) =>
    Array.from({ length: limit }, (_, index) => ({
      name: `skill-${index}`,
      description: `Skill result ${index}.`,
      tags: [],
      tier: "deferred" as const,
      path: `/skills/skill-${index}/SKILL.md`,
    })));
  mocks.searchForgeTemplates.mockReset().mockImplementation(async (query: string) => [
    {
      template: {
        id: "frontend-developer",
        name: "Nora",
        title: "Nora",
        category: "Engineering",
        domain: "frontend",
        description: "Owns the browser-facing layer end to end.",
        skills: { forceLoaded: ["frontend-core"], hinted: [] },
      },
      score: query.includes("current runtime") ? 2.11 : 1.75,
    },
  ]);
});

afterEach(() => {
  delete process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES;
  vi.restoreAllMocks();
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("context_search query aggregation", () => {
  it("uses three ordinary skill and Forge results by default", async () => {
    const result = await handleSearchWithHits("main", {
      query: "catalogue search",
      providers: {
        fold: 0,
        fts5: 0,
        tools: 0,
        flows: 0,
        triggers: 0,
        agents: 0,
      },
    });

    expect(mocks.searchSkills.mock.calls[0]?.[1]).toBe(3);
    expect(mocks.searchForgeTemplates.mock.calls[0]?.[1]).toBe(3);
    expect(result.text).not.toContain("SPECIALIST CHECK");
    expect(result.text).not.toContain("SKILL LOAD");
    expect(result.text).toContain(
      "Skill matches are candidates. Load only those whose descriptions fit this task.",
    );
    expect(result.text.match(/^\[skills\]$/gm)).toHaveLength(1);
    expect(result.text).toContain("[skills]\n- skill-0");
    expect(result.text.match(/^\[forge_templates\]$/gm)).toHaveLength(1);
  });

  it("renders one canonical row with per-query provenance and scores", async () => {
    const result = await handleSearchWithHits("main", {
      query: "current runtime model identity and provider",
      query2: "how to inspect the model used by this chat",
      limit: 4,
      providers: {
        fold: 0,
        fts5: 0,
        skills: 0,
        tools: 2,
        flows: 0,
        triggers: 0,
        forge_templates: 2,
        agents: 0,
      },
    });

    expect(result.text).toContain("2 queries | 2 results");
    expect(result.text).toContain("--- Aggregated results (2) ---");
    expect(result.text).not.toContain("--- Angle");
    expect(result.text.match(/^\[tools\]$/gm)).toHaveLength(1);
    expect(result.text).toContain("[tools]\n- q1 q2 | models");
    expect(result.text.match(/^\[forge_templates\]/gm)).toHaveLength(1);
    expect(result.text).toContain(
      "[forge_templates]\n- q1:2.11 q2:1.75 | Nora (engineering)",
    );

    expect(result.hits).toHaveLength(2);
    expect(result.hits.find((hit) => hit.path === "models")).toMatchObject({
      angles: [0, 1],
    });
    expect(result.hits.find((hit) => hit.path === "models")?.angle).toBeUndefined();
    expect(result.hits.find((hit) => hit.path === "Nora (engineering)")).toMatchObject({
      score: 2.11,
      angles: [0, 1],
      query_scores: [
        { angle: 0, score: 2.11 },
        { angle: 1, score: 1.75 },
      ],
    });
  });

  it("offers matching toolsets as loadable groups, with the caveat once", async () => {
    // Toolset rows replace the base-prompt table, so they only appear once
    // that table is hidden.
    process.env.OPENCLAW_HIDE_PROMPT_CATALOGUES = "1";
    mocks.searchToolsets.mockReturnValue([
      { id: "job-admin", label: "Job admin", description: "Create and inspect jobs.", tools: ["a", "b", "c"] },
      { id: "job-manage", label: "Job task management", description: "Task lifecycle.", tools: ["d", "e"] },
    ]);

    const result = await handleSearchWithHits("main", {
      query: "run a background job",
      limit: 6,
      providers: {
        fold: 0,
        fts5: 0,
        skills: 0,
        tools: 2,
        flows: 0,
        triggers: 0,
        forge_templates: 0,
        agents: 0,
      },
    });

    // The row IS the call the agent should make next.
    expect(result.text).toContain('tools_load({ toolsets: ["job-admin"] })');
    expect(result.text).toContain("TOOLSET job-admin, 3 tools -- Create and inspect jobs.");
    expect(result.text).toContain("TOOLSET job-manage, 2 tools");
    // Once, on the first group only -- not under every row.
    expect(result.text.match(/Need one tool\? Load that tool by name instead\./g)).toHaveLength(1);
    // Three tools capped at 3 by the provider limit above, plus both groups.
    expect(mocks.searchToolsets).toHaveBeenCalledWith("run a background job", 3);
  });

  it("stays out of the results while the base-prompt tables are still shown", async () => {
    mocks.searchToolsets.mockReturnValue([
      { id: "job-admin", label: "Job admin", description: "Create and inspect jobs.", tools: ["a", "b", "c"] },
    ]);

    const result = await handleSearchWithHits("main", {
      query: "run a background job",
      limit: 6,
      providers: {
        fold: 0,
        fts5: 0,
        skills: 0,
        tools: 2,
        flows: 0,
        triggers: 0,
        forge_templates: 0,
        agents: 0,
      },
    });

    expect(result.text).not.toContain("TOOLSET");
    expect(mocks.searchToolsets).not.toHaveBeenCalled();
  });
});
