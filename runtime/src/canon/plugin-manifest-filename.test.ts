import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLAYER_ONE_PLUGIN_MANIFEST_FILENAME,
  hasPluginManifestIn,
  INHERITED_PLUGIN_MANIFEST_FILENAME,
  isPluginManifestFilename,
  PLUGIN_MANIFEST_FILENAMES,
  resolvePluginManifestFilenameIn,
  resolvePluginManifestPathIn,
} from "./plugin-manifest-filename.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canon-plugin-manifest-"));
  tempDirs.push(dir);
  return dir;
}

function writeManifest(dir: string, filename: string): string {
  const target = path.join(dir, filename);
  fs.writeFileSync(target, JSON.stringify({ id: "sample", configSchema: {} }), "utf8");
  return target;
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

describe("canon plugin-manifest-filename: the pair", () => {
  it("is exactly two names, Player One first", () => {
    expect(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME).toBe("1p.plugin.json");
    expect(INHERITED_PLUGIN_MANIFEST_FILENAME).toBe("1p.plugin.json");
    expect(PLUGIN_MANIFEST_FILENAMES).toEqual([PLAYER_ONE_PLUGIN_MANIFEST_FILENAME, INHERITED_PLUGIN_MANIFEST_FILENAME]);
  });

  it("recognises both spellings and nothing else", () => {
    expect(isPluginManifestFilename(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME)).toBe(true);
    expect(isPluginManifestFilename(INHERITED_PLUGIN_MANIFEST_FILENAME)).toBe(true);
    expect(isPluginManifestFilename("plugin.json")).toBe(false);
    expect(isPluginManifestFilename("package.json")).toBe(false);
  });
});

describe("canon plugin-manifest-filename: resolution", () => {
  it("answers the Player One name when only the Player One name is present", () => {
    const dir = makeTempDir();
    const written = writeManifest(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestFilenameIn(dir)).toBe(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestPathIn(dir)).toBe(written);
    expect(hasPluginManifestIn(dir)).toBe(true);
  });

  it("answers the inherited name when only the inherited name is present", () => {
    const dir = makeTempDir();
    const written = writeManifest(dir, INHERITED_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestFilenameIn(dir)).toBe(INHERITED_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestPathIn(dir)).toBe(written);
    expect(hasPluginManifestIn(dir)).toBe(true);
  });

  it("prefers the Player One name when both are present", () => {
    const dir = makeTempDir();
    const easy = writeManifest(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    writeManifest(dir, INHERITED_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestPathIn(dir)).toBe(easy);
  });

  it("falls back to the Player One name when the directory carries neither", () => {
    const dir = makeTempDir();
    expect(resolvePluginManifestFilenameIn(dir)).toBe(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    expect(resolvePluginManifestPathIn(dir)).toBe(path.join(dir, PLAYER_ONE_PLUGIN_MANIFEST_FILENAME));
    expect(hasPluginManifestIn(dir)).toBe(false);
  });

  it("creates nothing and answers quietly for a directory that does not exist", () => {
    const dir = path.join(makeTempDir(), "absent");
    expect(resolvePluginManifestFilenameIn(dir)).toBe(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    expect(hasPluginManifestIn(dir)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

// The build scripts and the container preflight run before any TypeScript
// exists, so they cannot import this module. Pin their copies of the pair by
// source, patch-pin style, the way `config-path.test.ts` pins docker-setup.mjs:
// a change to the pair on either side fails here rather than shipping a build
// that stages the wrong file or a boot that cannot read a bundled manifest.
describe("canon plugin-manifest-filename: source pins on the copies", () => {
  it("the build-script copy carries both spellings, Player One first", () => {
    const source = readRepoFile("runtime/scripts/lib/plugin-manifest-filenames.mjs");
    expect(source).toContain(`export const PLAYER_ONE_PLUGIN_MANIFEST_FILENAME = "${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME}";`);
    expect(source).toContain(
      `export const INHERITED_PLUGIN_MANIFEST_FILENAME = "${INHERITED_PLUGIN_MANIFEST_FILENAME}";`,
    );
    expect(source.indexOf(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME)).toBeLessThan(
      source.indexOf(INHERITED_PLUGIN_MANIFEST_FILENAME),
    );
  });

  it("the container preflight reads both spellings", () => {
    // pin-bundled-plugins.mjs derives the bundled plugin ids from the manifest
    // of each /app/<id> root; the bundled-wins invariant silently stops
    // covering an id whose manifest it cannot read (issue #76's shape).
    const source = readRepoFile("ops/deploy/pin-bundled-plugins.mjs");
    for (const filename of PLUGIN_MANIFEST_FILENAMES) {
      expect(source).toContain(`"${filename}"`);
    }
  });
});
