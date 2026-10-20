import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const sandboxScript = path.join(repoRoot, "runtime", "scripts", "sandbox-agent.sh");
const windowsGitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
const bash = process.platform === "win32" && fs.existsSync(windowsGitBash) ? windowsGitBash : "bash";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-agent-check-"));
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function bashPath(value: string): string {
  return value.replaceAll("\\", "/");
}

function passwdPath(value: string): string {
  return bashPath(value).replace(/^([A-Za-z]):\//, (_match, drive: string) => `/${drive.toLowerCase()}/`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writeConfig(params?: {
  defaults?: Record<string, unknown>;
  inline?: Array<Record<string, unknown>>;
  root?: string;
}): string {
  const configPath = path.join(params?.root ?? path.join(tempDir, "state"), "1p.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        agents: {
          defaults: { sandbox: params?.defaults ?? {} },
          list: params?.inline ?? [],
        },
      },
      null,
      2,
    ),
  );
  return configPath;
}

function writeAgent(
  configPath: string,
  agent: Record<string, unknown>,
  stateDir = path.dirname(configPath),
): string {
  const agentPath = path.join(stateDir, "agents", "sandbox-test", "agent.json");
  fs.mkdirSync(path.dirname(agentPath), { recursive: true });
  fs.writeFileSync(agentPath, JSON.stringify({ schemaVersion: 1, agent }, null, 2));
  return agentPath;
}

function identityStatus(params: {
  configPath: string;
  gatewayHome?: string;
  keyDir?: string;
  stateDir?: string;
}): { status: string; value: string } {
  const keyDir = params.keyDir ?? path.join(tempDir, "keys");
  const gatewayHome = params.gatewayHome ?? path.join(tempDir, "gateway-home-runtime");
  fs.mkdirSync(keyDir, { recursive: true });
  const command = [
    `source ${shellQuote(bashPath(sandboxScript))}`,
    `agent_sandbox_identity_status ${shellQuote(bashPath(params.configPath))} sandbox-test ${shellQuote(bashPath(keyDir))} ${shellQuote(bashPath(gatewayHome))}`,
  ].join("; ");
  const env = { ...process.env };
  delete env.PLAYER_ONE_STATE_DIR;
  if (params.stateDir) {
    env.PLAYER_ONE_STATE_DIR = bashPath(params.stateDir);
  }
  const result = spawnSync(bash, ["-lc", command], { encoding: "utf8", env });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { status: string; value: string };
}

type CheckOutput = { issues: Array<Record<string, unknown>>; count: number };
type RepairOutput = { skipped: Array<Record<string, unknown>>; skippedCount: number };

