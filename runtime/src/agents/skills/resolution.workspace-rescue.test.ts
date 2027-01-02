/**
 * GitHub #711: `skills_search` reports a workspace skill and `skills_load`
 * misses it. The two tools read two sets -- search walks the live workspace
 * two levels deep, the resolver's workspace leg is a catalog lookup limited to
 * `<workspace>/skills/` and refreshed on a five-minute sweep -- so a skill
 * outside `skills/`, or newer than the sweep, is in one and not the other.
 *
 * The rescue is opt-in (`workspaceRescue`) and only `skills_load` passes it;
 * the per-turn callers must keep the pure lookup, so every case here pairs the
 * rescued call with a control that proves the plain call still misses.
 *
 * Real catalog, real walk, temp home: the catalog and the walk are the
 * mechanisms under test, so mocking either would prove nothing.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneConfigHomePath, resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import { resolveAgentSkillRole } from "./agent-skill-role.js";
import { catalogWorkspaceSkillFileByDir, resetSkillCatalogForTest } from "./catalog/wiring.js";
import {
  describeSkillLookup,
  resolveSkillWithContext,
  resolveWorkspaceSkill,
  type WorkspaceSkillWalk,
} from "./resolution.js";
import { clearWorkspaceSkillScanCache, discoverWorkspaceSkills } from "./sync.js";

let home: string;
let workspace: string;
const saved: Record<string, string | undefined> = {};
const AGENT = "agent-a";

/** A SKILL.md named after its directory, with the marker as its body. */
function place(dir: string, marker: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${basename(dir)}\ndescription: ${marker}\n---\n\n# ${marker}\n`, "utf8");
  return file;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "skill-rescue-"));
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_WORKSPACE_DIR"]) {
    saved[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = join(home, "state");
  delete process.env.PLAYER_ONE_WORKSPACE_DIR;
  mkdirSync(join(home, ".1p"), { recursive: true });
  workspace = join(home, ".1p", "workspaces", AGENT);
  mkdirSync(join(workspace, "skills"), { recursive: true });
  resetSkillCatalogForTest();
  clearWorkspaceSkillScanCache();
});

