import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  easyBundledTemplatesDirCandidates,
  resolveEasyBundledTemplatesDir,
} from "./bundled-templates.js";
import { easyConfigHomePath } from "./paths.js";

/**
 * The gallery lives in three different places depending on how the platform was
 * installed, and picking the wrong one FAILS SILENTLY: a missing templates
 * directory is legitimately "no templates" to the loader, so the Forge shows an
 * empty gallery and nothing raises. Each layout is pinned by building it on
 * disk rather than by asserting a string.
 */

let root: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-templates-"));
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

describe("where the bundled template gallery is", () => {
  it("prefers the repo's plugin/templates in a source checkout", () => {
    const packageRoot = make("repo", "easyclaw");
    make("repo", "easyclaw", ".git");
    make("repo", "easyclaw", "src");
    const repoTemplates = make("repo", "plugin", "templates");
    // An installed copy exists too, and must NOT win: a developer running from
    // source means the repo's templates.
    make("repo", "easyclaw", "team-orchestration", "templates");

    expect(easyBundledTemplatesDirCandidates(packageRoot)[0]).toBe(
      path.resolve(repoTemplates),
    );
  });

  it("uses the plugin copied beside the gateway in the image", () => {
    // No `.git`: an installed package, not a checkout.
    const packageRoot = make("app");
    const imageTemplates = make("app", "team-orchestration", "templates");

    const candidates = easyBundledTemplatesDirCandidates(packageRoot);

    expect(candidates[0]).toBe(path.resolve(imageTemplates));
    // The repo layout is not even a candidate outside a checkout, so a stray
    // sibling directory cannot be picked up.
    expect(candidates.some((c) => c.endsWith(path.join("plugin", "templates")))).toBe(false);
  });

  it("falls back to the config home on a bare-metal install", () => {
    const home = make("home");
    process.env.EASY_HOME = home;
    process.env.OPENCLAW_HOME = home;
    // WHICH dotdir the config home is (`.easy` or `.openclaw`) is paths.ts's
    // own fact and is pinned there; this asserts the gallery hangs off it.
    const bareMetal = easyConfigHomePath("extensions", "team-orchestration", "templates");
    fs.mkdirSync(bareMetal, { recursive: true });

    // No package root at all: nothing to resolve beside, so the config home is
    // the only candidate and the only answer.
    expect(easyBundledTemplatesDirCandidates(null)).toEqual([path.resolve(bareMetal)]);
    expect(resolveEasyBundledTemplatesDir()).toBe(path.resolve(bareMetal));
  });

  it("names the config-home path when nothing exists, rather than throwing", () => {
    const home = make("home-empty");
    process.env.EASY_HOME = home;
    process.env.OPENCLAW_HOME = home;

    const resolved = resolveEasyBundledTemplatesDir();

    // "No such directory" is the caller's existing shape for "no templates";
    // this layer must not turn it into an exception.
    expect(resolved).toContain(path.join("extensions", "team-orchestration", "templates"));
    expect(fs.existsSync(resolved)).toBe(false);
  });

  it("never returns a relative path, whatever the candidates were built from", () => {
    const packageRoot = make("app");
    for (const candidate of easyBundledTemplatesDirCandidates(packageRoot)) {
      expect(path.isAbsolute(candidate), candidate).toBe(true);
    }
  });
});
