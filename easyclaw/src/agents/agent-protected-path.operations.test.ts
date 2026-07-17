import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentProtectedPathError,
  createAgentProtectedPathPolicy,
} from "../infra/agent-protected-path.js";

describe("agent protected path operations", () => {
  let rootDir = "";
  let homeDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-protected-operations-"));
    homeDir = path.join(rootDir, "home");
    stateDir = path.join(rootDir, "state");
    workspaceDir = path.join(stateDir, "workspace");
    await Promise.all([
      fs.mkdir(homeDir, { recursive: true }),
      fs.mkdir(workspaceDir, { recursive: true }),
    ]);
    env = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_TEST_FAST: "1",
    };
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  function createPolicy() {
    return createAgentProtectedPathPolicy({
      capabilityRoots: [workspaceDir],
      env,
      homedir: () => homeDir,
    });
  }

  it("protects the broker control and data runtime directory", async () => {
    const policy = createPolicy();

    await expect(
      policy.assertPath({ path: "/run/easy-vault/control.sock", operation: "read" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(
      policy.assertPath({ path: "/run/easy-vault/data.sock", operation: "serve" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
  });

  it("validates both copy endpoints", async () => {
    const policy = createPolicy();
    const sourcePath = path.join(workspaceDir, "source.txt");
    const destinationPath = path.join(workspaceDir, "destination.txt");
    const vaultPath = path.join(stateDir, "vault.db");
    await fs.writeFile(sourcePath, "allowed");
    await fs.writeFile(vaultPath, "protected");

    await policy.copyFile({ sourcePath, destinationPath, mkdir: true });
    await expect(fs.readFile(destinationPath, "utf8")).resolves.toBe("allowed");
    await expect(
      policy.copyFile({ sourcePath, destinationPath: vaultPath }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(
      policy.copyFile({ sourcePath: vaultPath, destinationPath }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("protected");
  });
});
