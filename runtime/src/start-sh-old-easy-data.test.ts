import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLAYER_ONE_CONFIG_FILENAME } from "./canon/config-path.js";
import { LEGACY_CONFIG_FILENAMES } from "./canon/legacy-names.js";
import { LEGACY_DB_FILENAME, PLAYER_ONE_DB_FILENAME } from "./player-one-db/database.js";

/**
 * The container start refuses data of an old Easy install before it writes
 * anything, and starts every other install.
 *
 * What runs here is start.sh itself, from its first line through its first
 * write to the data (the vault installation marker), with the container's fixed
 * paths moved into a temporary folder. A write added above the refusal
 * therefore shows up as a changed tree.
 */

const startShPath = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "deploy", "start.sh");
const AFTER_FIRST_WRITE = "# Keep the vault KEK outside PLAYER_ONE_STATE_DIR";
const FIRST_WRITE = "vault-installation.json";
const CONVERSION_MARKER = ".converted-from-easy.json";
const MESSAGE =
  "This data comes from an old Easy install, and this version of Arc can't open it. This start changed nothing. " +
  "It has to be started once with Arc 4.0.81, which converts it, and then updated to this version. " +
  "If you can't choose the version yourself, ask whoever runs your Arc to do this.";

let root: string;
let configHome: string;
let stateDir: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "start-sh-old-easy-"));
  configHome = path.join(root, "node", ".1p");
  stateDir = path.join(root, "state");
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeState(name: string, content = "x"): void {
  fs.writeFileSync(path.join(stateDir, name), content);
}

/** Every path under the two volumes, with its content or link target. */
function snapshot(): string[] {
  return [configHome, stateDir].flatMap((base) =>
    fs
      .readdirSync(base, { recursive: true, encoding: "utf8" })
      .map((name) => path.join(base, name))
      .toSorted()
      .map((file) => {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) {
          return `${file} -> ${fs.readlinkSync(file)}`;
        }
        return stat.isFile() ? `${file} = ${fs.readFileSync(file, "utf8")}` : `${file}/`;
      }),
  );
}

function start() {
  const source = fs.readFileSync(startShPath, "utf8");
  const end = source.indexOf(AFTER_FIRST_WRITE);
  if (end === -1) {
    throw new Error("start.sh no longer has the comment that follows its first write");
  }
  // One pass: the temporary folder is itself under /tmp on Linux, so a second
  // replacement would rewrite the paths the first one put in.
  const script = source
    .slice(0, end)
    .replace(/\/home\/node|\/tmp\//g, (found) => (found === "/tmp/" ? `${root}/` : path.join(root, "node")));
  // There is no `node` account to give the marker to outside the image.
  return spawnSync("/bin/sh", ["-c", `chown() { :; }\n${script}`], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PLAYER_ONE_STATE_DIR: stateDir },
    encoding: "utf8",
  });
}

function expectRefused(): void {
  const before = snapshot();
  const result = start();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain(MESSAGE);
  expect(snapshot()).toEqual(before);
}

function expectStarted(): void {
  const result = start();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stderr).not.toContain("Easy");
  expect(fs.existsSync(path.join(stateDir, FIRST_WRITE))).toBe(true);
}

describe("deploy/start.sh on data of an old Easy install", () => {
  it.each([
    ["with .setup-done", true],
    ["without .setup-done", false],
  ])("refuses a whole export %s and changes nothing", (_label, setupDone) => {
    writeState("openclaw.json", '{"gateway":{"mode":"local"}}');
    writeState(LEGACY_DB_FILENAME);
    fs.mkdirSync(path.join(configHome, "workspaces", "main", ".openclaw"), { recursive: true });
    if (setupDone) {
      writeState(".setup-done");
    }
    expectRefused();
  });

  it.each(LEGACY_CONFIG_FILENAMES)("refuses on %s alone", (name) => {
    writeState(name, "{}");
    expectRefused();
  });

  it("refuses on the old database alone, also beside an empty new one", () => {
    writeState(LEGACY_DB_FILENAME);
    expectRefused();
    writeState(PLAYER_ONE_DB_FILENAME, "");
    expectRefused();
  });

  it.each(["home", "state"])("refuses on an old workspace folder alone, in %s", (where) => {
    const workspace =
      where === "home" ? path.join(configHome, "workspaces", "my notes") : path.join(stateDir, "workspace-a");
    fs.mkdirSync(path.join(workspace, ".openclaw"), { recursive: true });
    expectRefused();
  });

  it("refuses a conversion that stopped part way", () => {
    writeState(CONVERSION_MARKER, '{\n  "conversion": "easy-instance",\n  "status": "in-progress"\n}\n');
    writeState(PLAYER_ONE_DB_FILENAME);
    expectRefused();
  });
});

describe("deploy/start.sh on every other install", () => {
  it("starts a fresh install", () => {
    expectStarted();
    expect(fs.readFileSync(path.join(stateDir, FIRST_WRITE), "utf8")).toContain("vault-native");
  });

  it("starts an install of its own", () => {
    writeState(PLAYER_ONE_CONFIG_FILENAME, "{}");
    writeState(PLAYER_ONE_DB_FILENAME);
    writeState(".setup-done");
    expectStarted();
  });

  it.each([
    ["a complete marker", '{\n  "status": "complete"\n}\n'],
    ["a marker that cannot be read as JSON", "{"],
  ])("starts a converted install with %s, whatever old names are left", (_label, marker) => {
    writeState(CONVERSION_MARKER, marker);
    writeState(PLAYER_ONE_CONFIG_FILENAME, "{}");
    writeState(PLAYER_ONE_DB_FILENAME);
    writeState(LEGACY_DB_FILENAME);
    const workspace = path.join(configHome, "workspaces", "main");
    fs.mkdirSync(path.join(workspace, ".1p"), { recursive: true });
    fs.symlinkSync(".1p", path.join(workspace, ".openclaw"));
    expectStarted();
  });

  it("does not take links under old names, or an old folder beside a current config, for old data", () => {
    writeState(PLAYER_ONE_CONFIG_FILENAME, "{}");
    writeState(PLAYER_ONE_DB_FILENAME);
    fs.symlinkSync(PLAYER_ONE_CONFIG_FILENAME, path.join(stateDir, "openclaw.json"));
    fs.symlinkSync(PLAYER_ONE_DB_FILENAME, path.join(stateDir, LEGACY_DB_FILENAME));
    fs.mkdirSync(path.join(configHome, "workspaces", "main", ".openclaw"), { recursive: true });
    expectStarted();
  });
});