function runSandboxCli(
  action: "check" | "repair",
  configPath: string,
  opts: { stateDir?: string; unreadableIdentity?: string; agentShell?: string; homeStat?: string } = {},
): unknown {
  const sshdDir = path.join(tempDir, "sshd");
  const authDir = path.join(tempDir, "authorized-keys");
  const gatewayHome = path.join(tempDir, "gateway-home-runtime");
  const agentHome = path.join(tempDir, "agent-home");
  const keyDir = path.join(tempDir, "runtime-keys");
  for (const directory of [sshdDir, authDir, gatewayHome, keyDir, path.join(agentHome, "workspace")]) {
    fs.mkdirSync(directory, { recursive: true });
  }
  fs.chmodSync(gatewayHome, 0o700);
  fs.writeFileSync(path.join(sshdDir, "51-sandbox-oc-sandbox-test.conf"), "Match User oc-sandbox-test\n");
  fs.writeFileSync(path.join(authDir, "oc-sandbox-test"), "ssh-ed25519 test\n");

  const command = [
    `source ${shellQuote(bashPath(sandboxScript))}`,
    `SSHD_DROPIN_DIR=${shellQuote(bashPath(sshdDir))}`,
    `AUTH_KEYS_DIR=${shellQuote(bashPath(authDir))}`,
    "require_privilege() { :; }",
    [
      "sudo() {",
      '  if [ "$1" = "-u" ]; then',
      "    shift 2",
      '    if [ "${UNREADABLE_IDENTITY:-}" ] && [ "$1" = "test" ] && [ "$2" = "-r" ] && [ "$3" = "$UNREADABLE_IDENTITY" ]; then',
      "      return 1",
      "    fi",
      "  fi",
      '  "$@"',
      "}",
    ].join("\n"),
    "sshd() { :; }",
    "setfacl() { :; }",
    [
      "stat() {",
      '  if [ "$1" = "-c" ] && [ "$2" = "%a" ]; then printf "700\\n"',
      '  elif [ "$1" = "-c" ] && [ "$2" = "%U:%G:%a" ]; then printf "%s\\n" "${HOME_STAT:-root:oc-sandbox-test:750}"',
      '  else command stat "$@"; fi',
      "}",
    ].join("\n"),
    [
      "getent() {",
      '  local database="$1" key=""',
      '  if [ "$#" -gt 1 ]; then key="$2"; fi',
      '  if [ "$database" = "passwd" ]; then',
      '    if [ -z "$key" ]; then',
      `      printf '%s\\n' ${shellQuote(`gateway:x:1000:1000::${passwdPath(gatewayHome)}:/bin/bash`)} ${shellQuote(`oc-sandbox-test:x:20000:20000::${passwdPath(agentHome)}:${opts.agentShell ?? "/bin/sh"}`)}`,
      '    elif [ "$key" = "gateway" ]; then',
      `      printf '%s\\n' ${shellQuote(`gateway:x:1000:1000::${passwdPath(gatewayHome)}:/bin/bash`)}`,
      '    elif [ "$key" = "oc-sandbox-test" ]; then',
      `      printf '%s\\n' ${shellQuote(`oc-sandbox-test:x:20000:20000::${passwdPath(agentHome)}:${opts.agentShell ?? "/bin/sh"}`)}`,
      "    else",
      "      return 2",
      "    fi",
      "  fi",
      "}",
    ].join("\n"),
    action === "check" ? "cmd_check sandbox-test" : "cmd_repair sandbox-test",
  ].join("\n");
  // Typed as the environment it is: an object literal spread of process.env
  // does not carry its index signature, so the optional keys below vanish.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GATEWAY_USER: "gateway",
    PLAYER_ONE_CONFIG_PATH: bashPath(configPath),
    SANDBOX_KEY_DIR: bashPath(keyDir),
    UNREADABLE_IDENTITY: opts.unreadableIdentity ? bashPath(opts.unreadableIdentity) : "",
    HOME_STAT: opts.homeStat ?? "",
  };
  delete env.PLAYER_ONE_STATE_DIR;
  if (opts.stateDir) {
    env.PLAYER_ONE_STATE_DIR = bashPath(opts.stateDir);
  }
  const result = spawnSync(bash, ["-lc", command], { encoding: "utf8", env });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

function runCheck(
  configPath: string,
  opts: { stateDir?: string; unreadableIdentity?: string; agentShell?: string; homeStat?: string } = {},
): CheckOutput {
  return runSandboxCli("check", configPath, opts) as CheckOutput;
}

function runRepair(configPath: string): RepairOutput {
  return runSandboxCli("repair", configPath) as RepairOutput;
}

