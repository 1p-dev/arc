import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentProtectedPathError,
  createAgentProtectedPathPolicy,
  registerAgentProtectedPath,
} from "./agent-protected-path.js";

describe("agent protected path policy", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let externalDir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-protected-path-"));
    homeDir = path.join(root, "home");
    stateDir = path.join(root, "state");
    workspaceDir = path.join(stateDir, "workspace");
    externalDir = path.join(root, "external");
    await Promise.all([
      fs.mkdir(homeDir, { recursive: true }),
      fs.mkdir(workspaceDir, { recursive: true }),
      fs.mkdir(externalDir, { recursive: true }),
    ]);
    env = {
      HOME: homeDir,
      USERPROFILE: homeDir,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(externalDir, "gateway.json"),
      OPENCLAW_OAUTH_DIR: path.join(externalDir, "oauth"),
      OPENCLAW_VAULT_KEY_FILE: path.join(externalDir, "vault-key.json"),
      OPENCLAW_TEST_FAST: "1",
    };
  });

  afterEach(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  function createPolicy(capabilityRoots: string[] = [workspaceDir]) {
    return createAgentProtectedPathPolicy({
      capabilityRoots,
      env,
      homedir: () => homeDir,
    });
  }

  it("allows a narrow workspace capability nested under gateway state", async () => {
    const policy = createPolicy();
    const target = path.join(workspaceDir, "nested", "allowed.txt");

    await policy.writeFile({
      path: target,
      operation: "write",
      data: "allowed",
      mkdir: true,
    });

    await expect(policy.readFile({ path: target, operation: "read" })).resolves.toEqual(
      Buffer.from("allowed"),
    );
  });

  it.each([
    ["gateway config", () => path.join(stateDir, "openclaw.json")],
    ["vault database", () => path.join(stateDir, "vault.db")],
    ["provider store", () => path.join(stateDir, "providers.db")],
    ["vault keyring", () => path.join(stateDir, "vault-keys", "keyring.json")],
    ["OAuth store", () => path.join(externalDir, "oauth", "oauth.json")],
    ["explicit config", () => path.join(externalDir, "gateway.json")],
    ["explicit vault key", () => path.join(externalDir, "vault-key.json")],
    [
      "canonical auth store",
      () => path.join(homeDir, ".openclaw", "agents", "default", "agent", "auth-profiles.json"),
    ],
  ])("blocks missing and existing %s paths", async (_label, resolveTarget) => {
    const policy = createPolicy();
    const target = resolveTarget();

    await expect(
      policy.writeFile({ path: target, operation: "write", data: "blocked", mkdir: true }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not let a broad capability carve out the state root or credential subtrees", async () => {
    const broadPolicy = createPolicy([stateDir]);
    const credentialCapabilityPolicy = createPolicy([
      path.join(stateDir, "credentials", "inbound"),
    ]);
    const agentStoreCapabilityPolicy = createPolicy([
      path.join(stateDir, "agents", "main", "workspace"),
    ]);

    await expect(
      broadPolicy.assertPath({ path: path.join(stateDir, "notes.txt"), operation: "write" }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(
      credentialCapabilityPolicy.assertPath({
        path: path.join(stateDir, "credentials", "inbound", "secret.txt"),
        operation: "source",
      }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(
      agentStoreCapabilityPolicy.assertPath({
        path: path.join(stateDir, "agents", "main", "workspace", "auth-profiles.json"),
        operation: "read",
      }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
  });

  it.runIf(process.platform !== "win32")(
    "canonicalizes symlink parents before allowing missing targets",
    async () => {
      const policy = createPolicy();
      const credentialDir = path.join(stateDir, "credentials");
      const alias = path.join(workspaceDir, "alias");
      await fs.mkdir(credentialDir, { recursive: true });
      await fs.symlink(credentialDir, alias);

      await expect(
        policy.writeFile({
          path: path.join(alias, "new-secret.txt"),
          operation: "write",
          data: "blocked",
          mkdir: true,
        }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
      await expect(fs.stat(path.join(credentialDir, "new-secret.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("rejects hard-linked protected files through an allowed workspace alias", async () => {
    const policy = createPolicy();
    const vaultPath = path.join(stateDir, "vault.db");
    const aliasPath = path.join(workspaceDir, "vault-copy.db");
    await fs.writeFile(vaultPath, "ciphertext");
    await fs.link(vaultPath, aliasPath);

    await expect(policy.readFile({ path: aliasPath, operation: "read" })).rejects.toThrow(
      /hardlink|protected/i,
    );
    await expect(policy.remove({ path: aliasPath, operation: "delete" })).rejects.toThrow(
      /hardlink|protected/i,
    );
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("ciphertext");
  });

  it("applies broker and future store registrations to existing policy instances", async () => {
    const policy = createPolicy();
    const brokerRoot = path.join(root, "run", "easy-vault");
    const unregister = registerAgentProtectedPath({
      path: brokerRoot,
      kind: "tree",
      label: "vault broker sockets",
    });

    try {
      await expect(
        policy.assertPath({ path: path.join(brokerRoot, "control.sock"), operation: "serve" }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    } finally {
      unregister();
    }

    await expect(
      policy.assertPath({ path: path.join(brokerRoot, "control.sock"), operation: "serve" }),
    ).resolves.toMatchObject({ exists: false });
  });

  it("returns a validated read handle for callers that can keep I/O pinned", async () => {
    const policy = createPolicy();
    const target = path.join(workspaceDir, "pinned.txt");
    await fs.writeFile(target, "pinned");

    const opened = await policy.openFile({ path: target, operation: "tail" });
    try {
      await expect(opened.handle.readFile("utf8")).resolves.toBe("pinned");
      expect(opened.realPath).toBe(await fs.realpath(target));
    } finally {
      await opened.handle.close();
    }
  });
});
