import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  playerOneBundledContentDirCandidates,
  resolvePlayerOneBundledFlowdownDir,
  resolvePlayerOneBundledSkillsDir,
  resolvePlayerOneFlowdownCliPath,
  resolvePlayerOneFlowdownRuntimeJsDir,
} from "./bundled-content-dir.js";
import { playerOneBundledTemplatesDirCandidates } from "./bundled-templates.js";

/**
 * Bundled content used to live in three different places depending on how the
 * platform was installed, and picking the wrong one FAILS SILENTLY: an absent
 * content directory is legitimately "nothing here" to every caller that reads
 * one, so the skill watcher would simply stop watching the shipped skills and
 * nothing would raise. Ruling R4 collapsed the three layouts to one --
 * `<package root>/assets/<dir>` -- and this suite pins BOTH halves of that:
 * the one rung that exists, and the old rungs that must NOT come back (a
 * husk in a dead location must never shadow the shipped content).
 */

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-content-dir-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function make(...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("where a bundled content directory is", () => {
  it("answers the package's assets dir, and nothing else", () => {
    const packageRoot = make("pkg");
    const assetsSkills = make("pkg", "assets", "skills");
    // Every dead layout exists as a husk, and none may be a candidate.
    make("plugin", "skills"); // the old repo-sibling layout
    make("pkg", "team-orchestration", "skills"); // the old image layout
    make("home", ".1p", "extensions", "team-orchestration", "skills"); // old bare metal

    const candidates = playerOneBundledContentDirCandidates(packageRoot, "skills");
    expect(candidates).toEqual([path.resolve(assetsSkills)]);
  });

  it("answers the same shape whether or not the directory exists yet", () => {
    // Pure over the filesystem: the candidate list is layout, not probing.
    const packageRoot = path.join(root, "not-created");
    expect(playerOneBundledContentDirCandidates(packageRoot, "docs")).toEqual([
      path.resolve(path.join(packageRoot, "assets", "docs")),
    ]);
  });

  it("has no candidates without a package root", () => {
    expect(playerOneBundledContentDirCandidates(null, "skills")).toEqual([]);
  });

  it("resolves the root itself for the empty dirname, which is what bundledRoots() reads", () => {
    const packageRoot = make("pkg2");
    make("pkg2", "assets");
    expect(playerOneBundledContentDirCandidates(packageRoot, "")).toEqual([
      path.resolve(path.join(packageRoot, "assets")),
    ]);
  });

  it("gives the templates face exactly the candidates the general one gives", () => {
    const packageRoot = make("pkg3");
    expect(playerOneBundledTemplatesDirCandidates(packageRoot)).toEqual(
      playerOneBundledContentDirCandidates(packageRoot, "templates"),
    );
  });

  it("answers the repo's own shipped skills when this suite runs from a checkout", () => {
    // The no-parameter entry point, exercised for real rather than steered:
    // running the tests IS the source-checkout layout, and the shipped skills
    // the watcher must see are the repo's committed assets.
    const resolved = resolvePlayerOneBundledSkillsDir();

    expect(resolved.endsWith(path.join("assets", "skills"))).toBe(true);
    expect(fs.existsSync(path.join(resolved, "search-router", "SKILL.md"))).toBe(true);
  });

  it("answers the repo's own shipped Flowdown CLI and JS runtime from assets/flowdown", () => {
    const flowdownDir = resolvePlayerOneBundledFlowdownDir();
    const runtimeJsDir = resolvePlayerOneFlowdownRuntimeJsDir();
    const cliPath = resolvePlayerOneFlowdownCliPath();

    expect(flowdownDir.endsWith(path.join("assets", "flowdown"))).toBe(true);
    expect(runtimeJsDir).toBe(path.join(flowdownDir, "runtime", "js"));
    expect(cliPath).toBe(path.join(flowdownDir, "runtime", "cli", "flowdown.mjs"));
    expect(fs.existsSync(path.join(runtimeJsDir, "flowdown-runtime.mjs"))).toBe(true);
    expect(fs.existsSync(cliPath)).toBe(true);
  });
});
