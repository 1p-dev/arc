import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createSandbox,
  createSandboxFsBridge,
  installFsBridgeTestHarness,
  withTempDir,
} from "./fs-bridge.test-helpers.js";

/**
 * The local (Docker) bridge names where a path really leads, so a guard that
 * hides paths (`hidden-paths-bridge.ts`) can judge a symlink's target and not
 * only its name. Host paths only: no container is involved.
 */
describe("the local sandbox bridge's canonical path", () => {
  installFsBridgeTestHarness();

  async function workspaceWithLinks(stateDir: string) {
    const workspaceDir = path.join(stateDir, "workspace");
    await fs.mkdir(path.join(workspaceDir, "media", "inbound", "other"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, "KNOWLEDGE"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "media", "inbound", "other", "secret.txt"), "secret");
    await fs.symlink("../media/inbound/other/secret.txt", path.join(workspaceDir, "KNOWLEDGE", "notes.txt"));
    await fs.symlink("../media/inbound/other", path.join(workspaceDir, "KNOWLEDGE", "peek"));
    await fs.writeFile(path.join(stateDir, "outside.txt"), "outside");
    await fs.symlink(path.join(stateDir, "outside.txt"), path.join(workspaceDir, "escape.txt"));
    const sandbox = createSandbox({ workspaceDir, agentWorkspaceDir: workspaceDir });
    return { bridge: createSandboxFsBridge({ sandbox }), root: sandbox.containerWorkdir };
  }

  it("follows a file link, a linked directory and a missing tail to the container path they name", async () => {
    await withTempDir("player-one-fs-bridge-canonical-", async (stateDir) => {
      const { bridge, root } = await workspaceWithLinks(stateDir);

      await expect(bridge.canonicalPath!({ filePath: "KNOWLEDGE/notes.txt" })).resolves.toBe(
        `${root}/media/inbound/other/secret.txt`,
      );
      await expect(bridge.canonicalPath!({ filePath: "KNOWLEDGE/peek/not-yet.txt" })).resolves.toBe(
        `${root}/media/inbound/other/not-yet.txt`,
      );
      await expect(bridge.canonicalPath!({ filePath: "KNOWLEDGE" })).resolves.toBe(`${root}/KNOWLEDGE`);
    });
  });

  it("refuses a link out of the mounts, as the operations do", async () => {
    await withTempDir("player-one-fs-bridge-canonical-", async (stateDir) => {
      const { bridge } = await workspaceWithLinks(stateDir);

      await expect(bridge.canonicalPath!({ filePath: "escape.txt" })).rejects.toThrow(/escapes allowed mounts/);
    });
  });
});
