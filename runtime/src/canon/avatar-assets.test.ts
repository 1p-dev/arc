import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  AVATAR_ASSET_DIR,
  AVATAR_POOL_DIRNAME,
  avatarAssetRelativePaths,
  resolveAvatarAssetsDir,
  resolveAvatarPoolDir,
} from "./avatar-assets.js";
import {
  copyWorkspaceTemplateAssets,
  getAvatarAssetRoots,
} from "../../scripts/copy-workspace-template-assets.js";

/**
 * The avatar assets are located by ONE fact, and shipped by the build.
 *
 * Both halves matter and neither implies the other: a resolver that finds a
 * source tree proves nothing about the image, which ships `dist/` and nothing
 * else, and a copy step proves nothing about a runtime that looks in the wrong
 * place. The third case ties them together by asking the resolver to find what
 * the copy step just staged.
 */

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "avatar-assets-"));
  created.push(root);
  return root;
}

describe("the avatar asset fact", () => {
  it("finds the real assets in this checkout, pool included", () => {
    const dir = resolveAvatarAssetsDir();
    expect(fs.existsSync(path.join(dir, "engram.png"))).toBe(true);
    const pool = resolveAvatarPoolDir();
    expect(path.basename(pool)).toBe(AVATAR_POOL_DIRNAME);
    expect(fs.existsSync(path.join(pool, "index.json"))).toBe(true);
  });

  it("THROWS naming both places it looked, rather than answering a missing directory", () => {
    // The whole point of the fact. A resolver that returned a plausible path
    // would turn a packaging mistake into an ENOENT on some file, later,
    // somewhere else -- which is how the old plugin-relative resolver failed.
    const root = fixture();
    expect(() => resolveAvatarAssetsDir({ packageRoot: root })).toThrow(/avatar_assets_missing/);
    try {
      resolveAvatarAssetsDir({ packageRoot: root });
    } catch (error) {
      const message = String(error);
      expect(message).toContain(path.join(root, AVATAR_ASSET_DIR));
      expect(message).toContain(path.join(root, "dist", AVATAR_ASSET_DIR));
    }
  });

  it("tries both orders, because a built source checkout carries both", () => {
    const root = fixture();
    const paths = avatarAssetRelativePaths();
    fs.mkdirSync(path.join(root, paths.dist), { recursive: true });
    // Only dist exists: a source-preferring caller must still find it.
    expect(resolveAvatarAssetsDir({ packageRoot: root, preferDist: false })).toBe(
      path.join(root, paths.dist),
    );
    fs.mkdirSync(path.join(root, paths.source), { recursive: true });
    // Now both exist and each preference gets its own.
    expect(resolveAvatarAssetsDir({ packageRoot: root, preferDist: true })).toBe(
      path.join(root, paths.dist),
    );
    expect(resolveAvatarAssetsDir({ packageRoot: root, preferDist: false })).toBe(
      path.join(root, paths.source),
    );
  });

  it("the build step stages what the resolver then finds", () => {
    // The two halves joined: copy into a fixture root, then resolve from it.
    const root = fixture();
    const real = getAvatarAssetRoots();
    fs.mkdirSync(path.dirname(path.join(root, AVATAR_ASSET_DIR)), { recursive: true });
    fs.cpSync(real.source, path.join(root, AVATAR_ASSET_DIR), { recursive: true });

    return copyWorkspaceTemplateAssets(getAvatarAssetRoots(root)).then((copied) => {
      expect(copied).toBeGreaterThan(100);
      expect(resolveAvatarAssetsDir({ packageRoot: root, preferDist: true })).toBe(
        path.join(root, "dist", AVATAR_ASSET_DIR),
      );
      expect(
        fs.existsSync(path.join(root, "dist", AVATAR_ASSET_DIR, AVATAR_POOL_DIRNAME, "index.json")),
      ).toBe(true);
    });
  });

  it("both build lines run the step that stages it", () => {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    for (const line of ["build", "build:docker"]) {
      expect(pkg.scripts[line], line).toContain("scripts/copy-workspace-template-assets.ts");
    }
  });
});
