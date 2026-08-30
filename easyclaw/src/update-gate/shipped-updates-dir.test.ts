import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { easyConfigHomePath } from "../canon/paths.js";
import { easyShippedUpdatesDirCandidates, resolveEasyShippedUpdatesDir } from "./shipped-updates-dir.js";

/**
 * The shipped release notes are plugin CONTENT, and content sits in a
 * different place per install layout. The gate used to be handed the
 * directory by the plugin, which found it by adjacency to its own bundle; the
 * `before_prompt_build` directive is gateway code now (plugin-migration chunk
 * 22), so the gateway answers the same question through the canon's
 * three-layout fact. A wrong answer fails SILENTLY -- a missing directory is
 * legitimately "no notes this release" -- so each layout is pinned by building
 * it on disk. The tests lane pins that a source checkout's answer equals the
 * plugin's own (`tests/unit/shipped-updates-dir.test.ts`).
 */

let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-updates-dir-"));
  for (const key of ["EASY_HOME", "OPENCLAW_HOME"]) saved[key] = process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function make(...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("where the shipped release notes are", () => {
  it("names the repo's plugin/version-updates first in a source checkout, then the image copy, then bare metal", () => {
    const packageRoot = make("repo", "easyclaw");
    make("repo", "easyclaw", "src");
    fs.writeFileSync(path.join(root, "repo", ".git"), "gitdir: elsewhere\n");
    process.env.EASY_HOME = make("home");

    expect(easyShippedUpdatesDirCandidates(packageRoot)).toEqual([
      path.resolve(root, "repo", "plugin", "version-updates"),
      path.resolve(packageRoot, "team-orchestration", "version-updates"),
      path.resolve(easyConfigHomePath("extensions", "team-orchestration", "version-updates")),
    ]);
  });

  it("in the image the copy beside the gateway comes first, bare metal second", () => {
    const packageRoot = make("app");
    make("app", "dist");
    process.env.EASY_HOME = make("home");

    expect(easyShippedUpdatesDirCandidates(packageRoot)).toEqual([
      path.resolve(packageRoot, "team-orchestration", "version-updates"),
      path.resolve(easyConfigHomePath("extensions", "team-orchestration", "version-updates")),
    ]);
  });

  it("with no package root at all only the bare-metal extension directory remains", () => {
    process.env.EASY_HOME = make("home");
    expect(easyShippedUpdatesDirCandidates(null)).toEqual([
      path.resolve(easyConfigHomePath("extensions", "team-orchestration", "version-updates")),
    ]);
  });

  it("resolves to an existing bare-metal directory on this box, and to that path when nothing exists", () => {
    // The resolver runs against THIS process's package root, which is a source
    // checkout here; the repo ships no plugin/version-updates (the image copies
    // ops/updates there), so the answer is the bare-metal path under the home
    // this test controls -- present or not, the same string, which is the
    // "no notes" shape the reader already logs.
    process.env.EASY_HOME = make("home");
    const bareMetal = path.resolve(easyConfigHomePath("extensions", "team-orchestration", "version-updates"));
    const candidates = easyShippedUpdatesDirCandidates(null);
    expect(candidates).toEqual([bareMetal]);

    const resolved = resolveEasyShippedUpdatesDir();
    expect(resolved.endsWith(`${path.sep}version-updates`)).toBe(true);
    if (!fs.existsSync(path.join(root, "..", "plugin", "version-updates"))) {
      // Nothing above bare metal exists in a checkout that ships no notes.
      fs.mkdirSync(bareMetal, { recursive: true });
      expect(resolveEasyShippedUpdatesDir()).toBe(bareMetal);
    }
  });
});
