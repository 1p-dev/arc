/**
 * What the skills and tools providers hand the ranked search beside their
 * descriptions: a tool's summary written for the judge (a skill has none, its
 * description is its one text), what the thing costs, and
 * (for skills) the rule that a skill the caller's prefix already holds is not
 * offered.
 *
 * Real search index, catalogue and prompt config over a temp home; nothing
 * stubbed. The candidate builders that read these facts are pinned in
 * `context-search-candidates.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROMPT_CONFIG_FILENAME, clearPromptConfigCache } from "../agents/prompt-config/config.js";
import { resetSkillCatalogForTest } from "../agents/skills/catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../agents/skills/sync.js";
import { getTool, recordPluginTool } from "../agents/tools/registry/catalog.js";
import { toolSchemaBytes, toolsetSchemaBytes } from "../agents/tools/registry/tool-size.js";
import { listToolsets } from "../agents/tools/registry/toolsets.js";
import { resolvePlayerOneWorkspacesDir } from "../canon/paths.js";
import { searchSkillsProvider, searchToolsProvider, toolsetResults } from "./context-search-providers.js";

describe("the tools provider's rows", () => {
  it("carry the summary a tool set, and what attaching it costs", async () => {
    const parameters = { type: "object", properties: { chat: { type: "string" } } };
    recordPluginTool({
      name: "zz_pf_dispatch",
      description: "Dispatch a zzpfwidget to a chat.",
      summary: "Getting a widget to someone.",
      parameters,
    });
    recordPluginTool({ name: "zz_pf_plain", description: "Plain zzpfwidget tool.", parameters });

    const rows = await searchToolsProvider("zzpfwidget", 10);

    const dispatch = rows.find((row) => row.path === "zz_pf_dispatch");
    expect(dispatch?.rank).toEqual({
      name: "zz_pf_dispatch",
      description: "Dispatch a zzpfwidget to a chat.",
      summary: "Getting a widget to someone.",
      sizeBytes: toolSchemaBytes(getTool("zz_pf_dispatch")!),
    });
    // No summary set: no key, and the size is still there.
    const plain = rows.find((row) => row.path === "zz_pf_plain");
    expect(plain?.rank).not.toHaveProperty("summary");
    expect(plain?.rank?.sizeBytes).toBe(toolSchemaBytes(getTool("zz_pf_plain")!));
    expect(plain?.rank?.sizeBytes).toBeGreaterThan(0);
  });

  it("give a toolset the size of everything loading it attaches", () => {
    const set = listToolsets().find((candidate) => candidate.tools.length >= 2 && candidate.id.length >= 3)!;

    const row = toolsetResults(set.id).find((result) => result.path === set.id);

    expect(row?.rank?.toolCount).toBe(set.tools.length);
    expect(row?.rank?.sizeBytes).toBe(toolsetSchemaBytes(set.tools));
  });
});

describe("the skills provider's rows", () => {
  let home: string;
  let workspace: string;
  const saved: Record<string, string | undefined> = {};

  function place(name: string, summary?: string): string {
    const dir = join(workspace, "skills", name);
    mkdirSync(dir, { recursive: true });
    const lines = ["---", `name: ${name}`, `description: The ${name} skill`];
    if (summary) {
      lines.push("metadata:", "  player-one:", `    summary: "${summary}"`);
    }
    writeFileSync(join(dir, "SKILL.md"), [...lines, "---", "", `# ${name}`, ""].join("\n"), "utf8");
    return join(dir, "SKILL.md");
  }

  function forceLoad(...names: string[]): void {
    writeFileSync(
      join(workspace, PROMPT_CONFIG_FILENAME),
      JSON.stringify({
        version: 2,
        basePrompt: { mode: "custom" },
        bootstrap: { standard: {}, custom: [] },
        plugin: { jobContext: false, skillPreload: true },
        skills: { forceLoaded: names, hinted: [] },
      }),
      "utf8",
    );
  }

  async function search(agentId?: string) {
    return await searchSkillsProvider("thing", 10, workspace, undefined, undefined, undefined, agentId);
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "providers-judge-facts-"));
    for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
      saved[key] = process.env[key];
    }
    process.env.PLAYER_ONE_HOME = home;
    process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
    delete process.env.PLAYER_ONE_WORKSPACE_DIR;
    workspace = join(resolvePlayerOneWorkspacesDir(), "analyst");
    mkdirSync(workspace, { recursive: true });
    resetSkillCatalogForTest();
    resetSearchIndexForTest();
    clearWorkspaceSkillScanCache();
    clearPromptConfigCache();
  });

  afterEach(() => {
    resetSkillCatalogForTest();
    resetSearchIndexForTest();
    clearWorkspaceSkillScanCache();
    clearPromptConfigCache();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(home, { recursive: true, force: true });
  });

  it("carry the description and the size of the SKILL.md the index read, and never a summary", async () => {
    const file = place("leftover-thing", "A retired second text.");
    place("plain-thing");

    const rows = await search("analyst");

    const leftover = rows.find((row) => row.rank?.name === "leftover-thing");
    expect(leftover?.rank).toEqual({
      name: "leftover-thing",
      description: "The leftover-thing skill",
      sizeBytes: statSync(file).size,
    });
    const plain = rows.find((row) => row.rank?.name === "plain-thing");
    expect(plain?.rank).not.toHaveProperty("summary");
    expect(plain?.rank?.sizeBytes).toBeGreaterThan(0);
  });

  it("leave out a skill the caller's prefix holds, whatever its name, and keep a nano-* one it does not", async () => {
    place("held-thing");
    place("nano-open-thing");
    place("plain-thing");
    forceLoad("held-thing");

    expect((await search("analyst")).map((row) => row.rank?.name ?? "").toSorted()).toEqual([
      "nano-open-thing",
      "plain-thing",
    ]);
  });

  it("leave nothing out for a caller with no agent id: it holds nothing", async () => {
    place("held-thing");
    place("plain-thing");
    forceLoad("held-thing");

    expect((await search()).map((row) => row.rank?.name ?? "").toSorted()).toEqual(["held-thing", "plain-thing"]);
  });
});
