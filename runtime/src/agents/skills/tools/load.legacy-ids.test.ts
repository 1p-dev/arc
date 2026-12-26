/**
 * A shipped skill named by its id from before the rename loads under the id
 * it ships under now. Task text, notes and skills written before Player One
 * say `easy-workspaces` or `rider-router`; the rename shipped those skills as
 * `player-one-workspaces` and `sidekick-router`, so the load missed.
 *
 * Real resolver and catalog over a temporary home; the tool's injected
 * dependencies are inert stubs, as in `load.miss-log.test.ts`.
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
const saved: Record<string, string | undefined> = {};

function tool(extra: Partial<Parameters<typeof createSkillsLoadTool>[0]> = {}, sessionKey?: string) {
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
      ...extra,
    },
    workspace,
    "analyst",
    sessionKey,
  );
}

function writeSkill(name: string, body: string): void {
  const dir = join(workspace, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n\n${body}\n`);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-load-legacy-ids-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  workspace = join(home, ".1p", "workspaces", "analyst");
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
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

describe("skills_load of a renamed skill this chat already holds", () => {
  it("names the rename beside the skip", async () => {
    writeSkill("voice-router", "# voice router body");
    const out = (await tool({ hydratedSkills: async () => new Set(["voice-router"]) }, "agent:analyst:main").execute(
      "call",
      { skill: "voice-setup" },
    )) as string;
    expect(out).toContain("voice-setup is now called voice-router.");
    expect(out).toContain("already in this chat in full");
  });
});

describe("skills_load with a shipped skill's pre-rename id", () => {
  it("loads the skill under the id it ships under now", async () => {
    writeSkill("player-one-workspaces", "# current workspaces body");
    writeSkill("sidekick-router", "# current sidekick body");

    const out = (await tool().execute("call", { skills: ["easy-workspaces", "rider-router"] })) as string;

    expect(out).toContain("# Skill: player-one-workspaces");
    expect(out).toContain("# current workspaces body");
    expect(out).toContain("# Skill: sidekick-router");
    expect(out).toContain(
      "easy-workspaces is now called player-one-workspaces; rider-router is now called sidekick-router.",
    );
    expect(out).not.toContain("missed:");
  });

  it("keeps a skill that still answers to the old id", async () => {
    writeSkill("easy-workspaces", "# the operator's own copy");
    writeSkill("player-one-workspaces", "# current workspaces body");

    const out = (await tool().execute("call", { skill: "easy-workspaces" })) as string;

    expect(out).toContain("# the operator's own copy");
    expect(out).not.toContain("is now called");
    expect(out).not.toContain("# current workspaces body");
  });

  // mai live check, 2026-11-16: skills_load("voice-setup") missed after voice-setup became voice-router.
  it("loads a skill renamed on its own (RENAMED_SKILLS) under its new name", async () => {
    writeSkill("voice-router", "# voice router body");

    const out = (await tool().execute("call", { skill: "voice-setup" })) as string;

    expect(out).toContain("# Skill: voice-router");
    expect(out).toContain("voice-setup is now called voice-router.");
    expect(out).toContain("# voice router body");
    expect(out).not.toContain("missed:");
  });

  it("still misses a name that was never a shipped skill", async () => {
    writeSkill("player-one-workspaces", "# current workspaces body");

    const out = (await tool().execute("call", { skill: "easy-workspace" })) as string;

    expect(out).toContain("easy-workspace");
    expect(out).not.toContain("# current workspaces body");
  });
});
