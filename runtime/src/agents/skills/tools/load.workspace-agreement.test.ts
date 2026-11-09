/**
 * GitHub #711, at the tool boundary: whatever `skills_search` reports as a
 * workspace skill, `skills_load` loads by that name; and when a load misses,
 * the result names the paths it read instead of offering the requested name
 * back as a "closest match".
 *
 * Real catalog, real walk, real search index (empty), temp home. The tool's
 * injected dependencies (notes, hints, bundle roots) are inert stubs because
 * none of them decides whether a body resolves.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePlayerOneCustomSkillsDir } from "../../../canon/paths.js";
import { resetSkillCatalogForTest } from "../catalog/wiring.js";
import { clearWorkspaceSkillScanCache, resetSearchIndexForTest, searchSkills } from "../sync.js";
import { createSkillsLoadTool } from "./load.js";

let home: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};

function place(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n# ${name} body\n`, "utf8");
  return file;
}

/**
 * `held` is what the caller's prompt prefix holds, the policy `skills_load` is
 * given in production (`prefix-held.ts`). Without it the tool is an unknown
 * caller: no agent id, nothing held.
 */
function tool(opts?: { sandbox?: boolean }, held?: readonly string[]) {
  return createSkillsLoadTool(
    {
      resolveEffectiveHintedSkills: async () => new Set<string>(),
      ...(held ? { resolvePrefixHeldSkills: async () => new Set(held) } : {}),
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
    held ? "analyst" : undefined,
    undefined,
    opts,
  );
}

async function load(name: string, opts?: { sandbox?: boolean }, held?: readonly string[]): Promise<string> {
  return (await tool(opts, held).execute("call", { skill: name })) as string;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skills-load-agree-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, ".1p", "workspaces", "main");
  mkdirSync(join(workspace, "skills"), { recursive: true });
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
});

