import path from "node:path";
import { isPathInside } from "../../infra/path-guards.js";
import type { SandboxBackendCommandParams, SandboxBackendCommandResult } from "./backend.js";
import { isSandboxOutputLimitError, SANDBOX_DEFAULT_MAX_STDOUT_BYTES } from "./bounded-output.js";
import { SANDBOX_PINNED_MUTATION_SCRIPT } from "./fs-bridge-mutation-helper.js";
import { SANDBOX_PINNED_READ_SCRIPT } from "./fs-bridge-pinned-read.js";
import {
  parseListedFilePaths,
  SandboxPathEscapeError,
  type SandboxFsBridge,
  type SandboxFsStat,
  type SandboxListPrune,
  type SandboxResolvedPath,
} from "./fs-bridge.js";
import { isPathInsideContainerRoot, normalizeContainerPath as normalizeSandboxContainerPath } from "./path-utils.js";
import type { SandboxContext } from "./types.js";

type ResolvedRemotePath = SandboxResolvedPath & {
  writable: boolean;
  mountRootPath: string;
  source: "workspace" | "agent";
};

type MountInfo = {
  containerRoot: string;
  writable: boolean;
  source: "workspace" | "agent";
};

export type RemoteShellSandboxHandle = {
  remoteWorkspaceDir: string;
  remoteAgentWorkspaceDir: string;
  runRemoteShellScript(params: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult>;
};

export function createRemoteShellSandboxFsBridge(params: {
  sandbox: SandboxContext;
  runtime: RemoteShellSandboxHandle;
}): SandboxFsBridge {
  return new RemoteShellSandboxFsBridge(params.sandbox, params.runtime);
}

class RemoteShellSandboxFsBridge implements SandboxFsBridge {
  /** `noFollow` reads walk the path with the pinned helper (`fs-bridge-pinned-read.ts`). */
  readonly readsWithoutFollowing = true;

  constructor(
    private readonly sandbox: SandboxContext,
    private readonly runtime: RemoteShellSandboxHandle,
  ) {}

  resolvePath(params: { filePath: string; cwd?: string }): SandboxResolvedPath {
    const target = this.resolveTarget(params);
    return {
      relativePath: target.relativePath,
      containerPath: target.containerPath,
    };
  }

  async readFile(params: {
    filePath: string;
    cwd?: string;
    noFollow?: boolean;
    signal?: AbortSignal;
  }): Promise<Buffer> {
    const target = this.resolveTarget(params);
    try {
      if (params.noFollow) {
        const pinned = this.pinnedTarget(target.containerPath);
        return (await this.runPinnedRead(["read", pinned.root, pinned.rel], params.signal)).stdout;
      }
      const canonical = await this.resolveCanonicalPath({
        containerPath: target.containerPath,
        action: "read files",
        signal: params.signal,
      });
      await this.assertNoHardlinkedFile({
        containerPath: canonical,
        action: "read files",
        signal: params.signal,
      });
      const result = await this.runRemoteScript({
        script: 'set -eu\ncat -- "$1"',
        args: [canonical],
        signal: params.signal,
      });
      return result.stdout;
    } catch (error) {
      // The channel's cap, met by a legitimate large file: say what to do instead.
      if (isSandboxOutputLimitError(error) && error.stream === "stdout") {
        throw new Error(fileTooLargeToReadWhole(params.filePath), { cause: error });
      }
      throw error;
    }
  }

  async readFileRange(params: {
    filePath: string;
    cwd?: string;
    offset: number;
    length: number;
    noFollow?: boolean;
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
    const target = this.resolveTarget(params);
    if (params.noFollow) {
      const pinned = this.pinnedTarget(target.containerPath);
      const args = ["read-range", pinned.root, pinned.rel, String(params.offset), String(params.length)];
      return (await this.runPinnedRead(args, params.signal)).stdout;
    }
    const canonical = await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      action: "read files",
      signal: params.signal,
    });
    await this.assertNoHardlinkedFile({
      containerPath: canonical,
      action: "read files",
      signal: params.signal,
    });
    if (params.length === 0) {
      return Buffer.alloc(0);
    }
    const result = await this.runRemoteScript({
      script: 'set -eu\ndd if="$1" bs=1 skip="$2" count="$3" status=none',
      args: [canonical, String(params.offset), String(params.length)],
      signal: params.signal,
      // Never above the default, whatever length a caller derived from the jail's own stat.
      maxStdoutBytes: Math.min(params.length, SANDBOX_DEFAULT_MAX_STDOUT_BYTES),
    });
    return result.stdout;
  }

  async writeFile(params: {
    filePath: string;
    cwd?: string;
    data: Buffer | string;
    encoding?: BufferEncoding;
    mkdir?: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "write files");
    const pinned = await this.resolvePinnedParent({
      containerPath: target.containerPath,
      action: "write files",
      requireWritable: true,
    });
    await this.assertNoHardlinkedFile({
      containerPath: target.containerPath,
      action: "write files",
      signal: params.signal,
    });
    const buffer = Buffer.isBuffer(params.data) ? params.data : Buffer.from(params.data, params.encoding ?? "utf8");
    await this.runMutation({
      args: [
        "write",
        pinned.mountRootPath,
        pinned.relativeParentPath,
        pinned.basename,
        params.mkdir !== false ? "1" : "0",
      ],
      stdin: buffer,
      signal: params.signal,
    });
  }

  async mkdirp(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<void> {
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "create directories");
    const relativePath = path.posix.relative(target.mountRootPath, target.containerPath);
    if (relativePath.startsWith("..") || path.posix.isAbsolute(relativePath)) {
      throw new SandboxPathEscapeError(
        `Sandbox path escapes allowed mounts; cannot create directories: ${target.containerPath}`,
      );
    }
    await this.runMutation({
      args: ["mkdirp", target.mountRootPath, relativePath === "." ? "" : relativePath],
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
    const target = this.resolveTarget(params);
    this.ensureWritable(target, "remove files");
    const exists = await this.remotePathExists(target.containerPath, params.signal);
    if (!exists) {
      if (params.force === false) {
        throw new Error(`Sandbox path not found; cannot remove files: ${target.containerPath}`);
      }
      return;
    }
    const pinned = await this.resolvePinnedParent({
      containerPath: target.containerPath,
      action: "remove files",
      requireWritable: true,
      allowFinalSymlinkForUnlink: true,
    });
    await this.runMutation({
      args: [
        "remove",
        pinned.mountRootPath,
        pinned.relativeParentPath,
        pinned.basename,
        params.recursive ? "1" : "0",
        params.force === false ? "0" : "1",
      ],
      signal: params.signal,
      allowFailure: params.force !== false,
    });
  }

  async rename(params: { from: string; to: string; cwd?: string; signal?: AbortSignal }): Promise<void> {
    const from = this.resolveTarget({ filePath: params.from, cwd: params.cwd });
    const to = this.resolveTarget({ filePath: params.to, cwd: params.cwd });
    this.ensureWritable(from, "rename files");
    this.ensureWritable(to, "rename files");
    const fromPinned = await this.resolvePinnedParent({
      containerPath: from.containerPath,
      action: "rename files",
      requireWritable: true,
      allowFinalSymlinkForUnlink: true,
    });
    const toPinned = await this.resolvePinnedParent({
      containerPath: to.containerPath,
      action: "rename files",
      requireWritable: true,
    });
    await this.runMutation({
      args: [
        "rename",
        fromPinned.mountRootPath,
        fromPinned.relativeParentPath,
        fromPinned.basename,
        toPinned.mountRootPath,
        toPinned.relativeParentPath,
        toPinned.basename,
        "1",
      ],
      signal: params.signal,
    });
  }

  async stat(params: {
    filePath: string;
    cwd?: string;
    noFollow?: boolean;
    signal?: AbortSignal;
  }): Promise<SandboxFsStat | null> {
    const target = this.resolveTarget(params);
    if (params.noFollow) {
      const pinned = this.pinnedTarget(target.containerPath);
      const output = (await this.runPinnedRead(["stat", pinned.root, pinned.rel], params.signal)).stdout
        .toString("utf8")
        .trim();
      return output === "missing" ? null : parseStatLine(output);
    }
    const exists = await this.remotePathExists(target.containerPath, params.signal);
    if (!exists) {
      return null;
    }
    const canonical = await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      action: "stat files",
      signal: params.signal,
    });
    await this.assertNoHardlinkedFile({
      containerPath: canonical,
      action: "stat files",
      signal: params.signal,
    });
    const result = await this.runRemoteScript({
      // Nanoseconds, so a same-size rewrite within one second still reads as a change
      // (summarise_file keys its converted Markdown on size and mtime).
      script: 'set -eu\nstat -c "%F|%s|%.9Y" -- "$1"',
      args: [canonical],
      signal: params.signal,
    });
    return parseStatLine(result.stdout.toString("utf8").trim());
  }

  async canonicalPath(params: { filePath: string; cwd?: string; signal?: AbortSignal }): Promise<string> {
    const target = this.resolveTarget(params);
    return await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      action: "resolve paths",
      signal: params.signal,
    });
  }

  async listFiles(params: {
    dir?: string;
    cwd?: string;
    maxFiles: number;
    noFollow?: boolean;
    prune?: SandboxListPrune;
    signal?: AbortSignal;
  }): Promise<string[]> {
    const target = this.resolveTarget({ filePath: params.dir ?? ".", cwd: params.cwd });
    if (params.noFollow) {
      const pinned = this.pinnedTarget(target.containerPath);
      const max = String(Math.max(0, Math.floor(params.maxFiles)));
      const args = ["list", pinned.root, pinned.rel, max];
      if (params.prune) {
        args.push(JSON.stringify(params.prune));
      }
      const result = await this.runPinnedRead(args, params.signal);
      return parseListedFilePaths(result.stdout.toString("utf8"));
    }
    const exists = await this.remotePathExists(target.containerPath, params.signal);
    if (!exists) {
      return [];
    }
    // Canonicalize + mount-check the walk root; each hit is re-validated by readFile.
    const canonical = await this.resolveCanonicalPath({
      containerPath: target.containerPath,
      action: "list files",
      signal: params.signal,
    });
    const result = await this.runRemoteScript({
      script:
        'set -eu\ncd -- "$1"\n' +
        'find . -type f ! -path "./.git/*" ! -path "./node_modules/*" 2>/dev/null | head -n "$2"',
      args: [canonical, String(Math.max(0, Math.floor(params.maxFiles)))],
      signal: params.signal,
      allowFailure: true,
    });
    return parseListedFilePaths(result.stdout.toString("utf8"));
  }

  /** The mount holding `containerPath` and the path within it, for the pinned helper; refused outside every mount. */
  private pinnedTarget(containerPath: string): { root: string; rel: string } {
    const normalized = normalizeContainerPath(containerPath);
    const mount = this.resolveMountByContainerPath(this.getMounts(), normalized);
    if (!mount) {
      throw new SandboxPathEscapeError(`Sandbox path escapes allowed mounts; cannot access: ${containerPath}`);
    }
    return { root: mount.containerRoot, rel: path.posix.relative(mount.containerRoot, normalized) || "." };
  }

  private async runPinnedRead(args: string[], signal?: AbortSignal) {
    return await this.runRemoteScript({ script: SANDBOX_PINNED_READ_SCRIPT, args, signal });
  }

  private getMounts(): MountInfo[] {
    const mounts: MountInfo[] = [
      {
        containerRoot: normalizeContainerPath(this.runtime.remoteWorkspaceDir),
        writable: this.sandbox.workspaceAccess === "rw",
        source: "workspace",
      },
    ];
    if (
      this.sandbox.workspaceAccess !== "none" &&
      path.resolve(this.sandbox.agentWorkspaceDir) !== path.resolve(this.sandbox.workspaceDir)
    ) {
      mounts.push({
        containerRoot: normalizeContainerPath(this.runtime.remoteAgentWorkspaceDir),
        writable: this.sandbox.workspaceAccess === "rw",
        source: "agent",
      });
    }
    return mounts;
  }

  private resolveTarget(params: { filePath: string; cwd?: string }): ResolvedRemotePath {
    const workspaceRoot = path.resolve(this.sandbox.workspaceDir);
    const agentRoot = path.resolve(this.sandbox.agentWorkspaceDir);
    const workspaceContainerRoot = normalizeContainerPath(this.runtime.remoteWorkspaceDir);
    const agentContainerRoot = normalizeContainerPath(this.runtime.remoteAgentWorkspaceDir);
    const mounts = this.getMounts();
    const input = params.filePath.trim();
    const inputPosix = input.replace(/\\/g, "/");
    const maybeContainerMount = path.posix.isAbsolute(inputPosix)
      ? this.resolveMountByContainerPath(mounts, normalizeContainerPath(inputPosix))
      : null;
    if (maybeContainerMount) {
      return this.toResolvedPath({
        mount: maybeContainerMount,
        containerPath: normalizeContainerPath(inputPosix),
      });
    }

    const hostCwd = params.cwd ? path.resolve(params.cwd) : workspaceRoot;
    const hostCandidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(hostCwd, input);
    if (isPathInside(workspaceRoot, hostCandidate)) {
      const relative = toPosixRelative(workspaceRoot, hostCandidate);
      return this.toResolvedPath({
        mount: mounts[0],
        containerPath: relative ? path.posix.join(workspaceContainerRoot, relative) : workspaceContainerRoot,
      });
    }
    if (mounts[1] && isPathInside(agentRoot, hostCandidate)) {
      const relative = toPosixRelative(agentRoot, hostCandidate);
      return this.toResolvedPath({
        mount: mounts[1],
        containerPath: relative ? path.posix.join(agentContainerRoot, relative) : agentContainerRoot,
      });
    }

    if (params.cwd) {
      const cwdPosix = params.cwd.replace(/\\/g, "/");
      if (path.posix.isAbsolute(cwdPosix)) {
        const cwdContainer = normalizeContainerPath(cwdPosix);
        const cwdMount = this.resolveMountByContainerPath(mounts, cwdContainer);
        if (cwdMount) {
          return this.toResolvedPath({
            mount: cwdMount,
            containerPath: normalizeContainerPath(path.posix.resolve(cwdContainer, inputPosix)),
          });
        }
      }
    }

    throw new SandboxPathEscapeError(`Sandbox path escapes allowed mounts; cannot access: ${params.filePath}`);
  }

  private toResolvedPath(params: { mount: MountInfo; containerPath: string }): ResolvedRemotePath {
    const relative = path.posix.relative(params.mount.containerRoot, params.containerPath);
    if (relative.startsWith("..") || path.posix.isAbsolute(relative)) {
      throw new SandboxPathEscapeError(`Sandbox path escapes allowed mounts; cannot access: ${params.containerPath}`);
    }
    return {
      relativePath:
        params.mount.source === "workspace"
          ? relative === "."
            ? ""
            : relative
          : relative === "."
            ? params.mount.containerRoot
            : `${params.mount.containerRoot}/${relative}`,
      containerPath: params.containerPath,
      writable: params.mount.writable,
      mountRootPath: params.mount.containerRoot,
      source: params.mount.source,
    };
  }

  private resolveMountByContainerPath(mounts: MountInfo[], containerPath: string): MountInfo | null {
    const ordered = [...mounts].toSorted((a, b) => b.containerRoot.length - a.containerRoot.length);
    for (const mount of ordered) {
      if (isPathInsideContainerRoot(mount.containerRoot, containerPath)) {
        return mount;
      }
    }
    return null;
  }

  private ensureWritable(target: ResolvedRemotePath, action: string) {
    if (this.sandbox.workspaceAccess !== "rw" || !target.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${action}: ${target.containerPath}`);
    }
  }

  private async remotePathExists(containerPath: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.runRemoteScript({
      script: 'if [ -e "$1" ] || [ -L "$1" ]; then printf "1\\n"; else printf "0\\n"; fi',
      args: [containerPath],
      signal,
    });
    return result.stdout.toString("utf8").trim() === "1";
  }

  private async resolveCanonicalPath(params: {
    containerPath: string;
    action: string;
    allowFinalSymlinkForUnlink?: boolean;
    signal?: AbortSignal;
  }): Promise<string> {
    const script = [
      "set -eu",
      'target="$1"',
      'allow_final="$2"',
      'suffix=""',
      'probe="$target"',
      'if [ "$allow_final" = "1" ] && [ -L "$target" ]; then probe=$(dirname -- "$target"); fi',
      'cursor="$probe"',
      'while [ ! -e "$cursor" ] && [ ! -L "$cursor" ]; do',
      '  parent=$(dirname -- "$cursor")',
      '  if [ "$parent" = "$cursor" ]; then break; fi',
      '  base=$(basename -- "$cursor")',
      '  suffix="/$base$suffix"',
      '  cursor="$parent"',
      "done",
      'canonical=$(readlink -f -- "$cursor")',
      'printf "%s%s\\n" "$canonical" "$suffix"',
    ].join("\n");
    const result = await this.runRemoteScript({
      script,
      args: [params.containerPath, params.allowFinalSymlinkForUnlink ? "1" : "0"],
      signal: params.signal,
    });
    const canonical = normalizeContainerPath(result.stdout.toString("utf8").trim());
    if (!this.resolveMountByContainerPath(this.getMounts(), canonical)) {
      throw new SandboxPathEscapeError(
        `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    return canonical;
  }

  private async assertNoHardlinkedFile(params: {
    containerPath: string;
    action: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const result = await this.runRemoteScript({
      script: [
        'if [ ! -e "$1" ] && [ ! -L "$1" ]; then exit 0; fi',
        'stats=$(stat -c "%F|%h" -- "$1")',
        'printf "%s\\n" "$stats"',
      ].join("\n"),
      args: [params.containerPath],
      signal: params.signal,
      allowFailure: true,
    });
    const output = result.stdout.toString("utf8").trim();
    if (!output) {
      return;
    }
    const [kind = "", linksRaw = "1"] = output.split("|");
    if (kind === "regular file" && Number(linksRaw) > 1) {
      throw new Error(`Hardlinked path is not allowed under sandbox mount root: ${params.containerPath}`);
    }
  }

  private async resolvePinnedParent(params: {
    containerPath: string;
    action: string;
    requireWritable?: boolean;
    allowFinalSymlinkForUnlink?: boolean;
  }): Promise<{ mountRootPath: string; relativeParentPath: string; basename: string }> {
    const basename = path.posix.basename(params.containerPath);
    if (!basename || basename === "." || basename === "/") {
      throw new Error(`Invalid sandbox entry target: ${params.containerPath}`);
    }
    const canonicalParent = await this.resolveCanonicalPath({
      containerPath: normalizeContainerPath(path.posix.dirname(params.containerPath)),
      action: params.action,
      allowFinalSymlinkForUnlink: params.allowFinalSymlinkForUnlink,
    });
    const mount = this.resolveMountByContainerPath(this.getMounts(), canonicalParent);
    if (!mount) {
      throw new SandboxPathEscapeError(
        `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    if (params.requireWritable && !mount.writable) {
      throw new Error(`Sandbox path is read-only; cannot ${params.action}: ${params.containerPath}`);
    }
    const relativeParentPath = path.posix.relative(mount.containerRoot, canonicalParent);
    if (relativeParentPath.startsWith("..") || path.posix.isAbsolute(relativeParentPath)) {
      throw new SandboxPathEscapeError(
        `Sandbox path escapes allowed mounts; cannot ${params.action}: ${params.containerPath}`,
      );
    }
    return {
      mountRootPath: mount.containerRoot,
      relativeParentPath: relativeParentPath === "." ? "" : relativeParentPath,
      basename,
    };
  }

  private async runMutation(params: {
    args: string[];
    stdin?: Buffer | string;
    signal?: AbortSignal;
    allowFailure?: boolean;
  }) {
    await this.runRemoteScript({
      script: SANDBOX_PINNED_MUTATION_SCRIPT,
      args: params.args,
      stdin: params.stdin,
      signal: params.signal,
      allowFailure: params.allowFailure,
    });
  }

  private async runRemoteScript(params: {
    script: string;
    args?: string[];
    stdin?: Buffer | string;
    signal?: AbortSignal;
    allowFailure?: boolean;
    maxStdoutBytes?: number;
  }) {
    return await this.runtime.runRemoteShellScript({
      script: params.script,
      args: params.args,
      stdin: params.stdin,
      signal: params.signal,
      allowFailure: params.allowFailure,
      ...(params.maxStdoutBytes !== undefined ? { maxStdoutBytes: params.maxStdoutBytes } : {}),
    });
  }
}

/** What a whole-file read past the channel's cap answers; the sandboxed `read` always reads whole files. */
export function fileTooLargeToReadWhole(filePath: string): string {
  const mebibytes = SANDBOX_DEFAULT_MAX_STDOUT_BYTES / (1024 * 1024);
  return `file_too_large_to_read_whole: ${filePath} is larger than ${mebibytes} MiB, more than one read in the sandbox returns; use summarise_file, which reads a large file in bounded chunks`;
}

function normalizeContainerPath(value: string): string {
  const normalized = normalizeSandboxContainerPath(value.trim() || "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function toPosixRelative(root: string, candidate: string): string {
  return path.relative(root, candidate).split(path.sep).filter(Boolean).join(path.posix.sep);
}

/** One `kind|size|mtime` line, as `stat -c "%F|%s|%Y"` and the pinned helper both print it. */
function parseStatLine(output: string): SandboxFsStat {
  const [kindRaw = "", sizeRaw = "0", mtimeRaw = "0"] = output.split("|");
  return {
    type: kindRaw === "directory" ? "directory" : kindRaw === "regular file" ? "file" : "other",
    size: Number(sizeRaw),
    mtimeMs: Number(mtimeRaw) * 1000,
  };
}
