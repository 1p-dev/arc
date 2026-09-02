import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKSPACE_TEMPLATE_ASSET_DIR,
  WORKSPACE_TEMPLATE_ROLE_DIRS,
  readWorkspaceTemplateAsset,
  resolveWorkspaceTemplatesDir,
  workspaceTemplateAssetRelativePaths,
} from "./workspace-template-assets.js";
import {
  copyWorkspaceTemplateAssets,
  getWorkspaceTemplateAssetRoots,
} from "../../scripts/copy-workspace-template-assets.js";

/**
 * The canon fact for WHERE the agent workspace templates are, and the packaging
 * that makes the answer true inside the image.
 *
 * Packaging is the half that bites: the image ships `dist/` and nothing else,
 * so an asset that is not copied there resolves in every local run and fails on
 * the first provisioned agent in production. Chunk 15 learned that with the job
 * prompts; these cases are the same shape.
 */

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-template-assets-"));
  tempRoots.push(root);
  return root;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function seed(root: string, relativeDir: string, body = "# seeded\n"): void {
  const dir = path.join(root, relativeDir);
  for (const role of WORKSPACE_TEMPLATE_ROLE_DIRS) {
    fs.mkdirSync(path.join(dir, role), { recursive: true });
    fs.writeFileSync(path.join(dir, role, "AGENTS.md"), `${body}${role}\n`, "utf8");
  }
}

describe("the workspace template asset fact", () => {
  it("names the asset directory and its four role directories", () => {
    expect(WORKSPACE_TEMPLATE_ASSET_DIR).toBe(path.join("assets", "workspace-templates"));
    expect([...WORKSPACE_TEMPLATE_ROLE_DIRS]).toEqual([
      "main",
      "worker",
      "coordinator",
      "roles",
    ]);
    expect(workspaceTemplateAssetRelativePaths()).toEqual({
      source: path.join("assets", "workspace-templates"),
      dist: path.join("dist", "assets", "workspace-templates"),
    });
  });

  it("answers the SOURCE tree when that is what exists", () => {
    const root = tempRoot();
    seed(root, WORKSPACE_TEMPLATE_ASSET_DIR);
    expect(resolveWorkspaceTemplatesDir({ packageRoot: root, preferDist: false })).toBe(
      path.join(root, WORKSPACE_TEMPLATE_ASSET_DIR),
    );
  });

  it("answers the DIST tree when that is what exists -- the packaged install", () => {
    const root = tempRoot();
    seed(root, path.join("dist", WORKSPACE_TEMPLATE_ASSET_DIR));
    expect(resolveWorkspaceTemplatesDir({ packageRoot: root, preferDist: true })).toBe(
      path.join(root, "dist", WORKSPACE_TEMPLATE_ASSET_DIR),
    );
  });

  it("falls back across both roots rather than trusting its preference", () => {
    // A source checkout that has been built carries both; a packaged install
    // carries only one. Preferring is not the same as requiring, and a resolver
    // that required its preference would fail in exactly one of those worlds.
    const distOnly = tempRoot();
    seed(distOnly, path.join("dist", WORKSPACE_TEMPLATE_ASSET_DIR));
    expect(resolveWorkspaceTemplatesDir({ packageRoot: distOnly, preferDist: false })).toBe(
      path.join(distOnly, "dist", WORKSPACE_TEMPLATE_ASSET_DIR),
    );

    const sourceOnly = tempRoot();
    seed(sourceOnly, WORKSPACE_TEMPLATE_ASSET_DIR);
    expect(resolveWorkspaceTemplatesDir({ packageRoot: sourceOnly, preferDist: true })).toBe(
      path.join(sourceOnly, WORKSPACE_TEMPLATE_ASSET_DIR),
    );
  });

  it("prefers dist when BOTH exist and it is asked to", () => {
    const root = tempRoot();
    seed(root, WORKSPACE_TEMPLATE_ASSET_DIR, "# source\n");
    seed(root, path.join("dist", WORKSPACE_TEMPLATE_ASSET_DIR), "# dist\n");
    expect(resolveWorkspaceTemplatesDir({ packageRoot: root, preferDist: true })).toBe(
      path.join(root, "dist", WORKSPACE_TEMPLATE_ASSET_DIR),
    );
    expect(resolveWorkspaceTemplatesDir({ packageRoot: root, preferDist: false })).toBe(
      path.join(root, WORKSPACE_TEMPLATE_ASSET_DIR),
    );
  });

  it("THROWS, naming both places it looked, rather than answering a directory that is not there", () => {
    // The failure this whole fact exists to prevent is a resolver that returns
    // a plausible path nothing has ever written to: the caller then fails later,
    // somewhere else, with ENOENT on a file rather than on the directory.
    const root = tempRoot();
    let error: unknown;
    try {
      resolveWorkspaceTemplatesDir({ packageRoot: root });
    } catch (err) {
      error = err;
    }
    expect(String(error)).toContain("workspace_template_assets_missing");
    expect(String(error)).toContain(path.join(root, "dist", WORKSPACE_TEMPLATE_ASSET_DIR));
    expect(String(error)).toContain(path.join(root, WORKSPACE_TEMPLATE_ASSET_DIR));
  });
});

