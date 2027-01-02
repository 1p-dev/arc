import fs from "node:fs";
import path from "node:path";
import { relativeWithin } from "../../canon/paths.js";
import type { SandboxBackendCommandResult } from "./backend.js";
import { runDockerSandboxShellCommand } from "./docker-backend.js";
import {
  buildPinnedMkdirpPlan,
  buildPinnedRemovePlan,
  buildPinnedRenamePlan,
  buildPinnedWritePlan,
} from "./fs-bridge-mutation-helper.js";
import { SandboxFsPathGuard } from "./fs-bridge-path-safety.js";
import { buildStatPlan, type SandboxFsCommandPlan } from "./fs-bridge-shell-command-plans.js";
import { buildSandboxFsMounts, resolveSandboxFsPathWithMounts, type SandboxResolvedFsPath } from "./fs-paths.js";
import { resolveSandboxHostPathViaExistingAncestor } from "./host-paths.js";
import { listRegularFilesUnderHostPath } from "./list-workspace-files.js";
import type { SandboxContext, SandboxWorkspaceAccess } from "./types.js";

type RunCommandOptions = {
  args?: string[];
  stdin?: Buffer | string;
  allowFailure?: boolean;
  signal?: AbortSignal;
};

export type SandboxResolvedPath = {
  hostPath?: string;
  relativePath: string;
  containerPath: string;
};

/**
 * A bridge's refusal of a path that leads out of the sandbox's mounts. Typed,
 * so a guard can tell "this path escapes, and the operation will say so" from
 * "the bridge could not answer" (`hidden-paths-bridge.ts` fails closed on the
 * second). The message keeps the words every caller already matches.
 */
export class SandboxPathEscapeError extends Error {
  readonly code = "sandbox_path_escape";
  constructor(message: string) {
    super(message);
    this.name = "SandboxPathEscapeError";
  }
}

export type SandboxFsStat = {
  type: "file" | "directory" | "other";
  size: number;
  mtimeMs: number;
};

/**
 * Directory-level pruning rules passed to `listFiles` so excluded subtrees are
 * skipped before descending and do not consume `maxFiles`. Every path is a
 * normalized POSIX path relative to the listed `dir` (empty string `""` for
 * `dir` itself), matched case-insensitively.
 */
export type SandboxListPrune = {
  /** Subdirectories (relative to `dir`) to skip completely (files and subfolders). */
  skipDirs?: readonly string[];
  /**
   * Parent directories (relative to `dir`, or `""` for `dir` itself) where only
   * `keepChild` is kept and every other child directory or direct file is
   * skipped. When `keepChild` is omitted, every child is skipped.
   */
  keepOnlyChildIn?: ReadonlyArray<{ dir: string; keepChild?: string }>;
  /**
   * Trailing directory segment sequence matched at any depth where only
   * `keepChild` is kept and every other child directory or direct file is
   * skipped.
   */
  keepOnlyChildAt?: ReadonlyArray<{ segments: readonly string[]; keepChild?: string }>;
};

