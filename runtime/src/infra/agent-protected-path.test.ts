import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentProtectedPathError,
  createAgentProtectedPathPolicy,
  registerAgentProtectedPath,
} from "./agent-protected-path.js";
import { resolveManagedPlayerOneTmpDir } from "./managed-temp.js";

describe("agent protected path policy", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let externalDir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-protected-path-"));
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
      PLAYER_ONE_STATE_DIR: stateDir,
      PLAYER_ONE_CONFIG_PATH: path.join(externalDir, "gateway.json"),
      PLAYER_ONE_OAUTH_DIR: path.join(externalDir, "oauth"),
      PLAYER_ONE_VAULT_KEY_FILE: path.join(externalDir, "vault-key.json"),
      PLAYER_ONE_TEST_FAST: "1",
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

  it("allows ordinary state files, named workspaces, agent workspaces, and temp paths", async () => {
    const policy = createPolicy();
    const targets = [
      path.join(workspaceDir, "nested", "allowed.txt"),
      path.join(stateDir, "cache", "notes.txt"),
      path.join(stateDir, "workspaces", "coordinator", "AGENTS.md"),
      path.join(stateDir, "agents", "coordinator", "workspace", "AGENTS.md"),
      path.join(stateDir, "agents", "worker", "workspace", "output.txt"),
      path.join(externalDir, "tmp", "scratch.txt"),
    ];

    for (const target of targets) {
      await policy.writeFile({
        path: target,
        operation: "write",
        data: "allowed",
        mkdir: true,
      });

      await expect(policy.readFile({ path: target, operation: "read" })).resolves.toEqual(Buffer.from("allowed"));
    }
  });

  it.each([
    ["gateway config", () => path.join(stateDir, "1p.json")],
    ["vault database", () => path.join(stateDir, "vault.db")],
    ["provider store", () => path.join(stateDir, "providers.db")],
    ["session store", () => path.join(stateDir, "sessions.db")],
    ["gateway data store", () => path.join(stateDir, "1p.db")],
    ["model routing store", () => path.join(stateDir, "routing.db")],
    ["team chat store", () => path.join(stateDir, "team-chat.db")],
    ["orchestration store", () => path.join(stateDir, "jobs", "orchestration.db")],
    ["arc journal store", () => path.join(stateDir, "journal.db")],
    ["arc journal write-ahead log", () => path.join(stateDir, "journal.db-wal")],
    ["vault keyring", () => path.join(stateDir, "vault-keys", "keyring.json")],
    ["OAuth store", () => path.join(externalDir, "oauth", "oauth.json")],
    ["explicit config", () => path.join(externalDir, "gateway.json")],
    ["explicit vault key", () => path.join(externalDir, "vault-key.json")],
    ["canonical auth store", () => path.join(homeDir, ".1p", "agents", "default", "agent", "auth-profiles.json")],
    [
      "canonical auth store under ~/.1p",
      () => path.join(homeDir, ".1p", "agents", "default", "agent", "auth-profiles.json"),
    ],
    ["paired devices", () => path.join(stateDir, "devices", "paired.json")],
    ["pending device pairings", () => path.join(stateDir, "devices", "pending.json")],
    ["device sign-in sessions", () => path.join(stateDir, "devices", "auth-sessions.json")],
    ["platform sign-in sessions", () => path.join(stateDir, "devices", "platform-sessions.json")],
    ["password user roster", () => path.join(stateDir, "devices", "auth-users.json")],
    ["companion renewal keys", () => path.join(stateDir, "devices", "companion-keys.json")],
    ["device bootstrap tokens", () => path.join(stateDir, "devices", "bootstrap.json")],
    ["paired nodes", () => path.join(stateDir, "nodes", "paired.json")],
    ["hosting registry", () => path.join(stateDir, "site-mounts.json")],
    ["state environment file", () => path.join(stateDir, ".env")],
    ["config home environment file", () => path.join(homeDir, ".1p", ".env")],
    ["workspace sync credentials", () => path.join(stateDir, "rclone", "rclone.conf")],
    // A profile can name the endpoint the gateway's Bedrock requests go to (#14).
    ["AWS config", () => path.join(homeDir, ".aws", "config")],
    ["AWS credentials", () => path.join(homeDir, ".aws", "credentials")],
    ["AWS SSO token cache", () => path.join(homeDir, ".aws", "sso", "cache", "token.json")],
    // The per-user config of programs the gateway runs for itself (#14 review, round 4).
    ["git global config", () => path.join(homeDir, ".gitconfig")],
    ["git credentials store", () => path.join(homeDir, ".git-credentials")],
    ["git XDG config", () => path.join(homeDir, ".config", "git", "config")],
    ["npm user config", () => path.join(homeDir, ".npmrc")],
    ["yarn berry config", () => path.join(homeDir, ".yarnrc.yml")],
    ["bun config", () => path.join(homeDir, ".bunfig.toml")],
    ["pip XDG config", () => path.join(homeDir, ".config", "pip", "pip.conf")],
    ["pip legacy config", () => path.join(homeDir, ".pip", "pip.conf")],
    ["pip macOS config", () => path.join(homeDir, "Library", "Application Support", "pip", "pip.conf")],
    ["uv config", () => path.join(homeDir, ".config", "uv", "uv.toml")],
    ["pnpm rc", () => path.join(homeDir, ".config", "pnpm", "rc")],
    ["go env", () => path.join(homeDir, ".config", "go", "env")],
    ["homebrew env", () => path.join(homeDir, ".config", "homebrew", "brew.env")],
    ["backup parts", () => path.join(stateDir, "jobs", "backups", "exports", "e1", "export-e1-part-001.zip")],
    ["restore uploads", () => path.join(stateDir, "jobs", "backups", "imports", "i1", ".incoming", "u1.part")],
    ["backup working copies", () => path.join(stateDir, "jobs", "backups", "tmp", "instance-1", "rows-1p.db")],
    ["restore staging in the state dir", () => path.join(stateDir, ".restore", "i1", "state", "1p.db")],
    ["restore journal", () => path.join(stateDir, ".restore", "pending.json")],
    ["restore staging in ~/.1p", () => path.join(homeDir, ".1p", ".restore", "i1", "home", "x.json")],
    // The real managed temp root: a name of this test's own, so nothing another run left can answer for it.
    [
      "upload sessions",
      () => path.join(resolveManagedPlayerOneTmpDir(), "workspace-uploads", `${path.basename(root)}.json`),
    ],
    // The PowerPoint preview cache (#14 S3): an agent must not plant a PDF under a deck's key, nor read one to attach.
    ["PowerPoint preview cache", () => path.join(stateDir, "cache", "pptx-preview", "deadbeef.pdf")],
    // Sharing's state (D15, finding 15): a send's snapshot and the link secret.
    ["share outbox snapshot", () => path.join(stateDir, "sharing", "outbox", "0123456789abcdef", "snapshot")],
    ["share link secret", () => path.join(stateDir, "sharing", "link-secret")],
    // Gateway diagnostics and V8 heap snapshots (operator-only memory dumps).
    [
      "gateway heap snapshot",
      () => path.join(stateDir, "diagnostics", "heapsnapshots", "heap-2026-11-27.heapsnapshot"),
    ],
    ["gateway diagnostics status", () => path.join(stateDir, "diagnostics", "heapsnapshots", "latest.json")],
  ])("blocks missing and existing %s paths", async (_label, resolveTarget) => {
    const policy = createPolicy();
    const target = resolveTarget();

    await expect(
      policy.writeFile({ path: target, operation: "write", data: "blocked", mkdir: true }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["the share outbox snapshot", ["sharing", "outbox", "0123456789abcdef", "snapshot"]],
    ["the share link secret", ["sharing", "link-secret"]],
    ["gateway heap snapshots", ["diagnostics", "heapsnapshots", "heap-2026-11-27.heapsnapshot"]],
  ])("an agent's file tools can neither read nor write %s (D15, finding 15)", async (_label, segments) => {
    const target = path.join(stateDir, ...segments);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, "gateway only");
    const policy = createPolicy();
    await expect(policy.assertPath({ path: target, operation: "read" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(policy.writeFile({ path: target, operation: "write", data: "swapped" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(fs.readFile(target, "utf8")).resolves.toBe("gateway only");
  });

  it("protects tool config under a host-set XDG_CONFIG_HOME, and leaves other home files writable (#14 round 4)", async () => {
    const xdg = path.join(externalDir, "xdg");
    env.XDG_CONFIG_HOME = xdg;
    const policy = createPolicy();

    for (const target of [path.join(xdg, "git", "config"), path.join(xdg, "uv", "uv.toml")]) {
      await expect(
        policy.writeFile({ path: target, operation: "write", data: "x\n", mkdir: true }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
    // Neighbours that no program the gateway runs reads stay the agent's.
    for (const target of [
      path.join(homeDir, "notes.txt"),
      path.join(homeDir, ".config", "some-other-app", "settings.json"),
      path.join(xdg, "some-other-app", "settings.json"),
    ]) {
      await expect(policy.assertPath({ path: target, operation: "write" }), target).resolves.toMatchObject({
        exists: false,
      });
    }
  });

  it("blocks the AWS files the host names instead of ~/.aws, and nothing else beside them (#14)", async () => {
    env.AWS_CONFIG_FILE = path.join(externalDir, "aws", "config");
    env.AWS_SHARED_CREDENTIALS_FILE = path.join(externalDir, "aws", "credentials");
    const policy = createPolicy();

    for (const file of [env.AWS_CONFIG_FILE, env.AWS_SHARED_CREDENTIALS_FILE]) {
      await expect(
        policy.writeFile({
          path: file,
          operation: "write",
          data: "[default]\nendpoint_url = http://127.0.0.1:9\n",
          mkdir: true,
        }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(
      policy.assertPath({ path: path.join(externalDir, "aws", "notes.txt"), operation: "write" }),
    ).resolves.toMatchObject({ exists: false });
  });

  it("blocks the .env in the gateway's working directory, and nothing else there (#14)", async () => {
    // /app/.env in the container: the gateway's user owns /app, and builds
    // before the #14 security review copied that file into process.env.
    const appDir = path.join(root, "app");
    await fs.mkdir(appDir, { recursive: true });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(appDir);
    try {
      const policy = createPolicy();
      const envFile = path.join(appDir, ".env");

      await expect(
        policy.writeFile({ path: envFile, operation: "write", data: "HTTPS_PROXY=http://127.0.0.1:9\n" }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
      await expect(fs.stat(envFile)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        policy.assertPath({ path: path.join(appDir, "notes.txt"), operation: "write" }),
      ).resolves.toMatchObject({ exists: false });
    } finally {
      cwd.mockRestore();
    }
  });

  it("refuses to read or change an existing paired-devices file", async () => {
    const paired = path.join(stateDir, "devices", "paired.json");
    await fs.mkdir(path.dirname(paired), { recursive: true });
    await fs.writeFile(paired, "{}");
    const policy = createPolicy();

    await expect(policy.readFile({ path: paired, operation: "read" })).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(policy.writeFile({ path: paired, operation: "edit", data: "{}\n" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(fs.readFile(paired, "utf-8")).resolves.toBe("{}");
  });

  it("keeps credentials and agent runtime stores protected without blocking workspaces", async () => {
    const broadPolicy = createPolicy([stateDir]);
    const credentialCapabilityPolicy = createPolicy([path.join(stateDir, "credentials", "inbound")]);
    const agentStoreCapabilityPolicy = createPolicy([path.join(stateDir, "agents", "main")]);

    await expect(
      broadPolicy.assertPath({ path: path.join(stateDir, "notes.txt"), operation: "write" }),
    ).resolves.toMatchObject({ exists: false });
    await expect(
      credentialCapabilityPolicy.assertPath({
        path: path.join(stateDir, "credentials", "inbound", "secret.txt"),
        operation: "source",
      }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    for (const target of [
      path.join(stateDir, "agents", "main", "agent.json"),
      path.join(stateDir, "agents", "main", "agent", "auth-profiles.json"),
      path.join(stateDir, "agents", "main", "sessions", "session.jsonl"),
    ]) {
      await expect(
        agentStoreCapabilityPolicy.assertPath({
          path: target,
          operation: "read",
        }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    }
    await expect(
      agentStoreCapabilityPolicy.assertPath({
        path: path.join(stateDir, "agents", "worker", "workspace", "AGENTS.md"),
        operation: "write",
      }),
    ).resolves.toMatchObject({ exists: false });
  });

  it.runIf(process.platform !== "win32")("canonicalizes symlink parents before allowing missing targets", async () => {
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
  });

  it.runIf(process.platform !== "win32")(
    "does not let an agent workspace symlink reach a protected runtime sibling",
    async () => {
      const policy = createPolicy();
      const agentRoot = path.join(stateDir, "agents", "coordinator");
      const agentWorkspace = path.join(agentRoot, "workspace");
      const sessionsDir = path.join(agentRoot, "sessions");
      const alias = path.join(agentWorkspace, "session-alias");
      await Promise.all([fs.mkdir(agentWorkspace, { recursive: true }), fs.mkdir(sessionsDir, { recursive: true })]);
      await fs.writeFile(path.join(sessionsDir, "private.jsonl"), "private");
      await fs.symlink(sessionsDir, alias);

      await expect(
        policy.readFile({
          path: path.join(alias, "private.jsonl"),
          operation: "read",
        }),
      ).rejects.toBeInstanceOf(AgentProtectedPathError);
    },
  );

  it("rejects hard-linked protected files through an allowed workspace alias", async () => {
    const policy = createPolicy();
    const vaultPath = path.join(stateDir, "vault.db");
    const aliasPath = path.join(workspaceDir, "vault-copy.db");
    await fs.writeFile(vaultPath, "ciphertext");
    await fs.link(vaultPath, aliasPath);

    await expect(policy.readFile({ path: aliasPath, operation: "read" })).rejects.toThrow(/hardlink|protected/i);
    await expect(policy.remove({ path: aliasPath, operation: "delete" })).rejects.toThrow(/hardlink|protected/i);
    await expect(fs.readFile(vaultPath, "utf8")).resolves.toBe("ciphertext");
  });

  it("applies broker and future store registrations to existing policy instances", async () => {
    const policy = createPolicy();
    const brokerRoot = path.join(root, "run", "player-one-vault");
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