describe("sandbox-agent check SSH identity resolution", () => {
  it("finds a file-backed agent through a symlinked gateway config", () => {
    const configPath = writeConfig();
    const missingIdentity = bashPath(path.join(tempDir, "custom", "sandbox-test-key"));
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: missingIdentity } },
    });
    const linkedConfig = path.join(tempDir, "gateway-home", ".1p", "1p.json");
    fs.mkdirSync(path.dirname(linkedConfig), { recursive: true });
    fs.symlinkSync(configPath, linkedConfig, "file");

    expect(identityStatus({ configPath: linkedConfig })).toEqual({
      status: "required",
      value: missingIdentity,
    });
    expect(runCheck(linkedConfig).issues).toContainEqual(
      expect.objectContaining({
        severity: "warn",
        type: "agent",
        resource: "sandbox-test",
        problem: `gateway identity file missing (${missingIdentity})`,
      }),
    );
  });

  it("reports clean only when the configured identity file exists", () => {
    const configPath = writeConfig();
    const identityFile = path.join(tempDir, "custom", "sandbox-test-key");
    fs.mkdirSync(path.dirname(identityFile), { recursive: true });
    fs.writeFileSync(identityFile, "private-key");
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: bashPath(identityFile) } },
    });

    expect(identityStatus({ configPath })).toEqual({
      status: "required",
      value: bashPath(identityFile),
    });
    expect(runCheck(configPath).issues).not.toContainEqual(
      expect.objectContaining({ problem: expect.stringContaining("gateway identity file") }),
    );
  });

  it("uses a custom identity file instead of an inferred key", () => {
    const configPath = writeConfig();
    const keyDir = path.join(tempDir, "keys");
    fs.mkdirSync(keyDir, { recursive: true });
    fs.writeFileSync(path.join(keyDir, "sandbox-test"), "wrong-key");
    const customIdentity = bashPath(path.join(tempDir, "custom", "missing-key"));
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: customIdentity } },
    });

    expect(identityStatus({ configPath, keyDir })).toEqual({
      status: "required",
      value: customIdentity,
    });
  });

  it("does not require a file when inline identity data is configured", () => {
    const configPath = writeConfig();
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityData: "private-key-data" } },
    });

    expect(identityStatus({ configPath }).status).toBe("skip");
  });

  it("does not require an SSH identity for a non-SSH backend", () => {
    const configPath = writeConfig({
      defaults: {
        backend: "ssh",
        ssh: { identityFile: bashPath(path.join(tempDir, "default-key")) },
      },
    });
    writeAgent(configPath, { id: "sandbox-test", sandbox: { backend: "docker" } });

    expect(identityStatus({ configPath }).status).toBe("skip");
  });

  it("merges nested agents.defaults sandbox SSH fields", () => {
    const defaultIdentity = bashPath(path.join(tempDir, "defaults", "missing-key"));
    const configPath = writeConfig({
      defaults: { backend: "ssh", ssh: { identityFile: defaultIdentity } },
    });
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { mode: "all", ssh: { strictHostKeyChecking: true } },
    });

    expect(identityStatus({ configPath })).toEqual({
      status: "required",
      value: defaultIdentity,
    });
  });

  it("falls back to a legacy inline agent entry", () => {
    const inlineIdentity = bashPath(path.join(tempDir, "inline", "missing-key"));
    const configPath = writeConfig({
      inline: [
        {
          id: "sandbox-test",
          sandbox: { backend: "ssh", ssh: { identityFile: inlineIdentity } },
        },
      ],
    });

    expect(identityStatus({ configPath })).toEqual({
      status: "required",
      value: inlineIdentity,
    });
  });

  it("uses an explicit state root when the config is stored elsewhere", () => {
    const stateDir = path.join(tempDir, "explicit-state");
    const configPath = writeConfig({ root: path.join(tempDir, "gateway-config") });
    const identityFile = bashPath(path.join(tempDir, "explicit", "missing-key"));
    writeAgent(
      configPath,
      {
        id: "sandbox-test",
        sandbox: { backend: "ssh", ssh: { identityFile } },
      },
      stateDir,
    );

    expect(identityStatus({ configPath, stateDir })).toEqual({
      status: "required",
      value: identityFile,
    });
    expect(runCheck(configPath, { stateDir }).issues).toContainEqual(
      expect.objectContaining({ problem: `gateway identity file missing (${identityFile})` }),
    );
  });

  it("does not fall back to a stale config-adjacent record when a state root is explicit", () => {
    const stateDir = path.join(tempDir, "authoritative-state");
    fs.mkdirSync(stateDir, { recursive: true });
    const configPath = writeConfig({ root: path.join(tempDir, "gateway-config") });
    writeAgent(configPath, { id: "sandbox-test", sandbox: { backend: "docker" } });

    const result = identityStatus({ configPath, stateDir });
    expect(result.status).toBe("config");
    expect(result.value).toContain("no file-backed or inline config record");
  });

  it("reports a relative state root instead of resolving it from the checker cwd", () => {
    const configPath = writeConfig();
    writeAgent(configPath, { id: "sandbox-test", sandbox: { backend: "docker" } });

    const result = identityStatus({ configPath, stateDir: "relative-state" });
    expect(result.status).toBe("config");
    expect(result.value).toContain("PLAYER_ONE_STATE_DIR is relative");
  });

  it.each([
    { label: "shared scope", sandbox: { scope: "shared" } },
    { label: "legacy perSession false", sandbox: { perSession: false } },
  ])("ignores agent SSH fields under $label", ({ sandbox }) => {
    const globalIdentity = bashPath(path.join(tempDir, "global", "missing-key"));
    const configPath = writeConfig({
      defaults: { backend: "ssh", ssh: { identityFile: globalIdentity } },
    });
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: {
        ...sandbox,
        backend: "ssh",
        ssh: { identityFile: bashPath(path.join(tempDir, "agent", "wrong-key")) },
      },
    });

    expect(identityStatus({ configPath })).toEqual({
      status: "required",
      value: globalIdentity,
    });
  });

  it.each([
    { configured: "~", suffix: "" },
    { configured: "~/.ssh/sandbox-key", suffix: ".ssh/sandbox-key" },
  ])("resolves $configured against the gateway user's home", ({ configured, suffix }) => {
    const configPath = writeConfig();
    const gatewayHome = path.join(tempDir, "chosen-gateway-home");
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: configured } },
    });

    expect(identityStatus({ configPath, gatewayHome })).toEqual({
      status: "required",
      value: bashPath(suffix ? path.join(gatewayHome, suffix) : gatewayHome),
    });
  });

  it("resolves a backslash home prefix against the gateway user's home", () => {
    const configPath = writeConfig();
    const gatewayHome = bashPath(path.join(tempDir, "chosen-gateway-home"));
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: "~\\.ssh\\sandbox-key" } },
    });

    expect(identityStatus({ configPath, gatewayHome })).toEqual({
      status: "required",
      value: `${gatewayHome}\\.ssh\\sandbox-key`,
    });
  });

  it("reports a relative identity path instead of resolving it from the checker cwd", () => {
    const configPath = writeConfig();
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: "keys/sandbox-key" } },
    });

    const result = identityStatus({ configPath });
    expect(result.status).toBe("config");
    expect(result.value).toContain("identityFile is relative");
  });

  it("keeps special characters intact and emits valid check JSON", () => {
    const configPath = writeConfig();
    const identityFile = `${bashPath(path.join(tempDir, "odd"))}/key\"\tline\nnext`;
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile } },
    });

    expect(identityStatus({ configPath })).toEqual({ status: "required", value: identityFile });
    expect(runCheck(configPath).issues).toContainEqual(
      expect.objectContaining({ problem: `gateway identity file missing (${identityFile})` }),
    );
    expect(runRepair(configPath).skipped).toContainEqual(
      expect.objectContaining({
        resource: "sandbox-test",
        reason: `not fixable: gateway identity file missing (${identityFile})`,
      }),
    );
  });

  it("reports an identity file the gateway user cannot read", () => {
    const configPath = writeConfig();
    const identityFile = path.join(tempDir, "custom", "unreadable-key");
    fs.mkdirSync(path.dirname(identityFile), { recursive: true });
    fs.writeFileSync(identityFile, "private-key");
    writeAgent(configPath, {
      id: "sandbox-test",
      sandbox: { backend: "ssh", ssh: { identityFile: bashPath(identityFile) } },
    });

    expect(runCheck(configPath, { unreadableIdentity: identityFile }).issues).toContainEqual(
      expect.objectContaining({
        problem: `gateway identity file unreadable by gateway (${bashPath(identityFile)})`,
      }),
    );
  });

  it("reports a missing config instead of passing clean", () => {
    const configPath = path.join(tempDir, "missing.json");
    const result = identityStatus({ configPath });
    expect(result.status).toBe("config");
    expect(result.value).toContain("1p config is missing");
    expect(runCheck(configPath).issues).toContainEqual(
      expect.objectContaining({ type: "config", resource: "sandbox-test" }),
    );
  });

  it("reports a missing agent record instead of applying a backend default", () => {
    const configPath = writeConfig();
    const result = identityStatus({ configPath });
    expect(result.status).toBe("config");
    expect(result.value).toContain("no file-backed or inline config record");
    expect(runCheck(configPath).issues).toContainEqual(
      expect.objectContaining({ type: "config", resource: "sandbox-test" }),
    );
  });

  it.each([
    {
      name: "malformed JSON",
      write: (agentPath: string) => fs.writeFileSync(agentPath, "{"),
    },
    {
      name: "a mismatched agent id",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({ schemaVersion: 1, agent: { id: "someone-else" } }),
        ),
    },
    {
      name: "a bare entry without the file wrapper",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({ id: "sandbox-test", sandbox: { backend: "ssh" } }),
        ),
    },
    {
      name: "an invalid sandbox backend",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({ schemaVersion: 1, agent: { id: "sandbox-test", sandbox: { backend: 1 } } }),
        ),
    },
    {
      name: "an invalid identity file",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({
            schemaVersion: 1,
            agent: {
              id: "sandbox-test",
              sandbox: { backend: "ssh", ssh: { identityFile: 1 } },
            },
          }),
        ),
    },
    {
      name: "an invalid inline identity secret reference",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({
            schemaVersion: 1,
            agent: {
              id: "sandbox-test",
              sandbox: {
                backend: "ssh",
                ssh: {
                  identityData: { source: "env", provider: "default", id: "lowercase" },
                },
              },
            },
          }),
        ),
    },
    {
      name: "an unrecognised agent field",
      write: (agentPath: string) =>
        fs.writeFileSync(
          agentPath,
          JSON.stringify({ schemaVersion: 1, agent: { id: "sandbox-test", unexpected: true } }),
        ),
    },
  ])("reports $name instead of passing clean", ({ write }) => {
    const configPath = writeConfig();
    const agentPath = writeAgent(configPath, { id: "sandbox-test" });
    write(agentPath);

    const result = identityStatus({ configPath });
    expect(result.status).toBe("config");
    expect(result.value).toContain("per-agent config");
  });
});

