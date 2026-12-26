/**
 * A skill name `context_search` returns from the full-text index is one the
 * caller's `skills_load` loads.
 *
 * The index is the instance's: the search indexer files every agent's
 * workspace skills in one table. On mai (2026-10-16) it offered pip the skill
 * `writing-style`, which lives only in main's workspace, and pip's
 * `skills_load` answered `No skill matched "writing-style"`.
 *
 * Real resolver, real catalog and the real `skills_load` tool over a temp
 * home; only the index client is stubbed, with the rows the indexer writes.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({ querySearchIndex: vi.fn() }));

vi.mock("./search-indexer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./search-indexer.js")>()),
  querySearchIndex: stubs.querySearchIndex,
}));

import { resetSkillCatalogForTest } from "../agents/skills/catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../agents/skills/sync.js";
import { createSkillsLoadTool } from "../agents/skills/tools/load.js";
import { resolvePlayerOneManagedSkillsDir, resolvePlayerOneWorkspacesDir } from "../canon/paths.js";
import { searchFts5 } from "./context-search-providers.js";
import { ALL_FTS5_TYPES } from "./context-search-shared.js";

let home: string;
const saved: Record<string, string | undefined> = {};

function place(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n# ${name}\n`,
    "utf8",
  );
}

/** A skill document as the indexer writes it (`sources/player-one.ts`). */
function skillRow(name: string): Record<string, unknown> {
  return {
    type: "skill",
    source_id: name,
    skill_key: name,
    title: name,
    body: `Apply the ${name} rules to written output.`,
    _formatted: { body: `Apply the ${name} rules to <mark>written</mark> output.` },
  };
}

const CHAT_ROW = {
  type: "session_message",
  session_key: "agent:main:main",
  session_title: "Style notes",
  agent_id: "main",
  message_role: "user",
  entry_id: "e-1",
  body: "please keep the written style British",
  _formatted: { body: "please keep the <mark>written</mark> style British" },
};

function workspace(agentId: string): string {
  return join(resolvePlayerOneWorkspacesDir(), agentId);
}

async function search(agentId: string, sessionKey?: string) {
  return await searchFts5(
    "written style",
    ALL_FTS5_TYPES,
    10,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { agentId, workspaceDir: workspace(agentId), sessionKey },
    { requesterAgentId: agentId, publicChats: false },
  );
}

function skillNames(results: Awaited<ReturnType<typeof search>>): string[] {
  return results.filter((result) => result.type === "skill").map((result) => result.rank?.name ?? "");
}

async function load(agentId: string, name: string): Promise<string> {
  const tool = createSkillsLoadTool(
    {
      resolveEffectiveHintedSkills: async () => new Set<string>(),
      readSkillNoteSources: async () => ({ project: null, user: null, shared: null }),
      limitSkillNoteForLoad: (content) => ({
        content,
        truncated: false,
        sourceBytes: content.length,
        loadedBytes: content.length,
        omittedBytes: 0,
        limitBytes: 4096,
      }),
      bundledRoots: () => [],
    },
    workspace(agentId),
  );
  // No attach dep: a load answers with its text alone.
  return (await tool.execute("call", { skill: name })) as string;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "context-search-skill-loadable-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;

  // mai's shape: a shared skill every agent loads, a skill in main's own
  // workspace, an empty shared folder of that name (no SKILL.md), and pip's
  // workspace with no skills of its own.
  place(join(resolvePlayerOneManagedSkillsDir(), "british-writing-style"), "british-writing-style");
  mkdirSync(join(resolvePlayerOneManagedSkillsDir(), "writing-style"), { recursive: true });
  place(join(workspace("main"), "skills", "writing-style"), "writing-style");
  mkdirSync(workspace("pip"), { recursive: true });

  stubs.querySearchIndex.mockReset().mockImplementation(async (params: { q: string }) => ({
    // `retired-style` is a row whose folder has gone and the indexer has not
    // swept yet: no caller loads it.
    hits: [skillRow("writing-style"), skillRow("british-writing-style"), skillRow("retired-style"), CHAT_ROW],
    query: params.q,
    processingTimeMs: 1,
  }));
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
});

afterEach(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("full-text skill rows are the ones the caller's skills_load accepts", () => {
  it("does not offer pip a skill from main's workspace, or a row whose folder has gone", async () => {
    // The defect as it was: pip cannot load either name.
    expect(await load("pip", "writing-style")).toMatch(/^# No skill matched "writing-style"/);
    expect(await load("pip", "retired-style")).toMatch(/^# No skill matched "retired-style"/);

    const results = await search("pip");

    expect(skillNames(results)).toEqual(["british-writing-style"]);
    expect(results.map((result) => result.path)).not.toContain("skill:writing-style");
    // Every other kind of row is left as it was.
    expect(results.filter((result) => result.type === "session_message")).toHaveLength(1);
  });

  it("offers each agent its own workspace skill, and every name it offers loads", async () => {
    for (const agentId of ["pip", "main"]) {
      const names = skillNames(await search(agentId));
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const out = await load(agentId, name);
        expect(out, `${agentId} was offered ${name}`).not.toContain("No skill matched");
        expect(out).toContain(`# Skill: ${name}`);
      }
    }
    expect(skillNames(await search("main"))).toEqual(["writing-style", "british-writing-style"]);
  });
});

describe("full-text skill rows in a chat on a coding harness", () => {
  it("leave out a skill written for Arc's own prompt, and keep another nano skill", async () => {
    for (const name of ["nano-misc", "nano-boundaries"]) {
      place(join(resolvePlayerOneManagedSkillsDir(), name), name);
    }
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [skillRow("nano-misc"), skillRow("nano-boundaries")],
      query: params.q,
      processingTimeMs: 1,
    }));

    expect(skillNames(await search("pip", "agent:pip:acp:4f1c"))).toEqual(["nano-boundaries"]);
    expect(skillNames(await search("pip", "agent:pip:main"))).toEqual(["nano-misc", "nano-boundaries"]);
  });
});

describe("full-text skill rows carry what the judge reads and what the skill costs", () => {
  it("takes the description and the size from the body the caller would load, and never a summary", async () => {
    const dir = join(workspace("main"), "skills", "summarised-style");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "SKILL.md"),
      [
        "---",
        "name: summarised-style",
        "description: The summarised-style skill",
        "metadata:",
        "  player-one:",
        '    summary: "Keeping written output in house style."',
        "---",
        "",
        "# summarised-style",
        "",
      ].join("\n"),
      "utf8",
    );
    stubs.querySearchIndex.mockImplementation(async (params: { q: string }) => ({
      hits: [skillRow("summarised-style"), skillRow("writing-style")],
      query: params.q,
      processingTimeMs: 1,
    }));

    const rows = (await search("main")).filter((result) => result.type === "skill");

    const summarised = rows.find((row) => row.rank?.name === "summarised-style");
    // The description is the one text; a leftover summary in the file is not carried.
    expect(summarised?.rank).toMatchObject({
      description: "The summarised-style skill",
      sizeBytes: statSync(join(dir, "SKILL.md")).size,
    });
    expect(summarised?.rank).not.toHaveProperty("summary");
    const plain = rows.find((row) => row.rank?.name === "writing-style");
    expect(plain?.rank?.sizeBytes).toBeGreaterThan(0);
    expect(plain?.rank?.description).toBeTruthy();
    expect(plain?.rank).not.toHaveProperty("summary");
  });
});
