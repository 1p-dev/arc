/**
 * The facts the agent-confirm gate gathers about each target itself, on real
 * files: a file, a folder (its contents counted), a symlink inside the
 * workspace and one leading out of it, a target outside the workspace, and a
 * git work tree, whose state is read from its index without running git.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatherTargetFacts, type WalkBudget } from "./target-facts.js";

let root: string;
let workspace: string;

function budget(): WalkBudget {
  return { entriesLeft: 10_000, signal: new AbortController().signal };
}

async function factsFor(relative: string) {
  return await gatherTargetFacts({
    operand: relative,
    rawPath: path.isAbsolute(relative) ? relative : `${workspace}/${relative}`,
    workspaceRoots: [workspace],
    budget: budget(),
  });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
}

describe.skipIf(process.platform === "win32")("the facts about a delete target", () => {
  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "player-one-exec-confirm-facts-")));
    workspace = path.join(root, "workspace");
    await fs.mkdir(path.join(workspace, "build", "nested"), { recursive: true });
    await fs.writeFile(path.join(workspace, "build", "one.txt"), "12345");
    await fs.writeFile(path.join(workspace, "build", "nested", "two.txt"), "123");
    await fs.writeFile(path.join(workspace, "notes.txt"), "hello");
    await fs.mkdir(path.join(root, "outside"), { recursive: true });
    await fs.symlink(path.join(root, "outside"), path.join(workspace, "away"));
    await fs.symlink(path.join(workspace, "build"), path.join(workspace, "near"));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it("names a file as a file, inside the workspace, with nothing to count", async () => {
    const facts = await factsFor("notes.txt");

    expect(facts).toMatchObject({ exists: true, kind: "file", inWorkspace: true, removes: facts.path });
    expect(facts.contents).toBeUndefined();
    expect(facts.identity).toMatch(/^\d+:\d+$/u);
  });

  it("counts what a folder holds", async () => {
    const facts = await factsFor("build");

    expect(facts).toMatchObject({
      kind: "directory",
      contents: { files: 2, directories: 1, bytes: 8, repositories: 0, complete: true },
    });
  });

  it("says the count is a lower limit when the walk runs out of budget", async () => {
    const facts = await gatherTargetFacts({
      operand: "build",
      rawPath: `${workspace}/build`,
      workspaceRoots: [workspace],
      budget: { entriesLeft: 1, signal: new AbortController().signal },
    });

    expect(facts.contents?.complete).toBe(false);
  });

  it("names a link, where it points and where it resolves, and that rm removes the link itself", async () => {
    const facts = await factsFor("away");

    expect(facts).toMatchObject({
      kind: "symlink",
      symlink: { destination: path.join(root, "outside"), resolves: path.join(root, "outside") },
      removes: path.join(workspace, "away"),
      inWorkspace: true,
    });
  });

  it("follows a link written with a trailing slash to what rm would really remove", async () => {
    const out = await factsFor("away/");
    expect(out).toMatchObject({ removes: path.join(root, "outside"), inWorkspace: false });

    const near = await factsFor("near/");
    expect(near).toMatchObject({ removes: path.join(workspace, "build"), inWorkspace: true });
  });

  it("marks a target outside the workspace, and one that is not there", async () => {
    expect(await factsFor(path.join(root, "outside"))).toMatchObject({ exists: true, inWorkspace: false });
    expect(await factsFor("missing")).toMatchObject({ exists: false, identity: "absent", inWorkspace: true });
  });

  it.each([2, 4])("reads a git work tree's changes from its index, version %i", async (version) => {
    // Files written in the same second as the index are "racily clean", and
    // git zeroes their recorded size, which reads as changed (the safe side).
    // An hour back keeps this case about real changes.
    const past = new Date(Date.now() - 60 * 60 * 1000);
    for (const file of ["build/one.txt", "build/nested/two.txt"]) {
      await fs.utimes(path.join(workspace, file), past, past);
    }
    git(workspace, "init", "-q");
    git(workspace, "add", "build/one.txt", "build/nested/two.txt");
    git(workspace, "update-index", "--index-version", String(version));
    git(workspace, "commit", "-q", "-m", "first");
    await fs.writeFile(path.join(workspace, "build", "one.txt"), "changed and longer");
    await fs.writeFile(path.join(workspace, "build", "new.txt"), "new");

    const facts = await factsFor("build");

    expect(facts.git).toEqual({
      root: workspace,
      removesRepository: false,
      tracked: 2,
      changed: 1,
      missing: 0,
      untracked: 1,
      complete: true,
    });
  });

  it("says when the delete takes the repository itself, history and all", async () => {
    git(workspace, "init", "-q");
    git(workspace, "add", "notes.txt");

    const facts = await gatherTargetFacts({
      operand: "workspace",
      rawPath: workspace,
      workspaceRoots: [root],
      budget: budget(),
    });

    expect(facts.git).toMatchObject({ root: workspace, removesRepository: true, tracked: 1 });
    expect(facts.contents?.repositories).toBe(1);
  });

  it("does not run git: a repository's own fsmonitor hook stays unrun", async () => {
    git(workspace, "init", "-q");
    git(workspace, "add", "notes.txt");
    const marker = path.join(root, "hook-ran");
    const hook = path.join(root, "hook.sh");
    await fs.writeFile(hook, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    git(workspace, "config", "core.fsmonitor", hook);

    const facts = await factsFor("build");

    expect(facts.git).toMatchObject({ root: workspace, tracked: 0, untracked: 2 });
    await expect(fs.access(marker)).rejects.toThrow();
  });
});