afterEach(() => {
  resetSkillCatalogForTest();
  resetSearchIndexForTest();
  clearWorkspaceSkillScanCache();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe("skills_search and skills_load agree on workspace skills", () => {
  it("loads a skill outside <workspace>/skills/ that search reports as workspace", async () => {
    const stray = place(join(workspace, "lovable", "lovable-workflow"), "lovable-workflow");

    const found = await searchSkills("lovable workflow", 5, workspace);
    expect(found).toEqual([expect.objectContaining({ name: "lovable-workflow", path: stray, isWorkspaceLocal: true })]);

    const out = await load("lovable-workflow");
    expect(out).toContain("# Skill: lovable-workflow");
    expect(out).toContain(`Source: workspace (\`${stray}\`)`);
    expect(out).toContain("# lovable-workflow body");
    // The body sits outside the catalogued scope; the agent is told what that
    // costs instead of a persistent pin failing silently on the next turn.
    expect(out).toContain(`sits outside \`${join(workspace, "skills")}\``);
    expect(out).not.toContain("No skill matched");
  });

  it("never lists a skill the caller's prefix holds and skips loading one, whatever its name", async () => {
    // Operator ruling 2026-09-16: what is built into every turn's base prompt
    // spends tokens as a search row and is a no-op as a load, named, never a
    // miss. The set is the caller's force-loaded list, not a name pattern: a
    // held skill that is no nano-* (a role's job skill) is left out the same way.
    place(join(workspace, "skills", "nano-thing"), "nano-thing");
    place(join(workspace, "skills", "job-thing"), "job-thing");
    place(join(workspace, "skills", "thing-helper"), "thing-helper");
    const held = ["nano-thing", "job-thing"];

    const found = await searchSkills("thing", 5, workspace, undefined, undefined, undefined, new Set(held));
    expect(found.map((s) => s.name)).toEqual(["thing-helper"]);

    expect(await load("nano-thing", undefined, held)).toBe("skipped, base prompt loaded: nano-thing");
    expect(await load("job-thing", undefined, held)).toBe("skipped, base prompt loaded: job-thing");
    const both = (await tool(undefined, held).execute("call", { skills: ["thing-helper", "nano-thing"] })) as string;
    expect(both).toContain("# thing-helper body");
    expect(both).toContain("skipped, base prompt loaded: nano-thing");
    expect(both).not.toContain("No skills matched");
  });

  it("skips a skill context_search already inlined in this chat, but still previews or pins it", async () => {
    place(join(workspace, "skills", "image-generation"), "image-generation");
    place(join(workspace, "skills", "thing-helper"), "thing-helper");
    const inlined = createSkillsLoadTool(
      {
        resolveEffectiveHintedSkills: async () => new Set<string>(),
        hydratedSkills: async () => new Set(["image-generation"]),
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
      "main",
      "agent:main:aa:chat-1",
    );
    const both = (await inlined.execute("call", { skills: ["image-generation", "thing-helper"] })) as string;
    expect(both).toContain("# thing-helper body");
    expect(both).not.toContain("# image-generation body");
    expect(both).toContain(
      "already in this chat in full (use that text; `persistent: true` loads it again and keeps it): image-generation",
    );
    const preview = (await inlined.execute("call", { skill: "image-generation", preview: true })) as string;
    expect(preview).toContain("image-generation");
    expect(preview).not.toContain("already in this chat");
  });

  it("holds no name by pattern: a nano-* skill the caller's prefix does not hold is listed and loads", async () => {
    // A role that does not force-load a nano skill finds it, and a skill that
    // left the prefix is findable. An unknown caller holds nothing at all.
    place(join(workspace, "skills", "nano-thing"), "nano-thing");
    place(join(workspace, "skills", "thing-helper"), "thing-helper");

    const found = await searchSkills("thing", 5, workspace);
    expect(found.map((s) => s.name).toSorted()).toEqual(["nano-thing", "thing-helper"]);
    const heldElsewhere = await searchSkills("thing", 5, workspace, undefined, undefined, undefined, new Set(["x"]));
    expect(heldElsewhere.map((s) => s.name).toSorted()).toEqual(["nano-thing", "thing-helper"]);

    expect(await load("nano-thing")).toContain("# nano-thing body");
    expect(await load("nano-thing", undefined, ["something-else"])).toContain("# nano-thing body");
  });

  it("loads only a skill named by one folder name, never a path to a SKILL.md elsewhere", async () => {
    const outside = join(home, "elsewhere", "private-skill");
    place(outside, "private-skill");
    const fromCustom = relative(resolvePlayerOneCustomSkillsDir(), outside);
    const fromWorkspace = relative(join(workspace, "skills"), outside);

    for (const name of [fromCustom, fromWorkspace, "group/skill", "group\\skill", "..", "."]) {
      for (const sandbox of [false, true]) {
        const out = await load(name, { sandbox });
        expect(out, `${name} sandbox=${sandbox}`).toMatch(/^skills_load: error \| not a skill name: /);
        expect(out).not.toContain("# private-skill body");
      }
    }
  });

  it("loads a skill written since the catalog last scanned the workspace", async () => {
    place(join(workspace, "skills", "old"), "old");
    expect(await load("old")).toContain("# Skill: old");

    const fresh = place(join(workspace, "skills", "fresh"), "fresh");
    const out = await load("fresh");
    expect(out).toContain("# Skill: fresh");
    expect(out).toContain(`Source: workspace (\`${fresh}\`)`);
    // Under skills/ is the catalogued scope: no stray note.
    expect(out).not.toContain("sits outside");
  });

  // A config home reachable through a directory symlink has two names. The
  // catalogue reports a body under the name it scanned, the workspace dir
  // arrives under the other, and a string compare called every catalogued
  // skill stray.
  it("does not flag a catalogued skill as stray when the workspace arrives under an alias of its home", async () => {
    place(join(workspace, "skills", "inside"), "inside");
    expect(await load("inside")).not.toContain("sits outside");

    symlinkSync(join(home, ".1p"), join(home, "home-alias"), "dir");
    workspace = join(home, "home-alias", "workspaces", "main");
    const out = await load("inside");
    expect(out).toContain("# Skill: inside");
    expect(out).not.toContain("sits outside");
  });

  it("loads a stray for a jailed agent through sandbox_skills_load", async () => {
    const stray = place(join(workspace, "tools", "own"), "own");
    const out = await load("own", { sandbox: true });
    expect(out).toContain("# Skill: own");
    expect(out).toContain(stray);
  });
});

describe("a load miss", () => {
  it("names the paths it read rather than a bare 'no match'", async () => {
    const out = await load("nope");
    expect(out).toMatch(/^# No skill matched "nope"/);
    expect(out).toContain("Looked in:");
    expect(out).toContain(join(workspace, "skills", "nope", "SKILL.md"));
    expect(out).toContain(join(resolvePlayerOneCustomSkillsDir(), "nope", "SKILL.md"));
    expect(out).toContain("(global)");
    expect(out).toContain("(child)");
  });

  it("lists the closest skills for a slightly wrong name, from the search the catalogue uses", async () => {
    for (const name of ["british-writing-style", "american-writing-style", "writing-style"]) {
      place(join(workspace, "skills", name), name);
    }
    const out = await load("writing-style-british");
    expect(out).toMatch(/^# No skill matched "writing-style-british"/);
    expect(out).toContain("Closest matches — retry with one of these exact names:");
    for (const name of ["british-writing-style", "american-writing-style", "writing-style"]) {
      expect(out).toContain(`**${name}**`);
    }
  });

  it("says there is no close match when nothing comes near", async () => {
    place(join(workspace, "skills", "writing-style"), "writing-style");
    const out = await load("qqqxv");
    expect(out).toContain("No close matches.");
  });

  it("does not offer the requested name back as a match to retry", async () => {
    // Search's memo still lists a skill deleted inside its 30 s window: the
    // one shape left in which search reports a name the load cannot read.
    const gone = place(join(workspace, "tools", "gone"), "gone");
    await expect(searchSkills("gone", 5, workspace)).resolves.toHaveLength(1);
    unlinkSync(gone);

    const out = await load("gone");
    expect(out).toMatch(/^# No skill matched "gone"/);
    expect(out).toContain(`\`skills_search\` lists **gone** at \`${gone}\`, but no readable SKILL.md was found there`);
    expect(out).not.toContain("retry with one of these exact names");
    expect(out).toContain("Looked in:");
  });
});