export type SandboxFsBridge = {
  /**
   * True when the read ops honour `noFollow`: given a path a caller already
   * resolved (`canonicalPath`), they read exactly it, refusing any symlink on
   * the way, so a link swapped in after the caller judged the path fails the
   * read instead of redirecting it. A backend without it reads as it always
   * has. See `hidden-paths-bridge.ts`.
   */
  readonly readsWithoutFollowing?: boolean;
  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath;
  readFile(params: { filePath: string; cwd?: string; noFollow?: boolean; signal?: AbortSignal }): Promise<Buffer>;
  /** Read a bounded byte range without materialising the whole file. */
  readFileRange?(params: {
    filePath: string;
    cwd?: string;
    offset: number;
    length: number;
    noFollow?: boolean;
    signal?: AbortSignal;
  }): Promise<Buffer>;
  writeFile(params: {
    filePath: string;
    cwd?: string;
    data: Buffer | string;
    encoding?: BufferEncoding;
    mkdir?: boolean;
    signal?: AbortSignal;
  }): Promise<void>;
  mkdirp(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<void>;
  remove(params: {
    filePath: string;
    cwd?: string;
    recursive?: boolean;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<void>;
  rename(params: { from: string; to: string; cwd?: string; signal?: AbortSignal }): Promise<void>;
  stat(params: {
    filePath: string;
    cwd?: string;
    noFollow?: boolean;
    signal?: AbortSignal;
  }): Promise<SandboxFsStat | null>;
  /**
   * List regular files under `dir` (default: the workspace root), returned as
   * paths relative to `dir` (posix, no leading `./`), capped at `maxFiles`.
   * Excludes symlinks (so the walk cannot escape the tree) and .git/node_modules.
   * OPTIONAL: a backend that cannot enumerate returns undefined here and callers
   * (e.g. sandbox_search) degrade gracefully. Each returned path is still meant to
   * be read via readFile, which re-validates the sandbox boundary per file.
   */
  listFiles?(params: {
    dir?: string;
    cwd?: string;
    maxFiles: number;
    noFollow?: boolean;
    prune?: SandboxListPrune;
    signal?: AbortSignal;
  }): Promise<string[]>;
  /**
   * The container path `filePath` really names: every symlink on the way
   * resolved, a missing tail kept as named. Throws when the target escapes the
   * sandbox's mounts, as the operations themselves do, with a
   * `SandboxPathEscapeError`; any other throw means it could not answer.
   * OPTIONAL: a guard that hides paths (`hidden-paths-bridge.ts`) judges this
   * spelling too when the backend offers it, so a symlink cannot lead past it.
   */
  canonicalPath?(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<string>;
};

export function createSandboxFsBridge(params: { sandbox: SandboxContext }): SandboxFsBridge {
  return new SandboxFsBridgeImpl(params.sandbox);
}

class SandboxFsBridgeImpl implements SandboxFsBridge {
  private readonly sandbox: SandboxContext;
  private readonly mounts: ReturnType<typeof buildSandboxFsMounts>;
  private readonly pathGuard: SandboxFsPathGuard;

  constructor(sandbox: SandboxContext) {
    this.sandbox = sandbox;
    this.mounts = buildSandboxFsMounts(sandbox);
    const mountsByContainer = [...this.mounts].toSorted((a, b) => b.containerRoot.length - a.containerRoot.length);
    this.pathGuard = new SandboxFsPathGuard({
      mountsByContainer,
      runCommand: (script, options) => this.runCommand(script, options),
    });
  }

  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath {
    const target = this.resolveResolvedPath(params);
    return {
      hostPath: target.hostPath,
      relativePath: target.relativePath,
      containerPath: target.containerPath,
    };
  }

  async readFile(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<Buffer> {
    const target = this.resolveResolvedPath(params);
    return this.readPinnedFile(target);
  }

  async readFileRange(params: {
    filePath: string;
    cwd?: string;
    offset: number;
    length: number;
    signal?: AbortSignal;
  }): Promise<Buffer> {
    if (
      !Number.isSafeInteger(params.offset) ||
      params.offset < 0 ||
      !Number.isSafeInteger(params.length) ||
      params.length < 0
    ) {
      throw new Error("invalid_file_range");
    }
    params.signal?.throwIfAborted();
    const target = this.resolveResolvedPath(params);
    const opened = await this.pathGuard.openReadableFile(target);
    try {
      const stat = fs.fstatSync(opened.fd);
      const count = Math.max(0, Math.min(params.length, stat.size - params.offset));
      if (count === 0) {
        return Buffer.alloc(0);
      }
      const buffer = Buffer.allocUnsafe(count);
      const bytesRead = fs.readSync(opened.fd, buffer, 0, count, params.offset);
      return bytesRead === count ? buffer : buffer.subarray(0, bytesRead);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  async writeFile(params: {
    filePath: string;
    cwd?: string;
    data: Buffer | string;
    encoding?: BufferEncoding;
    mkdir?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, "write files");
    const writeCheck = {
      target,
      options: { action: "write files", requireWritable: true } as const,
    };
    await this.pathGuard.assertPathSafety(target, writeCheck.options);
    const buffer = Buffer.isBuffer(params.data) ? params.data : Buffer.from(params.data, params.encoding ?? "utf8");
    const pinnedWriteTarget = await this.pathGuard.resolveAnchoredPinnedEntry(target, "write files");
    await this.runCheckedCommand({
      ...buildPinnedWritePlan({
        check: writeCheck,
        pinned: pinnedWriteTarget,
        mkdir: params.mkdir !== false,
      }),
      stdin: buffer,
      signal: params.signal,
    });
  }

  async mkdirp(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<void> {
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, "create directories");
    const mkdirCheck = {
      target,
      options: {
        action: "create directories",
        requireWritable: true,
        allowedType: "directory",
      } as const,
    };
    await this.runCheckedCommand({
      ...buildPinnedMkdirpPlan({
        check: mkdirCheck,
        pinned: this.pathGuard.resolvePinnedDirectoryEntry(target, "create directories"),
      }),
      signal: params.signal,
    });
  }

  async remove(params: {
    filePath: string;
    cwd?: string;
    recursive?: boolean;
    force?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    const target = this.resolveResolvedPath(params);
    this.ensureWriteAccess(target, "remove files");
    const removeCheck = {
      target,
      options: {
        action: "remove files",
        requireWritable: true,
      } as const,
    };
    await this.runCheckedCommand({
      ...buildPinnedRemovePlan({
        check: removeCheck,
        pinned: this.pathGuard.resolvePinnedEntry(target, "remove files"),
        recursive: params.recursive,
        force: params.force,
      }),
      signal: params.signal,
    });
  }

  async rename(params: { from: string; to: string; cwd?: string; signal?: AbortSignal }): Promise<void> {
    const from = this.resolveResolvedPath({ filePath: params.from, cwd: params.cwd });
    const to = this.resolveResolvedPath({ filePath: params.to, cwd: params.cwd });
    this.ensureWriteAccess(from, "rename files");
    this.ensureWriteAccess(to, "rename files");
    const fromCheck = {
      target: from,
      options: {
        action: "rename files",
        requireWritable: true,
      } as const,
    };
    const toCheck = {
      target: to,
      options: {
        action: "rename files",
        requireWritable: true,
      } as const,
    };
    await this.runCheckedCommand({
      ...buildPinnedRenamePlan({
        fromCheck,
        toCheck,
        from: this.pathGuard.resolvePinnedEntry(from, "rename files"),
        to: this.pathGuard.resolvePinnedEntry(to, "rename files"),
      }),
      signal: params.signal,
    });
  }

  async stat(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<SandboxFsStat | null> {
    const target = this.resolveResolvedPath(params);
    const anchoredTarget = await this.pathGuard.resolveAnchoredSandboxEntry(target, "stat files");
    const result = await this.runPlannedCommand(buildStatPlan(target, anchoredTarget), params.signal);
    if (result.code !== 0) {
      const stderr = result.stderr.toString("utf8");
      if (stderr.includes("No such file or directory")) {
        return null;
      }
      const message = stderr.trim() || `stat failed with code ${result.code}`;
      throw new Error(`stat failed for ${target.containerPath}: ${message}`);
    }
    const text = result.stdout.toString("utf8").trim();
    const [typeRaw, sizeRaw, mtimeRaw] = text.split("|");
    const size = Number.parseInt(sizeRaw ?? "0", 10);
    const mtime = Number.parseInt(mtimeRaw ?? "0", 10) * 1000;
    return {
      type: coerceStatType(typeRaw),
      size: Number.isFinite(size) ? size : 0,
      mtimeMs: Number.isFinite(mtime) ? mtime : 0,
    };
  }

  async canonicalPath(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<string> {
    const target = this.resolveResolvedPath(params);
    const canonicalHost = resolveSandboxHostPathViaExistingAncestor(target.hostPath);
    const ordered = [...this.mounts].toSorted((a, b) => b.hostRoot.length - a.hostRoot.length);
    for (const mount of ordered) {
      const rel = relativeWithin(resolveSandboxHostPathViaExistingAncestor(mount.hostRoot), canonicalHost, {
        realpath: false,
      });
      if (rel !== null) {
        return rel ? path.posix.join(mount.containerRoot, rel.split(path.sep).join("/")) : mount.containerRoot;
      }
    }
    throw new SandboxPathEscapeError(`Sandbox path escapes allowed mounts; cannot resolve: ${target.containerPath}`);
  }

  async listFiles(params: {
    dir?: string;
    cwd?: string;
    maxFiles: number;
    prune?: SandboxListPrune;
    signal?: AbortSignal;
  }): Promise<string[]> {
    // The Docker bridge resolves to a host mirror path (the same one readFile uses
    // to avoid Docker exec). Enumerate that directly with a symlink-skipping node
    // walk: root-correct (no parent-anchoring that breaks on the mount root) and
    // symlink-safe (lstat, never follows out of the tree). Each hit is still read
    // back through the guarded readFile.
    const target = this.resolveResolvedPath({ filePath: params.dir ?? ".", cwd: params.cwd });
    if (!target.hostPath) {
      return [];
    }
    return listRegularFilesUnderHostPath(target.hostPath, params.maxFiles, params.prune);
  }

  private async runCommand(script: string, options: RunCommandOptions = {}): Promise<SandboxBackendCommandResult> {
    const backend = this.sandbox.backend;
    if (backend) {
      return await backend.runShellCommand({
        script,
        args: options.args,
        stdin: options.stdin,
        allowFailure: options.allowFailure,
        signal: options.signal,
      });
    }
    return await runDockerSandboxShellCommand({
      containerName: this.sandbox.containerName,
      script,
      args: options.args,
      stdin: options.stdin,
      allowFailure: options.allowFailure,
      signal: options.signal,
    });
  }

  private async readPinnedFile(target: SandboxResolvedFsPath): Promise<Buffer> {
    const opened = await this.pathGuard.openReadableFile(target);
    try {
      return fs.readFileSync(opened.fd);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  private async runCheckedCommand(
    plan: SandboxFsCommandPlan & { stdin?: Buffer | string; signal?: AbortSignal },
  ): Promise<SandboxBackendCommandResult> {
    await this.pathGuard.assertPathChecks(plan.checks);
    if (plan.recheckBeforeCommand) {
      await this.pathGuard.assertPathChecks(plan.checks);
    }
    return await this.runCommand(plan.script, {
      args: plan.args,
      stdin: plan.stdin,
      allowFailure: plan.allowFailure,
      signal: plan.signal,
    });
  }

  private async runPlannedCommand(
    plan: SandboxFsCommandPlan,
    signal?: AbortSignal,
  ): Promise<SandboxBackendCommandResult> {
    return await this.runCheckedCommand({ ...plan, signal });
  }

  private ensureWriteAccess(target: SandboxResolvedFsPath, action: string) {
    if (!allowsWrites(this.sandbox.workspaceAccess) || !target.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private resolveResolvedPath(params: { filePath: string; cwd?: string }): SandboxResolvedFsPath {
    return resolveSandboxFsPathWithMounts({
      filePath: params.filePath,
      cwd: params.cwd ?? this.sandbox.workspaceDir,
      defaultWorkspaceRoot: this.sandbox.workspaceDir,
      defaultContainerRoot: this.sandbox.containerWorkdir,
      mounts: this.mounts,
    });
  }
}

function allowsWrites(access: SandboxWorkspaceAccess): boolean {
  return access === "rw";
}

/**
 * Parse `find . -type f` stdout (one `./rel` path per line) into workspace-root
 * relative posix paths (leading `./` stripped, blank lines dropped). Shared by
 * every bridge impl that lists via a `find` command.
 */
export function parseListedFilePaths(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.replace(/\r$/, "");
    if (!trimmed) {
      continue;
    }
    const rel = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
    if (rel && rel !== "." && rel !== "..") {
      out.push(rel);
    }
  }
  return out;
}

function coerceStatType(typeRaw?: string): "file" | "directory" | "other" {
  if (!typeRaw) {
    return "other";
  }
  const normalized = typeRaw.trim().toLowerCase();
  if (normalized.includes("directory")) {
    return "directory";
  }
  if (normalized.includes("file")) {
    return "file";
  }
  return "other";
}
