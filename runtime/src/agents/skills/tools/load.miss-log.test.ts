/**
 * A `skills_load` that finds no skill by a name is logged for the operator as
 * one structured line (#899), beside the reply that tells the model. Before
 * this the miss existed only as prose in the transcript ("No skills matched"),
 * so an agent carrying a name no source holds could not be counted or found
 * from the logs.
 *
 * Real resolver and catalog over a temporary home; the tool's injected
 * dependencies are inert stubs, as in `load.workspace-agreement.test.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetSkillCatalogForTest } from "../catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest } from "../sync.js";
import { createSkillsLoadTool } from "./load.js";

let home: string;
let workspace: string;
let warnings: string[];
const saved: Record<string, string | undefined> = {};

function tool() {
  return createSkillsLoadTool(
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
    workspace,
    "analyst",
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-load-miss-log-"));
  for (const key of ["EASY_HOME", "EASY_STATE_DIR", "EASY_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.EASY_HOME = home;
  process.env.EASY_STATE_DIR = join(home, "state");
  delete process.env.EASY_WORKSPACE_DIR;
  workspace = join(home, ".openclaw", "workspaces", "analyst");
  const skill = join(workspace, "skills", "job-worker");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: job-worker\ndescription: The contract\n---\n\n# body\n");
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  warnings = [];
  vi.spyOn(console, "warn").mockImplementation((line: unknown) => {
    warnings.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("a skills_load miss", () => {
  it("is one structured warning with the agent and the names that missed", async () => {
    const out = (await tool().execute("call", { skills: ["job-worker", "job-worker-analytics"] })) as string;

    expect(out).toContain("missed: job-worker-analytics");
    const misses = warnings.filter((line) => line.includes("evt=skill-load-miss"));
    expect(misses).toHaveLength(1);
    expect(misses[0]).toContain("agent=analyst");
    expect(misses[0]).toContain("missing=job-worker-analytics");
    expect(misses[0]).toContain("source=skills_load");
  });

  it("is silent when every name loads", async () => {
    await tool().execute("call", { skill: "job-worker" });

    expect(warnings.filter((line) => line.includes("evt=skill-load-miss"))).toEqual([]);
  });
});
