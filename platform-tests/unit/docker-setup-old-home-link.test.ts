import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDockerSetupShim, dockerSetupTsxBin } from "../helpers/docker-setup-shim.js";
import { linkOldConfigHome } from "../../deploy/docker-setup.mjs";

/**
 * The container pre-flight re-makes `~/.openclaw -> ~/.1p` on an install an
 * earlier version converted, and touches no other install.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let root: string;
let home: string;
let stateDir: string;
let link: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "old-home-link-"));
  home = path.join(root, "node");
  stateDir = path.join(root, "state");
  link = path.join(home, ".openclaw");
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  fs.writeFileSync(path.join(home, ".1p", "note.txt"), "reached");
  fs.mkdirSync(stateDir, { recursive: true });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function markConverted(text = '{"status":"complete"}\n') {
  fs.writeFileSync(path.join(stateDir, ".converted-from-easy.json"), text);
}

function readThroughLink(): string {
  return fs.readFileSync(path.join(link, "note.txt"), "utf8");
}

describe("the old config home link", () => {
  it("is not made on an install that was never converted", () => {
    expect(linkOldConfigHome({ home, stateDir })).toBe("not-converted");
    expect(fs.existsSync(link)).toBe(false);
  });

  it.each([
    ["a complete marker", '{"status":"complete"}\n'],
    ["a marker that cannot be read as JSON", "{"],
  ])("is made with %s, and kept when it is already right", (_label, marker) => {
    markConverted(marker);
    expect(linkOldConfigHome({ home, stateDir })).toBe("linked");
    expect(readThroughLink()).toBe("reached");
    expect(linkOldConfigHome({ home, stateDir })).toBe("present");
  });

  it("keeps the relative link an earlier version made", () => {
    markConverted();
    fs.symlinkSync(".1p", link);
    expect(linkOldConfigHome({ home, stateDir })).toBe("present");
    expect(fs.readlinkSync(link)).toBe(".1p");
  });

  it("repoints a link that names somewhere else, and leaves that place alone", () => {
    markConverted();
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, "keep.txt"), "kept");
    fs.symlinkSync(elsewhere, link);
    expect(linkOldConfigHome({ home, stateDir })).toBe("linked");
    expect(readThroughLink()).toBe("reached");
    expect(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8")).toBe("kept");
  });

  it("never replaces a real directory", () => {
    markConverted();
    fs.mkdirSync(link);
    fs.writeFileSync(path.join(link, "keep.txt"), "kept");
    expect(linkOldConfigHome({ home, stateDir })).toBe("blocked");
    expect(fs.readFileSync(path.join(link, "keep.txt"), "utf8")).toBe("kept");
  });

  it("does not stop the boot when the link cannot be made", () => {
    markConverted();
    const notADirectory = path.join(root, "file");
    fs.writeFileSync(notADirectory, "x");
    expect(linkOldConfigHome({ home: notADirectory, stateDir })).toBe("failed");
  });

  it("is re-made by the pre-flight itself", () => {
    markConverted();
    // The one-time steps already ran, so the spawn takes the fast path.
    for (const marker of [
      ".setup-done",
      ".state-merge-v2.done",
      ".historical-path-recovery-v2.done",
      ".orchestration-db-migrate-v2.done",
    ]) {
      fs.writeFileSync(path.join(stateDir, marker), "done\n");
    }
    const scriptDir = createDockerSetupShim(root);
    const result = spawnSync(dockerSetupTsxBin(), [path.join(scriptDir, "docker-setup.mjs")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: home,
        PLAYER_ONE_HOME: "",
        PLAYER_ONE_CONFIG_PATH: "",
        PLAYER_ONE_STATE_DIR: stateDir,
        PLAYER_ONE_BUNDLED_PLUGIN_ROOT: path.join(root, "bundled"),
      },
      encoding: "utf8",
    });
    expect(result.status, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
    expect(readThroughLink()).toBe("reached");
  });
});
