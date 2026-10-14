import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { playerOneBundledTemplatesDirCandidates, resolvePlayerOneBundledTemplatesDir } from "./bundled-templates.js";

/**
 * The gallery used to live in three different places depending on how the
 * platform was installed, and picking the wrong one FAILS SILENTLY: a missing
 * templates directory is legitimately "no templates" to the loader, so the
 * Forge shows an empty gallery and nothing raises. Ruling R4 collapsed the
 * layouts to `<package root>/assets/templates`; this pins the one rung, and
 * that the dead layouts stay dead.
 */

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-templates-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function make(...segments: string[]): string {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("where the bundled template gallery is", () => {
  it("answers the package's assets/templates, and no dead layout", () => {
    const packageRoot = make("pkg");
    const assetsTemplates = make("pkg", "assets", "templates");
    // The dead layouts exist as husks, and none may be a candidate: a stale
    // copy in an unconverged deploy must never shadow the shipped gallery.
    make("plugin", "templates");
    make("pkg", "team-orchestration", "templates");
    make("home", ".1p", "extensions", "team-orchestration", "templates");

    expect(playerOneBundledTemplatesDirCandidates(packageRoot)).toEqual([path.resolve(assetsTemplates)]);
  });

  it("is pure over the filesystem: the same shape whether or not it exists", () => {
    const packageRoot = path.join(root, "not-created");
    expect(playerOneBundledTemplatesDirCandidates(packageRoot)).toEqual([
      path.resolve(path.join(packageRoot, "assets", "templates")),
    ]);
  });

  it("answers the repo's own gallery when this suite runs from a checkout", () => {
    // The no-parameter entry point, exercised for real rather than steered:
    // running the tests IS the source-checkout layout, and a developer must get
    // the repo's committed gallery.
    const resolved = resolvePlayerOneBundledTemplatesDir();

    expect(resolved.endsWith(path.join("assets", "templates"))).toBe(true);
    expect(fs.existsSync(path.join(resolved, "packs"))).toBe(true);
  });

  it("never returns a relative path, whatever the candidates were built from", () => {
    const packageRoot = make("app");
    for (const candidate of playerOneBundledTemplatesDirCandidates(packageRoot)) {
      expect(path.isAbsolute(candidate), candidate).toBe(true);
    }
  });
});
