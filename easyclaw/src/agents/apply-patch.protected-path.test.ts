import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyPatch } from "./apply-patch.js";

describe("applyPatch protected paths", () => {
  let root = "";
  let stateDir = "";
  let workspaceDir = "";
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-protected-patch-"));
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    process.env.OPENCLAW_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("blocks add, update and delete operations against protected state", async () => {
    const vaultPath = path.join(stateDir, "vault.db");
    const configPath = path.join(stateDir, "openclaw.json");
    await fs.writeFile(vaultPath, "before\n");

    const addPatch = `*** Begin Patch
*** Add File: ${configPath}
+blocked
*** End Patch`;
    const updatePatch = `*** Begin Patch
*** Update File: ${vaultPath}
@@
-before
+after
*** End Patch`;
    const deletePatch = `*** Begin Patch
*** Delete File: ${vaultPath}
*** End Patch`;

    for (const patchText of [addPatch, updatePatch, deletePatch]) {
      await expect(
        applyPatch(patchText, { cwd: workspaceDir, workspaceOnly: false }),
      ).rejects.toThrow(/protected/i);
    }

    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("before\n");
    await expect(fs.stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks both protected move sources and protected move destinations", async () => {
    const vaultPath = path.join(stateDir, "vault.db");
    const sourcePath = path.join(workspaceDir, "source.txt");
    const destinationPath = path.join(workspaceDir, "destination.txt");
    await fs.writeFile(vaultPath, "vault\n");
    await fs.writeFile(sourcePath, "before\n");

    const protectedDestination = `*** Begin Patch
*** Update File: ${sourcePath}
*** Move to: ${vaultPath}
@@
-before
+after
*** End Patch`;
    const protectedSource = `*** Begin Patch
*** Update File: ${vaultPath}
*** Move to: ${destinationPath}
@@
-vault
+stolen
*** End Patch`;

    await expect(
      applyPatch(protectedDestination, { cwd: workspaceDir, workspaceOnly: false }),
    ).rejects.toThrow(/protected/i);
    await expect(
      applyPatch(protectedSource, { cwd: workspaceDir, workspaceOnly: false }),
    ).rejects.toThrow(/protected/i);

    await expect(fs.readFile(sourcePath, "utf8")).resolves.toBe("before\n");
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("vault\n");
    await expect(fs.stat(destinationPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