describe("the real repository tree", () => {
  it("resolves to a directory that exists and holds all four role sets", () => {
    const dir = resolveWorkspaceTemplatesDir();
    expect(fs.existsSync(dir), dir).toBe(true);
    for (const role of WORKSPACE_TEMPLATE_ROLE_DIRS) {
      const roleDir = path.join(dir, role);
      expect(fs.existsSync(roleDir), roleDir).toBe(true);
      expect(fs.readdirSync(roleDir).length, role).toBeGreaterThan(0);
    }
  });

  it("reads a named template through the fact", () => {
    const agents = readWorkspaceTemplateAsset("worker", "AGENTS.md");
    expect(agents.length).toBeGreaterThan(200);
  });
});

describe("packaging: the image ships dist/ and nothing else", () => {
  it("is wired into BOTH build lines", () => {
    // The half that cannot be caught by any runtime test in this repository:
    // drop the script from `build:docker` and every local run still passes
    // while the image ships no templates at all.
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toContain("scripts/copy-workspace-template-assets.ts");
    expect(pkg.scripts["build:docker"]).toContain("scripts/copy-workspace-template-assets.ts");
  });

  it("copies the whole tree, and replaces a stale destination rather than merging into it", async () => {
    const root = tempRoot();
    seed(root, WORKSPACE_TEMPLATE_ASSET_DIR);
    const roots = getWorkspaceTemplateAssetRoots(root);

    // A file left by an earlier build whose source has since been deleted must
    // not survive into the new dist: a stale ROLE.md would be silently shipped.
    fs.mkdirSync(path.join(roots.destination, "roles"), { recursive: true });
    fs.writeFileSync(path.join(roots.destination, "roles", "retired.md"), "stale\n", "utf8");

    const copied = await copyWorkspaceTemplateAssets(roots);
    expect(copied).toBe(WORKSPACE_TEMPLATE_ROLE_DIRS.length);
    expect(fs.existsSync(path.join(roots.destination, "roles", "retired.md"))).toBe(false);
    for (const role of WORKSPACE_TEMPLATE_ROLE_DIRS) {
      expect(
        fs.readFileSync(path.join(roots.destination, role, "AGENTS.md"), "utf8"),
      ).toBe(fs.readFileSync(path.join(roots.source, role, "AGENTS.md"), "utf8"));
    }
  });

  it("refuses an empty source tree instead of shipping nothing", async () => {
    const root = tempRoot();
    const source = path.join(root, WORKSPACE_TEMPLATE_ASSET_DIR);
    fs.mkdirSync(source, { recursive: true });
    // The message names the DIRECTORY rather than the kind of asset: chunk 13
    // extended this step to stage the avatar tree as well, so "no workspace
    // template assets" would be the wrong noun half the time. Which tree is
    // empty is the useful half, and it is still asserted.
    await expect(copyWorkspaceTemplateAssets(getWorkspaceTemplateAssetRoots(root))).rejects.toThrow(
      new RegExp(`No assets found in ${source.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&")}`),
    );
  });
});
