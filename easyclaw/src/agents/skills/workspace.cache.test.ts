import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bumpSkillsSnapshotVersion } from "./refresh.js";
import { clearWorkspaceSkillCachesForTest, loadWorkspaceSkillEntries } from "./workspace.js";

// The shared skill-source caches (#234): channel native-command registration
// builds a skills snapshot per agent, and before these memos each build
// re-walked and re-parsed the same bundled/managed trees (~430ms x 22 agents
// = a 10.8s post-ready event-loop block measured live on 0.3.122).

const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkill(root: string, name: string, description: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, "SKILL.md");
  fs.writeFileSync(
    filePath,
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`,
    "utf-8",
  );
  return filePath;
}

beforeEach(() => {
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_BUNDLED_PLUGINS_DIR"]) {
    savedEnv[key] = process.env[key];
  }
  // Keep plugin-skill discovery away from the developer's real state dir.
  process.env.OPENCLAW_STATE_DIR = makeTempDir("skills-cache-state-");
  process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";
  clearWorkspaceSkillCachesForTest();
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function loadFor(workspaceDir: string, dirs: { bundled: string; managed: string }) {
  return loadWorkspaceSkillEntries(workspaceDir, {
    bundledSkillsDir: dirs.bundled,
    managedSkillsDir: dirs.managed,
  });
}

describe("shared skill-source caches", () => {
  it("shares workspace-independent skill lists across workspaces until the epoch bumps", () => {
    const bundled = makeTempDir("skills-cache-bundled-");
    const managed = makeTempDir("skills-cache-managed-");
    writeSkill(bundled, "alpha", "first version");
    const workspaceA = makeTempDir("skills-cache-ws-a-");
    const workspaceB = makeTempDir("skills-cache-ws-b-");

    const first = loadFor(workspaceA, { bundled, managed });
    const second = loadFor(workspaceB, { bundled, managed });

    const alphaA = first.find((entry) => entry.skill.name === "alpha");
    const alphaB = second.find((entry) => entry.skill.name === "alpha");
    expect(alphaA).toBeDefined();
    // Same object instance = the bundled list came from the shared cache
    // instead of a fresh walk per workspace.
    expect(alphaB?.skill).toBe(alphaA?.skill);

    bumpSkillsSnapshotVersion();

    const third = loadFor(workspaceB, { bundled, managed });
    const alphaAfterBump = third.find((entry) => entry.skill.name === "alpha");
    expect(alphaAfterBump).toBeDefined();
    expect(alphaAfterBump?.skill).not.toBe(alphaA?.skill);
  });

  it("keeps workspace-local skills out of the shared cache", () => {
    const bundled = makeTempDir("skills-cache-bundled-");
    const managed = makeTempDir("skills-cache-managed-");
    const workspaceA = makeTempDir("skills-cache-ws-a-");
    const workspaceB = makeTempDir("skills-cache-ws-b-");
    writeSkill(path.join(workspaceA, "skills"), "local-only", "workspace A private skill");

    const first = loadFor(workspaceA, { bundled, managed });
    const second = loadFor(workspaceB, { bundled, managed });

    expect(first.some((entry) => entry.skill.name === "local-only")).toBe(true);
    expect(second.some((entry) => entry.skill.name === "local-only")).toBe(false);
  });

  it("refreshes frontmatter on file change even before an epoch bump", () => {
    const bundled = makeTempDir("skills-cache-bundled-");
    const managed = makeTempDir("skills-cache-managed-");
    const workspace = makeTempDir("skills-cache-ws-");
    const filePath = writeSkill(bundled, "gamma", "before edit");

    const first = loadFor(workspace, { bundled, managed });
    expect(
      first.find((entry) => entry.skill.name === "gamma")?.frontmatter.description,
    ).toBe("before edit");

    // Different content length defeats the mtime+size validation on purpose.
    fs.writeFileSync(
      filePath,
      `---\nname: gamma\ndescription: after the edit landed\n---\n\nBody of gamma, updated.\n`,
      "utf-8",
    );

    const second = loadFor(workspace, { bundled, managed });
    expect(
      second.find((entry) => entry.skill.name === "gamma")?.frontmatter.description,
    ).toBe("after the edit landed");
  });
});
