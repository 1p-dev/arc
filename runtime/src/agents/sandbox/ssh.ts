import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseSshTarget } from "../../infra/ssh-tunnel.js";
import { resolvePreferredPlayerOneTmpDir } from "../../infra/tmp-player-one-dir.js";
import { resolveUserPath } from "../../utils.js";
import type { SandboxBackendCommandResult } from "./backend.js";
import { BoundedOutput, SANDBOX_DEFAULT_MAX_STDERR_BYTES, SANDBOX_DEFAULT_MAX_STDOUT_BYTES } from "./bounded-output.js";

export type SshSandboxSettings = {
  command: string;
  target: string;
  strictHostKeyChecking: boolean;
  updateHostKeys: boolean;
  identityFile?: string;
  certificateFile?: string;
  knownHostsFile?: string;
  identityData?: string;
  certificateData?: string;
  knownHostsData?: string;
};

export type SshSandboxSession = {
  command: string;
  configPath: string;
  host: string;
};

export type RunSshSandboxCommandParams = {
  session: SshSandboxSession;
  remoteCommand: string;
  stdin?: Buffer | string;
  allowFailure?: boolean;
  signal?: AbortSignal;
  tty?: boolean;
  /** Past this much stdout the command is killed and the call rejects. */
  maxStdoutBytes?: number;
  /** Past this much stderr the command is killed and the call rejects. */
  maxStderrBytes?: number;
};

function normalizeInlineSshMaterial(contents: string, filename: string): string {
  const withoutBom = contents.replace(/^\uFEFF/, "");
  const normalizedNewlines = withoutBom.replace(/\r\n?/g, "\n");
  const normalizedEscapedNewlines = normalizedNewlines.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n");
  const expanded =
    filename === "identity" || filename === "certificate.pub"
      ? normalizedEscapedNewlines.replace(/\\n/g, "\n")
      : normalizedEscapedNewlines;
  return expanded.endsWith("\n") ? expanded : `${expanded}\n`;
}

function buildSshFailureMessage(stderr: string, exitCode?: number): string {
  const trimmed = stderr.trim();
  if (
    trimmed.includes("error in libcrypto") &&
    (trimmed.includes('Load key "') || trimmed.includes("Permission denied (publickey)"))
  ) {
    return `${trimmed}\nSSH sandbox failed to load the configured identity. The private key contents may be malformed (for example CRLF or escaped newlines). Prefer identityFile when possible.`;
  }
  return trimmed || (exitCode !== undefined ? `ssh exited with code ${exitCode}` : "ssh exited with a non-zero status");
}

