import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLAYER_ONE_PLUGIN_MANIFEST_FILENAME,
  hasPluginManifestIn,
  resolvePluginManifestPathIn,
} from "./plugin-manifest-filename.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canon-plugin-manifest-"));
  tempDirs.push(dir);
  return dir;
}

function readRepoFile(relativeFromRepoRoot: string): string {
  return fs.readFileSync(fileURLToPath(new URL(`../../../${relativeFromRepoRoot}`, import.meta.url)), "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("canon plugin-manifest-filename", () => {
  it("is 1p.plugin.json", () => {
    expect(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME).toBe("1p.plugin.json");
  });

  it("answers the manifest path, and whether it is there", () => {
    const dir = makeTempDir();
    expect(resolvePluginManifestPathIn(dir)).toBe(path.join(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME));
    expect(hasPluginManifestIn(dir)).toBe(false);
    fs.writeFileSync(resolvePluginManifestPathIn(dir), JSON.stringify({ id: "sample", configSchema: {} }), "utf8");
    expect(hasPluginManifestIn(dir)).toBe(true);
  });

  it("reads a plugin installed before the rename under its old manifest name, ours first (ruling 45)", () => {
    const dir = makeTempDir();
    // Literal on purpose: the names an installed plugin's manifest carries.
    fs.writeFileSync(path.join(dir, "openclaw.plugin.json"), "{}", "utf8");
    expect(resolvePluginManifestPathIn(dir)).toBe(path.join(dir, "openclaw.plugin.json"));
    fs.writeFileSync(path.join(dir, "easy.plugin.json"), "{}", "utf8");
    expect(resolvePluginManifestPathIn(dir)).toBe(path.join(dir, "easy.plugin.json"));
    expect(hasPluginManifestIn(dir)).toBe(true);
    fs.writeFileSync(
      resolvePluginManifestPathIn(dir).replace("easy.plugin.json", PLAYER_ONE_PLUGIN_MANIFEST_FILENAME),
      "{}",
    );
    expect(resolvePluginManifestPathIn(dir)).toBe(path.join(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME));
  });

  it("does not create the directory it is asked about", () => {
    const dir = path.join(makeTempDir(), "absent");
    expect(hasPluginManifestIn(dir)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

// The build scripts and the container preflight run before any TypeScript
// exists, so they cannot import this module. Pin their copies by source, the
// way `config-path.test.ts` pins docker-setup.mjs: a change on either side
// fails here rather than shipping a build that stages the wrong file or a boot
// that cannot read a bundled manifest.
describe("canon plugin-manifest-filename: source pins on the copies", () => {
  it("the build-script copy", () => {
    const source = readRepoFile("runtime/scripts/lib/plugin-manifest-filenames.mjs");
    expect(source).toContain(
      `export const PLAYER_ONE_PLUGIN_MANIFEST_FILENAME = "${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME}";`,
    );
  });

  it("the container preflight", () => {
    // pin-bundled-plugins.mjs derives the bundled plugin ids from the manifest
    // of each /app/<id> root; the bundled-wins invariant silently stops
    // covering an id whose manifest it cannot read (issue #76's shape).
    const source = readRepoFile("ops/deploy/pin-bundled-plugins.mjs");
    expect(source).toContain(`const PLUGIN_MANIFEST_FILENAME = "${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME}";`);
  });
});
