import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runtimeDirChanges, snapshotRuntimeDir } from "./runtime-dir-guard.js";

let dir: string;

describe.skipIf(process.platform === "win32")("the guard around suites that run commands", () => {
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-runtime-dir-guard-"));
    await fs.mkdir(path.join(dir, "target"));
    await fs.symlink(path.join(dir, "target"), path.join(dir, "node_modules"));
    await fs.writeFile(path.join(dir, "package.json"), "{}");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("reports a link replaced by a folder, and an entry removed", async () => {
    const before = await snapshotRuntimeDir(dir);
    await fs.unlink(path.join(dir, "node_modules"));
    await fs.mkdir(path.join(dir, "node_modules"));
    await fs.rm(path.join(dir, "package.json"));

    expect((await runtimeDirChanges(before, dir)).toSorted()).toEqual([
      "node_modules: link -> dir",
      "package.json: file -> missing",
    ]);
  });

  it("does not judge entries added since", async () => {
    const before = await snapshotRuntimeDir(dir);
    await fs.writeFile(path.join(dir, "added.txt"), "x");

    expect(await runtimeDirChanges(before, dir)).toEqual([]);
  });
});