export function shellEscape(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function buildRemoteCommand(argv: string[]): string {
  return argv.map((entry) => shellEscape(entry)).join(" ");
}

export function buildExecRemoteCommand(params: {
  command: string;
  workdir?: string;
  env: Record<string, string>;
}): string {
  const body = params.workdir ? `cd ${shellEscape(params.workdir)} && ${params.command}` : params.command;
  const argv =
    Object.keys(params.env).length > 0
      ? ["env", ...Object.entries(params.env).map(([key, value]) => `${key}=${value}`), "/bin/sh", "-c", body]
      : ["/bin/sh", "-c", body];
  return buildRemoteCommand(argv);
}

export function buildSshSandboxArgv(params: {
  session: SshSandboxSession;
  remoteCommand: string;
  tty?: boolean;
}): string[] {
  return [
    params.session.command,
    "-F",
    params.session.configPath,
    ...(params.tty
      ? ["-tt", "-o", "RequestTTY=force", "-o", "SetEnv=TERM=xterm-256color"]
      : ["-T", "-o", "RequestTTY=no"]),
    params.session.host,
    params.remoteCommand,
  ];
}

export async function createSshSandboxSessionFromConfigText(params: {
  configText: string;
  host?: string;
  command?: string;
}): Promise<SshSandboxSession> {
  const host = params.host?.trim() || parseSshConfigHost(params.configText);
  if (!host) {
    throw new Error("Failed to parse SSH config output.");
  }
  const configDir = await fs.mkdtemp(path.join(resolveSshTmpRoot(), "player-one-sandbox-ssh-"));
  const configPath = path.join(configDir, "config");
  await fs.writeFile(configPath, params.configText, { encoding: "utf8", mode: 0o600 });
  await fs.chmod(configPath, 0o600);
  return {
    command: params.command?.trim() || "ssh",
    configPath,
    host,
  };
}

export async function createSshSandboxSessionFromSettings(settings: SshSandboxSettings): Promise<SshSandboxSession> {
  const parsed = parseSshTarget(settings.target);
  if (!parsed) {
    throw new Error(`Invalid sandbox SSH target: ${settings.target}`);
  }

  const configDir = await fs.mkdtemp(path.join(resolveSshTmpRoot(), "player-one-sandbox-ssh-"));
  try {
    const materializedIdentity = settings.identityData
      ? await writeSecretMaterial(configDir, "identity", settings.identityData)
      : undefined;
    const materializedCertificate = settings.certificateData
      ? await writeSecretMaterial(configDir, "certificate.pub", settings.certificateData)
      : undefined;
    const materializedKnownHosts = settings.knownHostsData
      ? await writeSecretMaterial(configDir, "known_hosts", settings.knownHostsData)
      : undefined;
    const identityFile = materializedIdentity ?? resolveOptionalLocalPath(settings.identityFile);
    const certificateFile = materializedCertificate ?? resolveOptionalLocalPath(settings.certificateFile);
    const knownHostsFile = materializedKnownHosts ?? resolveOptionalLocalPath(settings.knownHostsFile);
    const hostAlias = "player-one-sandbox";
    const configPath = path.join(configDir, "config");
    const lines = [
      `Host ${hostAlias}`,
      `  HostName ${parsed.host}`,
      `  Port ${parsed.port}`,
      "  BatchMode yes",
      "  ConnectTimeout 5",
      "  ServerAliveInterval 15",
      "  ServerAliveCountMax 3",
      `  StrictHostKeyChecking ${settings.strictHostKeyChecking ? "yes" : "no"}`,
      `  UpdateHostKeys ${settings.updateHostKeys ? "yes" : "no"}`,
    ];
    if (parsed.user) {
      lines.push(`  User ${parsed.user}`);
    }
    if (knownHostsFile) {
      lines.push(`  UserKnownHostsFile ${knownHostsFile}`);
    } else if (!settings.strictHostKeyChecking) {
      lines.push("  UserKnownHostsFile /dev/null");
    }
    if (identityFile) {
      lines.push(`  IdentityFile ${identityFile}`);
    }
    if (certificateFile) {
      lines.push(`  CertificateFile ${certificateFile}`);
    }
    if (identityFile || certificateFile) {
      lines.push("  IdentitiesOnly yes");
    }
    await fs.writeFile(configPath, `${lines.join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.chmod(configPath, 0o600);
    return {
      command: settings.command.trim() || "ssh",
      configPath,
      host: hostAlias,
    };
  } catch (error) {
    await fs.rm(configDir, { recursive: true, force: true });
    throw error;
  }
}

export async function disposeSshSandboxSession(session: SshSandboxSession): Promise<void> {
  await fs.rm(path.dirname(session.configPath), { recursive: true, force: true });
}

export async function runSshSandboxCommand(params: RunSshSandboxCommandParams): Promise<SandboxBackendCommandResult> {
  const argv = buildSshSandboxArgv({
    session: params.session,
    remoteCommand: params.remoteCommand,
    tty: params.tty,
  });
  return await new Promise<SandboxBackendCommandResult>((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      signal: params.signal,
    });
    // Whatever runs as the sandbox's user can write to this session's output,
    // so what the gateway holds is capped and the command killed past the cap.
    const stdoutOutput = new BoundedOutput("stdout", params.maxStdoutBytes ?? SANDBOX_DEFAULT_MAX_STDOUT_BYTES);
    const stderrOutput = new BoundedOutput("stderr", params.maxStderrBytes ?? SANDBOX_DEFAULT_MAX_STDERR_BYTES);
    let overflowed = false;
    const collect = (output: BoundedOutput) => (chunk: Buffer) => {
      if (overflowed || output.push(chunk)) {
        return;
      }
      // Reject now: anything else still holding the pipes must not keep the call open.
      overflowed = true;
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      reject(output.limitError());
    };

    child.stdout.on("data", collect(stdoutOutput));
    child.stderr.on("data", collect(stderrOutput));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (overflowed) {
        return;
      }
      const stdout = stdoutOutput.buffer();
      const stderr = stderrOutput.buffer();
      // A client killed by a signal did not succeed, and its output may be cut short.
      const exitCode = code ?? 128 + (signal ? (os.constants.signals[signal] ?? 0) : 0);
      if (exitCode !== 0 && !params.allowFailure) {
        reject(
          Object.assign(new Error(buildSshFailureMessage(stderr.toString("utf8"), exitCode)), {
            code: exitCode,
            stdout,
            stderr,
          }),
        );
        return;
      }
      resolve({ stdout, stderr, code: exitCode });
    });

    if (params.stdin !== undefined) {
      child.stdin.end(params.stdin);
      return;
    }
    child.stdin.end();
  });
}

/**
 * A tar `--exclude` pattern matching `name` in any letter case, as one path
 * component at any depth: GNU tar matches exclusion patterns against each
 * member's name components, unanchored, with shell wildcards. Every letter
 * becomes a two-letter class and every other character is escaped, so no part
 * of a name can widen the pattern beyond it.
 */
export function caseInsensitiveTarExclude(name: string): string {
  const pattern = Array.from(name, (char) => {
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    return lower !== upper ? `[${lower}${upper}]` : `\\${char}`;
  }).join("");
  return `--exclude=${pattern}`;
}

/** The local `tar` argv that streams `localDir` up, leaving out the named files. */
export function buildUploadTarArgs(localDir: string, excludeNames: readonly string[] = []): string[] {
  return ["-C", localDir, ...excludeNames.map(caseInsensitiveTarExclude), "-cf", "-", "."];
}

/** How much of the jail's own output an upload keeps, for its error message. */
const UPLOAD_OUTPUT_KEPT_BYTES = 64 * 1024;

export async function uploadDirectoryToSshTarget(params: {
  session: SshSandboxSession;
  localDir: string;
  remoteDir: string;
  signal?: AbortSignal;
  /** File names never sent into the jail, matched in any case at any depth. */
  excludeNames?: readonly string[];
}): Promise<void> {
  const remoteCommand = buildRemoteCommand([
    "/bin/sh",
    "-c",
    'mkdir -p -- "$1" && tar -xf - -C "$1"',
    "player-one-sandbox-upload",
    params.remoteDir,
  ]);
  const sshArgv = buildSshSandboxArgv({
    session: params.session,
    remoteCommand,
  });
  await new Promise<void>((resolve, reject) => {
    const tar = spawn("tar", buildUploadTarArgs(params.localDir, params.excludeNames), {
      stdio: ["ignore", "pipe", "pipe"],
      signal: params.signal,
    });
    const ssh = spawn(sshArgv[0], sshArgv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      signal: params.signal,
    });
    const tarStderr: Buffer[] = [];
    const sshStdout = new BoundedOutput("stdout", UPLOAD_OUTPUT_KEPT_BYTES);
    const sshStderr = new BoundedOutput("stderr", UPLOAD_OUTPUT_KEPT_BYTES);
    let tarClosed = false;
    let sshClosed = false;
    let tarCode = 0;
    let sshCode = 0;

    tar.stderr.on("data", (chunk) => tarStderr.push(Buffer.from(chunk)));
    // The jail's side of an upload has nothing to say but an error: keep a
    // bounded head of each stream and drop the rest, whatever it prints.
    ssh.stdout.on("data", (chunk: Buffer) => void sshStdout.push(chunk));
    ssh.stderr.on("data", (chunk: Buffer) => void sshStderr.push(chunk));

    const fail = (error: unknown) => {
      tar.kill("SIGKILL");
      ssh.kill("SIGKILL");
      reject(error);
    };

    tar.on("error", fail);
    ssh.on("error", fail);
    tar.stdout.pipe(ssh.stdin);

    tar.on("close", (code) => {
      tarClosed = true;
      tarCode = code ?? 0;
      maybeResolve();
    });
    ssh.on("close", (code) => {
      sshClosed = true;
      sshCode = code ?? 0;
      maybeResolve();
    });

    function maybeResolve() {
      if (!tarClosed || !sshClosed) {
        return;
      }
      if (tarCode !== 0) {
        reject(new Error(Buffer.concat(tarStderr).toString("utf8").trim() || `tar exited with code ${tarCode}`));
        return;
      }
      if (sshCode !== 0) {
        reject(new Error(sshStderr.buffer().toString("utf8").trim() || `ssh exited with code ${sshCode}`));
        return;
      }
      resolve();
    }
  });
}

function parseSshConfigHost(configText: string): string | null {
  const hostMatch = configText.match(/^\s*Host\s+(\S+)/m);
  return hostMatch?.[1]?.trim() || null;
}

function resolveSshTmpRoot(): string {
  return path.resolve(resolvePreferredPlayerOneTmpDir() ?? os.tmpdir());
}

function resolveOptionalLocalPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? resolveUserPath(trimmed) : undefined;
}

async function writeSecretMaterial(dir: string, filename: string, contents: string): Promise<string> {
  const pathname = path.join(dir, filename);
  await fs.writeFile(pathname, normalizeInlineSshMaterial(contents, filename), {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.chmod(pathname, 0o600);
  return pathname;
}