describe("sandbox-agent check, the jail user's login shell", () => {
  it("flags a jail user whose login shell reads rc files, and passes /bin/sh", () => {
    const configPath = writeConfig();
    writeAgent(configPath, { id: "sandbox-test", sandbox: { backend: "ssh", ssh: { identityData: "inline" } } });

    expect(runCheck(configPath, { agentShell: "/bin/bash" }).issues).toContainEqual(
      expect.objectContaining({
        type: "agent",
        resource: "sandbox-test",
        problem: "login shell '/bin/bash' reads rc files (want /bin/sh)",
      }),
    );
    expect(runCheck(configPath).issues).not.toContainEqual(
      expect.objectContaining({ problem: expect.stringContaining("login shell") }),
    );
  });
});

describe("sandbox-agent check, the jail home's owner", () => {
  it("flags a jail home its user owns, and passes a root-owned one", () => {
    const configPath = writeConfig();
    writeAgent(configPath, { id: "sandbox-test", sandbox: { backend: "ssh", ssh: { identityData: "inline" } } });

    expect(runCheck(configPath, { homeStat: "oc-sandbox-test:oc-sandbox-test:700" }).issues).toContainEqual(
      expect.objectContaining({
        type: "agent",
        resource: "sandbox-test",
        problem: expect.stringContaining("home is oc-sandbox-test:oc-sandbox-test:700"),
      }),
    );
    expect(runCheck(configPath).issues).not.toContainEqual(
      expect.objectContaining({ problem: expect.stringContaining("home is") }),
    );
  });
});
