import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_WRITE_ONLY_WORKSPACE_FILES,
  isAgentWriteOnlyWorkspaceFile,
} from "../../canon/agent-write-only-workspace-files.js";
import type {
  CreateSandboxBackendParams,
  SandboxBackendCommandParams,
  SandboxBackendCommandResult,
  SandboxBackendHandle,
  SandboxBackendManager,
} from "./backend.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { createRemoteShellSandboxFsBridge, type RemoteShellSandboxHandle } from "./remote-fs-bridge.js";
import { sanitizeSandboxContainerEnv } from "./sanitize-env-vars.js";
import {
  buildExecRemoteCommand,
  buildRemoteCommand,
  buildSshSandboxArgv,
  createSshSandboxSessionFromSettings,
  disposeSshSandboxSession,
  runSshSandboxCommand,
  uploadDirectoryToSshTarget,
  type SshSandboxSession,
} from "./ssh.js";

type PendingExec = {
  sshSession: SshSandboxSession;
};

type ResolvedSshRuntimePaths = {
  runtimeId: string;
  runtimeRootDir: string;
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
};

export const sshSandboxBackendManager: SandboxBackendManager = {
  async describeRuntime({ entry, config, agentId }) {
    const cfg = resolveSandboxConfigForAgent(config, agentId);
    if (cfg.backend !== "ssh" || !cfg.ssh.target) {
      return {
        running: false,
        actualConfigLabel: cfg.ssh.target,
        configLabelMatch: false,
      };
    }
    const runtimePaths = resolveSshRuntimePaths(cfg.ssh.workspaceRoot, entry.sessionKey);
    const session = await createSshSandboxSessionFromSettings({
      ...cfg.ssh,
      target: cfg.ssh.target,
    });
    try {
      const result = await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          'if [ -d "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
          "player-one-sandbox-check",
          runtimePaths.runtimeRootDir,
        ]),
      });
      return {
        running: result.stdout.toString("utf8").trim() === "1",
        actualConfigLabel: cfg.ssh.target,
        configLabelMatch: entry.image === cfg.ssh.target,
      };
    } finally {
      await disposeSshSandboxSession(session);
    }
  },
  async removeRuntime({ entry, config, agentId }) {
    const cfg = resolveSandboxConfigForAgent(config, agentId);
    if (cfg.backend !== "ssh" || !cfg.ssh.target) {
      return;
    }
    const runtimePaths = resolveSshRuntimePaths(cfg.ssh.workspaceRoot, entry.sessionKey);
    const session = await createSshSandboxSessionFromSettings({
      ...cfg.ssh,
      target: cfg.ssh.target,
    });
    try {
      await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          'rm -rf -- "$1"',
          "player-one-sandbox-remove",
          runtimePaths.runtimeRootDir,
        ]),
        allowFailure: true,
      });
    } finally {
      await disposeSshSandboxSession(session);
    }
  },
};

export async function createSshSandboxBackend(params: CreateSandboxBackendParams): Promise<SandboxBackendHandle> {
  if ((params.cfg.docker.binds?.length ?? 0) > 0) {
    throw new Error("SSH sandbox backend does not support sandbox.docker.binds.");
  }
  const target = params.cfg.ssh.target;
  if (!target) {
    throw new Error('Sandbox backend "ssh" requires agents.defaults.sandbox.ssh.target.');
  }

  const runtimePaths = resolveSshRuntimePaths(params.cfg.ssh.workspaceRoot, params.scopeKey);
  const impl = new SshSandboxBackendImpl({
    createParams: params,
    target,
    runtimePaths,
  });
  return impl.asHandle();
}

class SshSandboxBackendImpl {
  private ensurePromise: Promise<void> | null = null;

  constructor(
    private readonly params: {
      createParams: CreateSandboxBackendParams;
      target: string;
      runtimePaths: ResolvedSshRuntimePaths;
    },
  ) {}