afterEach(() => {
  resetSkillCatalogForTest();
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

const ctx = () => ({ agentId: AGENT, workspaceDir: workspace });
const rescue = { workspaceRescue: discoverWorkspaceSkills };

describe("a workspace skill newer than the catalog sweep", () => {
  it("loads with the rescue, and the catalog carries it afterwards", async () => {
    place(join(workspace, "skills", "old"), "Old");
    // The first lookup registers and scans this workspace; the catalog now
    // holds `old` and nothing else until the next sweep.
    await expect(resolveSkillWithContext("old", ctx())).resolves.toMatchObject({ source: "workspace" });

    const fresh = place(join(workspace, "skills", "fresh"), "Fresh");

    // Control: the plain lookup (what the turn path uses) still misses it.
    await expect(resolveSkillWithContext("fresh", ctx())).resolves.toBeNull();

    await expect(resolveSkillWithContext("fresh", ctx(), rescue)).resolves.toMatchObject({
      source: "workspace",
      skillFile: fresh,
      content: expect.stringContaining("# Fresh"),
    });

    // The rescue refreshed the catalog rather than answering only this call:
    // the plain lookup, and so the per-turn force-load of a pinned skill, now
    // sees it without waiting for the sweep.
    await expect(catalogWorkspaceSkillFileByDir(workspace, "fresh")).resolves.toBe(fresh);
    await expect(resolveSkillWithContext("fresh", ctx())).resolves.toMatchObject({ skillFile: fresh });
  });

  it("keeps workspace precedence over a shared body of the same name", async () => {
    await expect(resolveSkillWithContext("nothing-yet", ctx())).resolves.toBeNull(); // registers the workspace
    place(playerOneConfigHomePath("skills", "shadowed"), "Global");
    const local = place(join(workspace, "skills", "shadowed"), "Local");

    // Control: without the rescue the stale catalog lets the global body win.
    await expect(resolveSkillWithContext("shadowed", ctx())).resolves.toMatchObject({ source: "global" });

    await expect(resolveSkillWithContext("shadowed", ctx(), rescue)).resolves.toMatchObject({
      source: "workspace",
      skillFile: local,
    });
  });
});

describe("a workspace skill outside <workspace>/skills/", () => {
  it("loads through the search walk, and stays out of the catalog by contract", async () => {
    const stray = place(join(workspace, "tools", "stray"), "Stray");

    // The search's own set lists it as a workspace skill.
    await expect(discoverWorkspaceSkills(workspace)).resolves.toEqual([
      expect.objectContaining({ name: "stray", path: stray, isWorkspaceLocal: true }),
    ]);

    // Control: the plain lookup misses it.
    await expect(resolveSkillWithContext("stray", ctx())).resolves.toBeNull();

    await expect(resolveSkillWithContext("stray", ctx(), rescue)).resolves.toMatchObject({
      source: "workspace",
      skillFile: stray,
      dir: join(workspace, "tools", "stray"),
    });

    // Invariant 4 of the re-architecture: the catalog's workspace scope is
    // `skills/` only. The rescue does not widen it.
    await expect(catalogWorkspaceSkillFileByDir(workspace, "stray")).resolves.toBeNull();
  });

  it("is reachable for a jailed agent through resolveWorkspaceSkill too", async () => {
    const stray = place(join(workspace, "notes", "own"), "Own");
    await expect(resolveWorkspaceSkill("own", workspace)).resolves.toBeNull();
    await expect(resolveWorkspaceSkill("own", workspace, rescue)).resolves.toMatchObject({
      source: "workspace",
      skillFile: stray,
    });
  });

  it("falls through to the shared rungs when the walk has nothing either", async () => {
    place(playerOneConfigHomePath("skills", "shared-only"), "Shared");
    const walkCalls: string[] = [];
    const walk: WorkspaceSkillWalk = async (dir) => {
      walkCalls.push(dir);
      return [];
    };
    await expect(resolveSkillWithContext("shared-only", ctx(), { workspaceRescue: walk })).resolves.toMatchObject({
      source: "global",
    });
    expect(walkCalls).toEqual([workspace]);
    await expect(resolveSkillWithContext("absent", ctx(), { workspaceRescue: walk })).resolves.toBeNull();
  });
});

describe("the miss report", () => {
  it("names every path the load read, in precedence order", () => {
    const lines = describeSkillLookup("nope", ctx());
    expect(lines[0]).toContain(join(workspace, "skills", "nope", "SKILL.md"));
    expect(lines[0]).toContain(`up to two levels under ${workspace}`);
    // The role rung is whatever the role resolver answers for this agent id
    // (no config in the temp home), and it reads before the shared rungs.
    const role = resolveAgentSkillRole(AGENT);
    expect(lines.slice(1)).toEqual([
      ...(role ? [`${playerOneConfigHomePath(`skills-${role}`, "nope", "SKILL.md")} (global/${role})`] : []),
      `${join(resolvePlayerOneCustomSkillsDir(), "nope", "SKILL.md")} (custom)`,
      `${playerOneConfigHomePath("skills", "nope", "SKILL.md")} (global)`,
      `${playerOneConfigHomePath("skill-data", "nope", "SKILL.md")} (child)`,
    ]);
  });

  it("stops at the workspace for a jailed agent", () => {
    expect(describeSkillLookup("nope", { ...ctx(), sandbox: true })).toHaveLength(1);
    expect(describeSkillLookup("nope", { agentId: AGENT, sandbox: true })).toEqual([]);
  });
});

describe("skill body containment on read", () => {
  it("refuses a catalogued skill link swapped to point outside the skills root without waiting for a sweep", async () => {
    const targetDir = join(workspace, "skills", "shared-target");
    mkdirSync(targetDir, { recursive: true });
    const target = join(targetDir, "body.md");
    writeFileSync(target, "---\nname: alias\ndescription: Target\n---\n\n# Target\n", "utf8");
    const aliasDir = join(workspace, "skills", "alias");
    mkdirSync(aliasDir, { recursive: true });
    const aliasFile = join(aliasDir, "SKILL.md");
    symlinkSync(target, aliasFile);

    await expect(resolveSkillWithContext("alias", ctx())).resolves.toMatchObject({
      source: "workspace",
      content: expect.stringContaining("# Target"),
    });

    const outside = join(home, "outside.md");
    writeFileSync(outside, "---\nname: alias\n---\n\n# Outside\n", "utf8");
    unlinkSync(aliasFile);
    symlinkSync(outside, aliasFile);

    await expect(resolveSkillWithContext("alias", ctx())).resolves.toBeNull();
    await expect(resolveWorkspaceSkill("alias", workspace)).resolves.toBeNull();
    await expect(resolveSkillWithContext("alias", ctx(), rescue)).resolves.toBeNull();
  });

  it("refuses a symlinked skills folder outside the workspace for a sandboxed agent, while keeping it for an ordinary agent", async () => {
    const outsideSkills = join(home, "outside-skills");
    place(join(outsideSkills, "linked-root"), "LinkedRoot");
    rmSync(join(workspace, "skills"), { recursive: true, force: true });
    symlinkSync(outsideSkills, join(workspace, "skills"), "dir");

    await expect(resolveWorkspaceSkill("linked-root", workspace)).resolves.toBeNull();
    await expect(resolveSkillWithContext("linked-root", { ...ctx(), sandbox: true })).resolves.toBeNull();
    await expect(resolveSkillWithContext("linked-root", ctx())).resolves.toMatchObject({
      source: "workspace",
      content: expect.stringContaining("# LinkedRoot"),
    });
  });

  it("still loads an owner-linked skill in custom-skills", async () => {
    const externalDir = join(home, "owner-skills", "linked");
    const externalFile = place(externalDir, "OwnerLinked");
    const customDir = join(resolvePlayerOneCustomSkillsDir(), "linked");
    mkdirSync(customDir, { recursive: true });
    symlinkSync(externalFile, join(customDir, "SKILL.md"));

    await expect(resolveSkillWithContext("linked", ctx())).resolves.toMatchObject({
      source: "custom",
      content: expect.stringContaining("# OwnerLinked"),
    });
  });
});
