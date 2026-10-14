import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeLegacyConfigCopySync as writeConfigAtomicSync } from "./legacy-config-copy.js";

// The live config is named through the environment, the way the canon
// resolves it, so the liveness refusal below is exercised on the real
// resolver rather than a double.
const paths = { configPath: "" };
let savedConfigPath: string | undefined;

let root: string;

function expectLiveTargetRefused(targetPath: string): void {
  const before = fs.readFileSync(paths.configPath, "utf8");

  expect(() => writeConfigAtomicSync(targetPath, { winner: "candidate" })).toThrow(
    /refused the canonical live config target/iu,
  );
  expect(fs.readFileSync(paths.configPath, "utf8")).toBe(before);
  expect(fs.readdirSync(root).some((name) => name.includes(".tmp"))).toBe(false);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-config-writer-"));
  paths.configPath = path.join(root, "1p.json");
  savedConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_CONFIG_PATH = paths.configPath;
  fs.writeFileSync(paths.configPath, '{"winner":"live"}\n', "utf8");
});

afterEach(() => {
  if (savedConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = savedConfigPath;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("legacy config atomic writer", () => {
  it("refuses the canonical live config path", () => {
    expectLiveTargetRefused(paths.configPath);
  });

  it.skipIf(process.platform === "win32")("refuses a symlink to the live config", () => {
    const aliasPath = path.join(root, "legacy-symlink.json");
    fs.symlinkSync(paths.configPath, aliasPath);

    expectLiveTargetRefused(aliasPath);
  });

  it("refuses a hard link to the live config", () => {
    const aliasPath = path.join(root, "legacy-hardlink.json");
    fs.linkSync(paths.configPath, aliasPath);

    expectLiveTargetRefused(aliasPath);
  });

  it("writes an unrelated legacy config copy atomically", () => {
    const legacyPath = path.join(root, "clawdbot.json");

    writeConfigAtomicSync(legacyPath, { legacy: true });

    expect(JSON.parse(fs.readFileSync(legacyPath, "utf8"))).toEqual({ legacy: true });
    expect(fs.readFileSync(paths.configPath, "utf8")).toBe('{"winner":"live"}\n');
    expect(fs.readdirSync(root).some((name) => name.includes(".tmp"))).toBe(false);
  });
});
