/**
 * Characterisation pins for the three `flowdown-lint` exports no test named:
 * `listInstalledSkillNames`, `resolveFlowPath` and the advertised
 * `FlowdownLintInput` schema, plus `resolveAgentFlowPath`, which only a comment
 * mentioned.
 *
 * Chunk 17, lane 17B, series 17B-f. Written green against
 * `plugin/src/tools/flowdown-lint.ts`, then repointed with it at
 * `runtime/src/agents/tools/flowdown/flowdown-lint.ts`.
 *
 * `listInstalledSkillNames` is the set lint rule R2 validates every
 * `RUN SKILL:` target against. Too small and the linter refuses a flow that
 * would run; too large and it passes one that will fail at the first step. The
 * root set is therefore pinned as a SET, on a fixture shaped like a real
 * install -- which is also the proof for the config-home ruling: this suite is
 * written before the `__dirname` roots are replaced and must pass unchanged
 * after, because the two sets are identical.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  FlowdownLintInput,
  listInstalledSkillNames,
  resolveAgentFlowPath,
  resolveFlowPath,
} from "../../runtime/src/agents/tools/flowdown/flowdown-lint.js";

let home: string;
let configHome: string;
let workspaceDir: string;
let previousPlayerOneHome: string | undefined;

/** `<root>/<name>/SKILL.md`, the only shape the scan counts. */
function seedSkill(root: string, name: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"), `# ${name}\n`, "utf8");
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "flowdown-lint-roots-"));
  configHome = join(home, ".1p");
  workspaceDir = join(home, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  previousPlayerOneHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = home;
});

afterEach(() => {
  if (previousPlayerOneHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousPlayerOneHome;
  rmSync(home, { recursive: true, force: true });
});

describe("listInstalledSkillNames: the roots R2 validates against", () => {
  /**
   * The shape of a real install: the plugin's three bundled trees are SYNCED
   * into the config home (agents/skills/sync.ts does that), so they are read
   * from there and not from the plugin directory.
   */
  it("reads the workspace, the config home's skills and skill-data, and every role-scoped tree", async () => {
    seedSkill(join(workspaceDir, "skills"), "workspace-only");
    seedSkill(join(configHome, "skills"), "shared");
    seedSkill(join(configHome, "skill-data"), "data-backed");
    seedSkill(join(configHome, "skills-agent"), "role-agent");
    seedSkill(join(configHome, "skills-sandbox"), "role-sandbox");

    expect((await listInstalledSkillNames(workspaceDir)).toSorted()).toEqual([
      "data-backed",
      "role-agent",
      "role-sandbox",
      "shared",
      "workspace-only",
    ]);
  });

  it("lowercases every name, so R2 compares case-insensitively", async () => {
    seedSkill(join(configHome, "skills"), "MixedCase");
    expect(await listInstalledSkillNames(workspaceDir)).toEqual(["mixedcase"]);
  });

  it("counts a directory only when it holds a SKILL.md", async () => {
    mkdirSync(join(configHome, "skills", "no-manifest"), { recursive: true });
    seedSkill(join(configHome, "skills"), "real");
    expect(await listInstalledSkillNames(workspaceDir)).toEqual(["real"]);
  });

  it("skips dot-directories and plain files", async () => {
    seedSkill(join(configHome, "skills"), ".hidden");
    writeFileSync(join(configHome, "skills", "loose.md"), "x", "utf8");
    seedSkill(join(configHome, "skills"), "real");
    expect(await listInstalledSkillNames(workspaceDir)).toEqual(["real"]);
  });

  it("dedupes a name that appears in more than one root", async () => {
    seedSkill(join(workspaceDir, "skills"), "shared");
    seedSkill(join(configHome, "skills"), "shared");
    expect(await listInstalledSkillNames(workspaceDir)).toEqual(["shared"]);
  });

  it("answers empty rather than throwing when no root exists at all", async () => {
    expect(await listInstalledSkillNames(join(home, "absent"))).toEqual([]);
  });

  /**
   * The CONTROL for the config-home ruling. A tree under the config home that
   * is neither `skills`, `skill-data`, nor `skills-*` must NOT be read -- so
   * the pins above are about the named roots and not about "everything under
   * the config home".
   */
  it("does not read an unrelated directory under the config home", async () => {
    seedSkill(join(configHome, "extensions"), "not-a-skill-root");
    seedSkill(join(configHome, "skills"), "real");
    expect(await listInstalledSkillNames(workspaceDir)).toEqual(["real"]);
  });
});

describe("resolveFlowPath: turning a caller's path into one on disk", () => {
  it("returns an absolute path unchanged when no workspace is named", async () => {
    expect(await resolveFlowPath("/srv/flows/a/FLOW.md", undefined)).toBe("/srv/flows/a/FLOW.md");
  });

  it("normalises backslashes to forward slashes", async () => {
    expect(await resolveFlowPath("C:\\flows\\a\\FLOW.md", undefined)).toBe("C:/flows/a/FLOW.md");
  });

  /**
   * OBSERVED, and it exists because the UI's path building is fragile: a path
   * that contains its own prefix twice is collapsed rather than refused.
   */
  it("collapses a path that repeats its own prefix", async () => {
    expect(await resolveFlowPath("/home/user/main/home/user/main/flow.md", undefined)).toBe(
      "/home/user/main/flow.md",
    );
  });

  it("leaves a relative path alone when there is no workspace to join it to", async () => {
    expect(await resolveFlowPath("flows/a/FLOW.md", undefined)).toBe("flows/a/FLOW.md");
  });
});

describe("the advertised lint schema", () => {
  it("requires a path and offers the workspace and flows-dir overrides", () => {
    expect(FlowdownLintInput.required).toEqual(["path"]);
    expect(Object.keys(FlowdownLintInput.properties).toSorted()).toEqual([
      "flowsDir",
      "path",
      "workspaceId",
    ]);
  });

  it("still tells the caller a FLOW.md, a flow dir or the flows/ parent all work", () => {
    expect(FlowdownLintInput.properties.path.description).toContain(
      "a flow directory, or the parent `flows/` directory to lint every flow",
    );
  });
});

describe("resolveAgentFlowPath: the Workspace boundary", () => {
  it("resolves a relative path inside the agent's own workspace without an access check", async () => {
    const resolved = await resolveAgentFlowPath({
      rawPath: "flows/a/FLOW.md",
      workspaceDir,
      context: {},
    });
    expect(resolved).toEqual({
      resolved: resolve(workspaceDir, "flows/a/FLOW.md"),
      workspaceRoot: workspaceDir,
    });
  });

  it("keeps an absolute path inside the agent's workspace, and reports that root", async () => {
    const inside = join(workspaceDir, "flows", "a", "FLOW.md");
    expect(await resolveAgentFlowPath({ rawPath: inside, workspaceDir, context: {} })).toEqual({
      resolved: resolve(inside),
      workspaceRoot: workspaceDir,
    });
  });
});
