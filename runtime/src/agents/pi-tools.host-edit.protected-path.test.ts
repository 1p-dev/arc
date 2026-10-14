import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapHostEditToolWithPostWriteRecovery } from "./pi-tools.host-edit.js";

describe("host edit recovery protected paths", () => {
  let root = "";
  let stateDir = "";
  let workspaceDir = "";
  let previousStateDir: string | undefined;

  beforeEach(async () => {
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-edit-protected-"));
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
  });

  afterEach(async () => {
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not turn a protected-path edit failure into a recovered success", async () => {
    const originalError = new Error("original protected edit failure");
    const vaultPath = path.join(stateDir, "vault.db");
    await fs.writeFile(vaultPath, "new value");
    const base = {
      name: "edit",
      description: "test edit",
      parameters: { type: "object", properties: {} },
      execute: vi.fn(async () => {
        throw originalError;
      }),
    } as never;
    const wrapped = wrapHostEditToolWithPostWriteRecovery(base, workspaceDir);

    await expect(
      wrapped.execute("edit-protected", {
        path: vaultPath,
        oldText: "old value",
        newText: "new value",
      }),
    ).rejects.toBe(originalError);
  });
});
