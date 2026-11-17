import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseVaultMaterialDirName,
  VAULT_MATERIALS_DIRECTORY_PREFIX,
  vaultMaterialSweepRoots,
} from "./material-dirs.js";

const HELPER_SOURCE = fileURLToPath(new URL("../../../services/vault/internal/app/helper_data.go", import.meta.url));
// Where the helper makes the directory, and takes its lock.
const HELPER_DIRECTORY_SOURCE = fileURLToPath(
  new URL("../../../services/vault/internal/app/material_lock.go", import.meta.url),
);

describe("the key-file directory name", () => {
  it("is the one the Go helper makes", () => {
    // The helper cannot import this, so the two are pinned to each other: a rename on either side fails here.
    expect(fs.readFileSync(HELPER_SOURCE, "utf8")).toContain(
      `vaultMaterialsDirectoryPrefix = "${VAULT_MATERIALS_DIRECTORY_PREFIX}"`,
    );
    expect(fs.readFileSync(HELPER_DIRECTORY_SOURCE, "utf8")).toContain(
      'vaultMaterialsDirectoryPrefix+strconv.Itoa(os.Getpid())+"-"',
    );
  });

  it("carries the launcher's pid, or nothing for a helper from before it did", () => {
    expect(parseVaultMaterialDirName(".player-one-vault-materials-4242-381274619")).toEqual({
      kind: "launcher-pid",
      pid: 4242,
    });
    expect(parseVaultMaterialDirName(".player-one-vault-materials-381274619")).toEqual({ kind: "pre-pid" });
  });

  it.each([
    "player-one-vault-materials-4242-1",
    ".player-one-vault-materials-",
    ".player-one-vault-materials-x",
    ".player-one-vault-materials-4242-",
    ".player-one-vault-materials-4242-1-2",
    ".player-one-vault-materials-4242-1.bak",
    "x.player-one-vault-materials-4242-1",
    ".player-one-vault-materials-4242-1\n",
    ".player-one-vault-materials-../4242-1",
    // Not a pid: 0 and 1 are never a launcher, and kill(0, 0) would address a process group.
    ".player-one-vault-materials-0-1",
    ".player-one-vault-materials-1-1",
    ".player-one-vault-materials-4194305-1",
    ".player-one-vault-materials-99999999-1",
  ])("is not read as a helper's directory: %j", (name) => {
    expect(parseVaultMaterialDirName(name)).toBeUndefined();
  });

  it("is looked for in the gateway's TMPDIR and in /tmp, once each", () => {
    expect(vaultMaterialSweepRoots({ TMPDIR: "/var/scratch" })).toEqual(["/var/scratch", "/tmp"]);
    expect(vaultMaterialSweepRoots({ TMPDIR: "/tmp" })).toEqual(["/tmp"]);
    expect(vaultMaterialSweepRoots({})).toEqual(["/tmp"]);
    expect(vaultMaterialSweepRoots({ TMPDIR: "  " })).toEqual(["/tmp"]);
    // A relative TMPDIR would mean something different from the helper's working directory.
    expect(vaultMaterialSweepRoots({ TMPDIR: "scratch" })).toEqual(["/tmp"]);
  });
});