  asHandle(): SandboxBackendHandle & RemoteShellSandboxHandle {
    return {
      id: "ssh",
      runtimeId: this.params.runtimePaths.runtimeId,
      runtimeLabel: this.params.runtimePaths.runtimeId,
      workdir: this.params.runtimePaths.remoteWorkspaceDir,
      env: this.params.createParams.cfg.docker.env
        ? sanitizeSandboxContainerEnv(this.params.createParams.cfg.docker.env).allowed
        : undefined,
      configLabel: this.params.target,
      configLabelKind: "Target",
      remoteWorkspaceDir: this.params.runtimePaths.remoteWorkspaceDir,
      remoteAgentWorkspaceDir: this.params.runtimePaths.remoteAgentWorkspaceDir,
      buildExecSpec: async ({ command, workdir, env, usePty }) => {
        await this.ensureRuntime();
        const sshSession = await this.createSession();
        const remoteCommand = buildExecRemoteCommand({
          command,
          workdir: workdir ?? this.params.runtimePaths.remoteWorkspaceDir,
          env,
        });
        return {
          argv: buildSshSandboxArgv({
            session: sshSession,
            remoteCommand,
            tty: usePty,
          }),
          env: process.env,
          stdinMode: "pipe-open",
          finalizeToken: { sshSession } satisfies PendingExec,
        };
      },
      finalizeExec: async ({ token }) => {
        const sshSession = (token as PendingExec | undefined)?.sshSession;
        if (sshSession) {
          await disposeSshSandboxSession(sshSession);
        }
      },
      runShellCommand: async (command) => await this.runRemoteShellScript(command),
      createFsBridge: ({ sandbox }) =>
        createRemoteShellSandboxFsBridge({
          sandbox,
          runtime: this.asHandle(),
        }),
      runRemoteShellScript: async (command) => await this.runRemoteShellScript(command),
    };
  }

  private async createSession(): Promise<SshSandboxSession> {
    return await createSshSandboxSessionFromSettings({
      ...this.params.createParams.cfg.ssh,
      target: this.params.target,
    });
  }

  private async ensureRuntime(): Promise<void> {
    if (this.ensurePromise) {
      return await this.ensurePromise;
    }
    this.ensurePromise = this.ensureRuntimeInner();
    try {
      await this.ensurePromise;
    } catch (error) {
      this.ensurePromise = null;
      throw error;
    }
  }

  /** The local directories mirrored into the jail, with their remote homes. */
  private syncedDirs(): Array<{ label: string; localDir: string; remoteDir: string }> {
    const dirs = [
      {
        label: "workspace",
        localDir: this.params.createParams.workspaceDir,
        remoteDir: this.params.runtimePaths.remoteWorkspaceDir,
      },
    ];
    if (
      this.params.createParams.cfg.workspaceAccess !== "none" &&
      path.resolve(this.params.createParams.agentWorkspaceDir) !== path.resolve(this.params.createParams.workspaceDir)
    ) {
      dirs.push({
        label: "agent",
        localDir: this.params.createParams.agentWorkspaceDir,
        remoteDir: this.params.runtimePaths.remoteAgentWorkspaceDir,
      });
    }
    return dirs;
  }

  private async ensureRuntimeInner(): Promise<void> {
    const session = await this.createSession();
    const syncedDirs = this.syncedDirs();
    const markerPath = path.posix.join(this.params.runtimePaths.runtimeRootDir, CONTENT_SIGNATURE_FILE);
    try {
      const signature = await computeLocalContentSignature(syncedDirs);
      const exists = await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          'if [ -d "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
          "player-one-sandbox-check",
          this.params.runtimePaths.runtimeRootDir,
        ]),
      });
      if (exists.stdout.toString("utf8").trim() === "1") {
        // The runtime dir exists -- but a jail copy uploaded only once
        // would never carry host-side edits (KNOWLEDGE/, ROLE.md) made after
        // the first upload to the jailed agent's read/search. Compare the content signature recorded at
        // the last upload and re-sync when the host content changed. A
        // missing/unreadable marker (pre-marker runtimes) counts as stale, so
        // existing jails self-heal on their next session.
        const marker = await runSshSandboxCommand({
          session,
          remoteCommand: buildRemoteCommand([
            "/bin/sh",
            "-c",
            'cat -- "$1" 2>/dev/null || true',
            "player-one-sandbox-sig-read",
            markerPath,
          ]),
          allowFailure: true,
          // A sha256 in hex; the jail's user can write the marker.
          maxStdoutBytes: 4096,
        }).catch(() => ({ stdout: Buffer.alloc(0) }));
        if (marker.stdout.toString("utf8").trim() === signature) {
          return;
        }
      }
      for (const dir of syncedDirs) {
        await this.replaceRemoteDirectoryFromLocal(session, dir.localDir, dir.remoteDir);
      }
      // Record what was uploaded. Best-effort: a failed write only means one
      // spurious re-sync next session, never a broken runtime.
      await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          'printf %s "$2" > "$1"',
          "player-one-sandbox-sig-write",
          markerPath,
          signature,
        ]),
        allowFailure: true,
      });
    } finally {
      await disposeSshSandboxSession(session);
    }
  }

  private async replaceRemoteDirectoryFromLocal(
    session: SshSandboxSession,
    localDir: string,
    remoteDir: string,
  ): Promise<void> {
    await runSshSandboxCommand({
      session,
      remoteCommand: buildRemoteCommand([
        "/bin/sh",
        "-c",
        'mkdir -p -- "$1" && find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +',
        "player-one-sandbox-clear",
        remoteDir,
      ]),
    });
    // The agent-write-only files never travel into the jail: the jail has no
    // business with them, and an append used to re-upload the whole jail.
    await uploadDirectoryToSshTarget({
      session,
      localDir,
      remoteDir,
      excludeNames: AGENT_WRITE_ONLY_WORKSPACE_FILES,
    });
  }

  async runRemoteShellScript(params: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult> {
    await this.ensureRuntime();
    const session = await this.createSession();
    try {
      return await runSshSandboxCommand({
        session,
        remoteCommand: buildRemoteCommand([
          "/bin/sh",
          "-c",
          params.script,
          "player-one-sandbox-fs",
          ...(params.args ?? []),
        ]),
        stdin: params.stdin,
        allowFailure: params.allowFailure,
        signal: params.signal,
        maxStdoutBytes: params.maxStdoutBytes,
        maxStderrBytes: params.maxStderrBytes,
      });
    } finally {
      await disposeSshSandboxSession(session);
    }
  }
}

/** Marker file inside the runtime root recording the content signature of the
 *  last upload. The jailed user can write to it, but that only ever forces an
 *  extra re-sync or keeps content stale at the level the agent already saw --
 *  data still only flows host -> jail. */
const CONTENT_SIGNATURE_FILE = ".player-one-content-signature";

/**
 * Cheap change detector for the mirrored local directories: sha256 over the
 * sorted (path, size, mtime) list of every regular file. Metadata only -- no
 * file contents are read, so it stays fast on every session start. Symlinks
 * are skipped (the uploader does not follow them); a missing local dir simply
 * contributes nothing. mtime churn can only cause an extra re-sync, never a
 * stale jail. The agent-write-only files are left out, as the upload leaves
 * them out: a change to one is not a change to anything the jail holds.
 */
export async function computeLocalContentSignature(dirs: Array<{ label: string; localDir: string }>): Promise<string> {
  const entries: string[] = [];
  const walk = async (root: string, dir: string, label: string): Promise<void> => {
    let listing;
    try {
      listing = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of listing) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(root, abs, label);
      } else if (entry.isFile()) {
        if (isAgentWriteOnlyWorkspaceFile(entry.name)) {
          continue;
        }
        try {
          const st = await stat(abs);
          const rel = path.relative(root, abs).split(path.sep).join("/");
          entries.push(`${label}/${rel}|${st.size}|${Math.floor(st.mtimeMs)}`);
        } catch {
          // File vanished mid-walk -- treat as absent.
        }
      }
    }
  };
  for (const dir of dirs) {
    await walk(dir.localDir, dir.localDir, dir.label);
  }
  entries.sort();
  return createHash("sha256").update(entries.join("\n")).digest("hex");
}

function resolveSshRuntimePaths(workspaceRoot: string, scopeKey: string): ResolvedSshRuntimePaths {
  const runtimeId = buildSshSandboxRuntimeId(scopeKey);
  const runtimeRootDir = path.posix.join(workspaceRoot, runtimeId);
  return {
    runtimeId,
    runtimeRootDir,
    remoteWorkspaceDir: path.posix.join(runtimeRootDir, "workspace"),
    remoteAgentWorkspaceDir: path.posix.join(runtimeRootDir, "agent"),
  };
}

function buildSshSandboxRuntimeId(scopeKey: string): string {
  const trimmed = scopeKey.trim() || "session";
  const safe = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const hash = Array.from(trimmed).reduce((acc, char) => ((acc * 33) ^ char.charCodeAt(0)) >>> 0, 5381);
  return `player-one-ssh-${safe || "session"}-${hash.toString(16).slice(0, 8)}`;
}
