import { createHash, randomUUID } from "crypto";
import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { isSamePath, isWithin, resolvePlayerOneWorkspaceBase } from "../canon/paths.js";
import type { Workspace, WorkspaceRef } from "../orchestration/types.js";
import { duplicateNames } from "./duplicate-name.js";
import { copyPinnedTree, CopyRefusedError } from "./pinned-copy.js";
import {
  hashDescriptor,
  openContainedFileSync,
  physicalPathIsWithin,
  pinContainedDirectorySync,
  type PinnedDirectory,
  readDescriptorRange,
} from "./pinned-fs.js";
import { errorCode } from "./pinned-tree-folders.js";
import { removePinnedTree } from "./pinned-tree.js";
import { AGENT_PROTECTED_PATHS, STRUCTURAL_PROTECTED_PATHS } from "./protected-names.js";

/** The workspace base (`WORKSPACE_BASE_PATH`, else the conventional root): the canon's. */
export function resolveWorkspaceBase(): string {
  return resolvePlayerOneWorkspaceBase();
}

const WORKSPACE_BASE = resolveWorkspaceBase();
const MAX_SEARCH_FILE_SIZE = 1_000_000; // 1MB
const MAX_DOWNLOAD_FILE_SIZE = 1_000_000_000; // 1GB
const MAX_UPLOAD_FILE_SIZE = 1_000_000_000; // 1GB

/**
 * Ceiling on how many bytes of file content a tool may materialise in runtime
 * memory for a single call.
 *
 * The whole-file paths cost far more than the file itself. Measured on a 64 MB
 * text file: readFile -> base64 -> Buffer -> utf-8 peaks at ~386 MB RSS (6x),
 * and a read/write round trip peaks at ~472 MB (7.4x). Almost all of it is
 * off-heap (Buffers and external strings), so `--max-old-space-size` does not
 * govern it and the process is OOM-killed by the container instead of throwing.
 * At the 1 GB MAX_DOWNLOAD_FILE_SIZE ceiling a single call could ask for ~6 GB.
 *
 * Tool results are truncated to HARD_MAX_TOOL_RESULT_CHARS (~400 KB) before
 * they reach the model anyway, so this limit is already an order of magnitude
 * more than survives the trip. It bounds the allocation, not the answer.
 */
export const WORKSPACE_TOOL_INLINE_BYTE_LIMIT = readByteLimitEnv("WORKSPACE_TOOL_INLINE_BYTE_LIMIT", 4 * 1024 * 1024);

/** Bytes of a too-large file returned as a preview alongside its reference. */
const OVERSIZE_PREVIEW_BYTES = 4_096;

/** Chunk size for streamed hashing and copying. Bounds peak memory per call. */
const STREAM_CHUNK_BYTES = 64 * 1024;

function readByteLimitEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  // Fail open: a malformed override must not tighten or remove the bound.
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

const MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".js": "application/javascript",
  ".ts": "application/typescript",
  ".tsx": "application/typescript",
  ".jsx": "application/javascript",
  ".css": "text/css",
  ".html": "text/html",
  ".xml": "application/xml",
  ".yml": "text/yaml",
  ".yaml": "text/yaml",
  ".csv": "text/csv",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ico": "image/x-icon",
  ".bmp": "image/bmp",
  ".zip": "application/zip",
  // Audio
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
  // Video
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
};

export type WorkspaceDirEntry = {
  name: string;
  path: string;
  kind: "directory" | "file";
  size?: number;
  childCount?: number; // directories only
  modifiedAt: string;
};

export type WorkspaceSearchHit = {
  path: string;
  match: "name" | "content";
  snippet?: string;
};

/** Build the canonical job directory path within a named workspace. */
export function jobDirInWorkspace(workspaceLocalPath: string, jobSlug: string): string {
  const now = new Date();
  const year = String(now.getFullYear());
  const month = now.toLocaleString("en-GB", { month: "short" }); // "Jan", "Feb", ...
  return path.join(workspaceLocalPath, "jobs", year, month, jobSlug);
}

export async function initLocalWorkspace(jobId: string, uri?: string): Promise<WorkspaceRef> {
  const dir = uri || path.join(WORKSPACE_BASE, jobId);
  await fs.mkdir(dir, { recursive: true });

  return { provider: "local", uri: dir };
}

export async function workspaceExists(ref: WorkspaceRef): Promise<boolean> {
  if (ref.provider !== "local") {
    return false;
  }
  try {
    await fs.stat(ref.uri);
    return true;
  } catch {
    return false;
  }
}

/**
 * The POSIX spelling of a host-relative path.
 *
 * A backslash separates segments on Windows and is an ordinary character in a
 * file name everywhere else, so the fold has to be platform-conditional.
 * Folding it on POSIX renamed the caller's file behind their back -- `a\b.txt`
 * became the directory `a` holding `b.txt` -- and left the write, the listing
 * and the returned `workspace://` link disagreeing about the name (0.3.210
 * shakedown of tenant-1a2b3c4e, abnormality 4).
 *
 * The authority half matters more than the cosmetics. `requireWorkspaceFileAccess`
 * resolves the caller's spelling with `path.resolve` and never folded, so the
 * ACL was decided on one path and the write landed on another: naming a Memory
 * root with a backslash put the check outside it and the write inside it.
 * Both resolvers now read the same name.
 *
 * `platform` is the seam the tests use to read the Windows branch on a Mac.
 */
export function toPosixSeparators(value: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? value.replaceAll("\\", "/") : value;
}

/**
 * The caller's spelling, read the way the writer reads it: a leading slash
 * names the workspace's own root rather than the host's, and a backslash is a
 * separator only where the OS says so. `..`, `.` and doubled slashes are left
 * for `path.resolve` to collapse.
 *
 * Exported for the one ACL that has to read the same name before a ref exists
 * (`resolveAccessibleRef`): `requireWorkspaceFileAccess` resolves whatever it is
 * given with `path.resolve`, which reads `/notes.md` as a host path.
 */
export function normaliseRelativePath(input?: string): string {
  if (!input) {
    return ".";
  }
  const normalised = toPosixSeparators(input).replace(/^\/+/, "");
  return normalised.length === 0 ? "." : normalised;
}

function ensureLocalWorkspace(ref: WorkspaceRef): void {
  if (ref.provider !== "local") {
    throw new Error(`unsupported_workspace_provider:${ref.provider}`);
  }
}

/**
 * The file a caller's path names, and the one spelling of it.
 *
 * `abs` is what every operation here touches, and `relative` is that same file
 * measured back from the ref, so `x/../notes.md`, `./notes.md`, `x//../notes.md`
 * and `notes.md/.` all come back as `notes.md`. It used to hand back the
 * caller's string with only the leading slashes stripped, and that string
 * travelled: the 2026-10-15 shakedown wrote `shakedown/x/../escape.txt`, the
 * file landed at `shakedown/escape.txt`, and the result, the message and the
 * `workspace://` link all named the path it had typed. Worse, a tree delete of
 * `x/..` under a basePath read `x/..` as "not the root" and removed the
 * guarded root itself.
 *
 * Every decision about a path -- the ACL, the protection lists, the jail's
 * owner-maintained files, the lock key -- is meant to be about `abs`.
 */
export function resolveWorkspacePath(
  ref: WorkspaceRef,
  relativePath?: string,
): { root: string; abs: string; relative: string } {
  ensureLocalWorkspace(ref);

  const root = path.resolve(ref.uri);
  const abs = path.resolve(root, normaliseRelativePath(relativePath));

  const rootPrefix = `${root}${path.sep}`;
  if (abs !== root && !abs.startsWith(rootPrefix)) {
    throw new Error("invalid_workspace_path");
  }

  return { root, abs, relative: toPosixSeparators(path.relative(root, abs)) };
}

/**
 * The workspace-ROOT-relative name of the file a caller's path names under
 * `ref`, which a basePath may have narrowed: what a protection list, the jail's
 * owner-maintained files and the always-on file limits are matched against.
 *
 * Built on `resolveWorkspacePath` rather than on a bare `path.resolve`, so the
 * guard and the writer cannot read two names. They did for an absolute path:
 * the guard resolved `/<root>/AGENTS.md` as itself while the writer nested it
 * under the root. Empty for the root itself; throws `invalid_workspace_path`
 * for a path that leaves `ref`, exactly as the operation would.
 */
export function workspaceRelativeTarget(workspaceRoot: string, ref: WorkspaceRef, relativePath?: string): string {
  const root = path.resolve(workspaceRoot);
  const { abs } = resolveWorkspacePath(ref, relativePath);
  const lexical = toPosixSeparators(path.relative(root, abs));
  return lexical === "" ? "" : (physicalRelativeName(root, abs) ?? lexical);
}

/**
 * The root-relative name of `abs` once the folders above it are resolved, with
 * the entry itself kept as named: deleting, renaming or moving a link acts on
 * the link, so a link as the last component is not followed. A protection list
 * is matched against this name, never against the text the caller typed, so a
 * link in a parent that points at a protected folder inside the workspace is
 * that folder. Throws `invalid_workspace_path` when the folder is really outside
 * the root. Undefined when the root does not exist, which no link can be in.
 */
function physicalRelativeName(root: string, abs: string): string | undefined {
  let rootReal: string;
  try {
    rootReal = fsSync.realpathSync(root);
  } catch (error) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw error;
  }
  const physical = path.join(physicalFolderOf(abs), path.basename(abs));
  if (!physicalPathIsWithin(rootReal, physical)) {
    throw new Error("invalid_workspace_path");
  }
  return toPosixSeparators(path.relative(rootReal, physical));
}

/** The real path of the folder that holds `abs`; a tail that does not exist yet is kept as named. */
function physicalFolderOf(abs: string): string {
  let candidate = path.dirname(abs);
  const tail: string[] = [];
  while (true) {
    try {
      return path.join(fsSync.realpathSync(candidate), ...tail);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      // A dangling link in the chain would be followed by a later create.
      if (lstatIfPresentSync(candidate)?.isSymbolicLink()) {
        throw new Error("invalid_workspace_path", { cause: error });
      }
      const parent = path.dirname(candidate);
      if (parent === candidate) {
        throw error;
      }
      tail.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function realpathOrNearestExistingAncestor(target: string, allowMissing: boolean): Promise<string> {
  let candidate = target;
  while (true) {
    try {
      return await fs.realpath(candidate);
    } catch (error) {
      if (!allowMissing || !isMissingPathError(error)) {
        throw error;
      }

      // A broken symlink can look like a missing leaf to realpath. Never
      // climb past one, because a later write would still follow it.
      try {
        const stat = await fs.lstat(candidate);
        if (stat.isSymbolicLink()) {
          // oxlint-disable-next-line preserve-caught-error -- a new fact about the path, not a wrapping of the realpath failure.
          throw new Error("invalid_workspace_path");
        }
      } catch (lstatError) {
        if (lstatError instanceof Error && lstatError.message === "invalid_workspace_path") {
          throw lstatError;
        }
        if (!isMissingPathError(lstatError)) {
          throw lstatError;
        }
      }

      const parent = path.dirname(candidate);
      if (parent === candidate) {
        throw error;
      }
      candidate = parent;
    }
  }
}

async function assertNoSymbolicLinkComponents(root: string, target: string, allowMissing: boolean): Promise<void> {
  const relative = path.relative(root, target);
  if (!relative) {
    return;
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw new Error("invalid_workspace_path");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_workspace_path") {
        throw error;
      }
      if (allowMissing && isMissingPathError(error)) {
        return;
      }
      throw error;
    }
  }
}

function realpathOrNearestExistingAncestorSync(target: string, allowMissing: boolean): string {
  let candidate = target;
  while (true) {
    try {
      return fsSync.realpathSync(candidate);
    } catch (error) {
      if (!allowMissing || !isMissingPathError(error)) {
        throw error;
      }

      try {
        const stat = fsSync.lstatSync(candidate);
        if (stat.isSymbolicLink()) {
          // oxlint-disable-next-line preserve-caught-error -- a new fact about the path, not a wrapping of the realpath failure.
          throw new Error("invalid_workspace_path");
        }
      } catch (lstatError) {
        if (lstatError instanceof Error && lstatError.message === "invalid_workspace_path") {
          throw lstatError;
        }
        if (!isMissingPathError(lstatError)) {
          throw lstatError;
        }
      }

      const parent = path.dirname(candidate);
      if (parent === candidate) {
        throw error;
      }
      candidate = parent;
    }
  }
}

function assertNoSymbolicLinkComponentsSync(root: string, target: string, allowMissing: boolean): void {
  const relative = path.relative(root, target);
  if (!relative) {
    return;
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (fsSync.lstatSync(current).isSymbolicLink()) {
        throw new Error("invalid_workspace_path");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "invalid_workspace_path") {
        throw error;
      }
      if (allowMissing && isMissingPathError(error)) {
        return;
      }
      throw error;
    }
  }
}

type WorkspacePhysicalRootIdentity = {
  realPath: string;
  device: number;
  inode: number;
};

function workspacePhysicalRootIdentity(root: string): WorkspacePhysicalRootIdentity {
  const realPath = fsSync.realpathSync(root);
  const stat = fsSync.statSync(realPath);
  return { realPath, device: stat.dev, inode: stat.ino };
}

function physicalPathsEqual(left: string, right: string): boolean {
  return path.relative(left, right) === "" && path.relative(right, left) === "";
}

function assertWorkspacePathPhysicallyContainedSync(
  ref: WorkspaceRef,
  relativePath: string | undefined,
  options: {
    allowMissing?: boolean;
    rejectSymlinks?: boolean;
    expectedRoot?: WorkspacePhysicalRootIdentity;
  } = {},
): void {
  const resolved = resolveWorkspacePath(ref, relativePath);
  if (options.rejectSymlinks) {
    assertNoSymbolicLinkComponentsSync(resolved.root, resolved.abs, options.allowMissing === true);
  }
  const rootReal = fsSync.realpathSync(resolved.root);
  if (options.expectedRoot) {
    const rootStat = fsSync.statSync(rootReal);
    if (
      !physicalPathsEqual(options.expectedRoot.realPath, rootReal) ||
      options.expectedRoot.device !== rootStat.dev ||
      options.expectedRoot.inode !== rootStat.ino
    ) {
      throw new Error("invalid_workspace_path");
    }
  }
  const targetReal = realpathOrNearestExistingAncestorSync(resolved.abs, options.allowMissing === true);
  if (!physicalPathIsWithin(rootReal, targetReal)) {
    throw new Error("invalid_workspace_path");
  }
}

/**
 * Verify the physical target stays under the physical Workspace root. This
 * resolves file symlinks, directory symlinks and Windows junctions. For a
 * new write target, the nearest existing ancestor is the security boundary.
 */
export async function assertWorkspacePathPhysicallyContained(
  ref: WorkspaceRef,
  relativePath?: string,
  options: { allowMissing?: boolean; rejectSymlinks?: boolean } = {},
): Promise<void> {
  const resolved = resolveWorkspacePath(ref, relativePath);
  if (options.rejectSymlinks) {
    await assertNoSymbolicLinkComponents(resolved.root, resolved.abs, options.allowMissing === true);
  }
  const rootReal = await fs.realpath(resolved.root);
  const targetReal = await realpathOrNearestExistingAncestor(resolved.abs, options.allowMissing === true);
  if (!physicalPathIsWithin(rootReal, targetReal)) {
    throw new Error("invalid_workspace_path");
  }
}

/**
 * Verify the folder that holds `relativePath` stays under the physical root, and
 * leave the entry itself alone. A delete or a move acts on the entry, so an entry
 * that is a link is the link, and removing or moving it is allowed; what must
 * refuse is a link in a parent, which makes the entry a different file, outside.
 */
async function assertWorkspaceParentPhysicallyContained(ref: WorkspaceRef, relativePath: string): Promise<void> {
  const { root, abs } = resolveWorkspacePath(ref, relativePath);
  const parent = toPosixSeparators(path.relative(root, path.dirname(abs)));
  await assertWorkspacePathPhysicallyContained(ref, parent || undefined);
}

export type WorkspaceTraversalOptions = {
  /** Clamp every traversed entry to the physical root, including symlinks. */
  enforcePhysicalContainment?: boolean;
  /** Reject an entry before metadata, descent, or content is read. */
  allowEntry?: (relativePath: string) => boolean | Promise<boolean>;
};

const DEFAULT_WORKSPACE_INSPECTION_MAX_ENTRIES = 20_000;
const MAX_WORKSPACE_INSPECTION_ENTRIES = 100_000;
const DEFAULT_WORKSPACE_INSPECTION_MAX_EMPTY_DIRECTORIES = 250;
const MAX_WORKSPACE_INSPECTION_EMPTY_DIRECTORIES = 2_000;

export type WorkspaceTreeInspectionOptions = Pick<WorkspaceTraversalOptions, "allowEntry"> & {
  /** Maximum directory entries examined before the traversal stops safely. */
  maxEntries?: number;
  /** Maximum removable directory paths returned in the result. */
  maxEmptyDirectories?: number;
};

export type WorkspaceTreeInspection = {
  root: string;
  path: string;
  counts: {
    entries: number;
    files: number;
    directories: number;
    symbolicLinks: number;
    other: number;
    hidden: number;
    excluded: number;
    unreadable: number;
    removableEmptyDirectories: number;
  };
  removableEmptyDirectories: string[];
  truncated: boolean;
  emptyDirectoriesTruncated: boolean;
  limits: {
    maxEntries: number;
    maxEmptyDirectories: number;
  };
};

function boundedWorkspaceInspectionLimit(value: number | undefined, fallback: number, hardMaximum: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error("invalid_workspace_inspection_limit");
  }
  return Math.min(value, hardMaximum);
}

function relativePathDepth(relativePath: string): number {
  return relativePath.split("/").length;
}

/**
 * Inspect a Workspace subtree in one bounded pass. The result is deliberately
 * a summary rather than a tree, so a large Workspace cannot produce an
 * unbounded response. Hidden, denied, unreadable and symbolic-link entries are
 * opaque content: they are never descended into and prevent their parent from
 * being reported as removable.
 */
export async function inspectWorkspaceTree(
  ref: WorkspaceRef,
  relativePath?: string,
  options: WorkspaceTreeInspectionOptions = {},
): Promise<WorkspaceTreeInspection> {
  const maxEntries = boundedWorkspaceInspectionLimit(
    options.maxEntries,
    DEFAULT_WORKSPACE_INSPECTION_MAX_ENTRIES,
    MAX_WORKSPACE_INSPECTION_ENTRIES,
  );
  const maxEmptyDirectories = boundedWorkspaceInspectionLimit(
    options.maxEmptyDirectories,
    DEFAULT_WORKSPACE_INSPECTION_MAX_EMPTY_DIRECTORIES,
    MAX_WORKSPACE_INSPECTION_EMPTY_DIRECTORIES,
  );

  await assertWorkspacePathPhysicallyContained(ref, relativePath, { rejectSymlinks: true });
  const resolved = resolveWorkspacePath(ref, relativePath);
  const targetStat = await fs.lstat(resolved.abs);
  if (targetStat.isSymbolicLink()) {
    throw new Error("workspace_directory_symlink_not_allowed");
  }
  if (!targetStat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }

  const rootReal = await fs.realpath(resolved.root);
  const targetReal = await fs.realpath(resolved.abs);
  if (!physicalPathIsWithin(rootReal, targetReal)) {
    throw new Error("invalid_workspace_path");
  }

  type InspectionFrame = {
    abs: string;
    relative: string;
    directory?: fsSync.Dir;
    opened: boolean;
    containsContent: boolean;
    complete: boolean;
  };

  const counts = {
    entries: 0,
    files: 0,
    directories: 0,
    symbolicLinks: 0,
    other: 0,
    hidden: 0,
    excluded: 0,
    unreadable: 0,
    removableEmptyDirectories: 0,
  };
  const removableEmptyDirectories: string[] = [];
  const stack: InspectionFrame[] = [
    {
      abs: targetReal,
      relative: toPosixSeparators(resolved.relative),
      opened: false,
      containsContent: false,
      complete: true,
    },
  ];
  let truncated = false;

  try {
    while (stack.length > 0) {
      const frame = stack.at(-1);
      if (!frame) {
        break;
      }

      if (!frame.opened) {
        frame.opened = true;
        try {
          frame.directory = await fs.opendir(frame.abs);
        } catch (error) {
          if (stack.length === 1) {
            throw error;
          }
          counts.unreadable += 1;
          frame.complete = false;
          frame.containsContent = true;
        }
      }

      if (!frame.directory) {
        stack.pop();
        const removable = frame.complete && !frame.containsContent;
        if (removable && frame.relative) {
          counts.removableEmptyDirectories += 1;
          removableEmptyDirectories.push(frame.relative);
        }
        const parent = stack.at(-1);
        if (parent && !removable) {
          parent.containsContent = true;
        }
        if (parent && !frame.complete) {
          parent.complete = false;
        }
        continue;
      }

      let dirent: fsSync.Dirent | null;
      try {
        dirent = await frame.directory.read();
      } catch {
        counts.unreadable += 1;
        frame.complete = false;
        frame.containsContent = true;
        await frame.directory.close().catch(() => undefined);
        frame.directory = undefined;
        continue;
      }

      if (!dirent) {
        await frame.directory.close();
        frame.directory = undefined;
        continue;
      }

      if (counts.entries >= maxEntries) {
        truncated = true;
        for (const openFrame of stack) {
          openFrame.complete = false;
          openFrame.containsContent = true;
        }
        break;
      }

      counts.entries += 1;

      const entryRelative = frame.relative ? path.posix.join(frame.relative, dirent.name) : dirent.name;
      const entryAbs = path.join(frame.abs, dirent.name);

      const countDirentKind = (): void => {
        if (dirent.isSymbolicLink()) {
          counts.symbolicLinks += 1;
        } else if (dirent.isDirectory()) {
          counts.directories += 1;
        } else if (dirent.isFile()) {
          counts.files += 1;
        } else {
          counts.other += 1;
        }
      };

      if (dirent.name.startsWith(".")) {
        counts.hidden += 1;
        countDirentKind();
        frame.containsContent = true;
        continue;
      }

      if (options.allowEntry && !(await options.allowEntry(entryRelative))) {
        counts.excluded += 1;
        countDirentKind();
        frame.containsContent = true;
        continue;
      }

      let entryStat;
      try {
        entryStat = await fs.lstat(entryAbs);
      } catch {
        counts.unreadable += 1;
        frame.containsContent = true;
        continue;
      }

      if (entryStat.isSymbolicLink()) {
        counts.symbolicLinks += 1;
        frame.containsContent = true;
        continue;
      }
      if (entryStat.isFile()) {
        counts.files += 1;
        frame.containsContent = true;
        continue;
      }
      if (!entryStat.isDirectory()) {
        counts.other += 1;
        frame.containsContent = true;
        continue;
      }

      counts.directories += 1;
      let directoryReal: string;
      try {
        directoryReal = await fs.realpath(entryAbs);
        if (!physicalPathIsWithin(rootReal, directoryReal)) {
          throw new Error("invalid_workspace_path");
        }
      } catch {
        counts.unreadable += 1;
        frame.containsContent = true;
        continue;
      }

      stack.push({
        abs: directoryReal,
        relative: entryRelative,
        opened: false,
        containsContent: false,
        complete: true,
      });
    }
  } finally {
    await Promise.all(
      stack.map(async (frame) => {
        await frame.directory?.close().catch(() => undefined);
      }),
    );
  }

  removableEmptyDirectories.sort((left, right) => {
    const depthDifference = relativePathDepth(right) - relativePathDepth(left);
    return depthDifference || left.localeCompare(right);
  });
  const returnedEmptyDirectories = removableEmptyDirectories.slice(0, maxEmptyDirectories);

  return {
    root: resolved.root,
    path: resolved.relative,
    counts,
    removableEmptyDirectories: returnedEmptyDirectories,
    truncated,
    emptyDirectoriesTruncated: returnedEmptyDirectories.length < removableEmptyDirectories.length,
    limits: { maxEntries, maxEmptyDirectories },
  };
}

function isLikelyText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 4096);
  let zeroCount = 0;
  for (const byte of sample) {
    if (byte === 0) {
      zeroCount += 1;
    }
  }
  return zeroCount === 0;
}

function hasWildcard(query: string): boolean {
  return query.includes("*") || query.includes("?");
}

// Anchored regex for glob-style filename matching (*.md matches only names ending in .md)
function globToNameRegex(query: string): RegExp {
  const escaped = query
    .split(/(\*|\?)/)
    .map((part) => {
      if (part === "*") {
        return ".*";
      }
      if (part === "?") {
        return ".";
      }
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`, "i");
}

/**
 * Unanchored regex for substring NAME search.
 *
 * Deliberately not globToNameRegex: that anchors (`^...$`), which is correct for a
 * glob (`*.md` should match only names ending in .md) but means a plain query only
 * matches a filename it equals exactly, extension included -- so `step0-project`
 * could never find `step0-project.md` and the tool's "by name or content" promise
 * was half false (#471).
 */
function queryToNameRegex(query: string): RegExp {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, "i");
}

// Unanchored regex for substring content search
function queryToContentRegex(query: string): RegExp {
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, "i");
}

/** How far past the window we will reach to finish a word. Bounded so one very
 *  long token (a minified line, a base64 blob) cannot drag in the whole file. */
const SNIPPET_WORD_REACH = 15;

/**
 * A window of text around the match, for the search results list.
 *
 * The window is grown to the nearest word boundary and marked with an ellipsis
 * at each end it did not reach: a fixed character slice cut words in half and
 * gave the reader nothing to distinguish "the text ends here" from "this is a
 * fragment" -- results read as though the file itself said `notificati`.
 */
function buildSnippet(content: string, re: RegExp): string | undefined {
  const match = re.exec(content);
  if (!match) {
    return undefined;
  }

  const idx = match.index;
  let start = Math.max(0, idx - 60);
  let end = Math.min(content.length, idx + match[0].length + 60);

  if (start > 0) {
    const boundary = content.lastIndexOf(" ", start);
    if (boundary >= 0 && start - boundary <= SNIPPET_WORD_REACH) {
      start = boundary + 1;
    }
  }
  if (end < content.length) {
    const boundary = content.indexOf(" ", end);
    if (boundary >= 0 && boundary - end <= SNIPPET_WORD_REACH) {
      end = boundary;
    }
  }

  const text = content.slice(start, end).replace(/\s+/g, " ").trim();
  if (!text) {
    return undefined;
  }
  return `${start > 0 ? "…" : ""}${text}${end < content.length ? "…" : ""}`;
}

function extensionMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export async function listWorkspaceDirectory(
  ref: WorkspaceRef,
  relativePath?: string,
  includeHidden = false,
  options: WorkspaceTraversalOptions = {},
): Promise<{ root: string; path: string; entries: WorkspaceDirEntry[] }> {
  if (options.enforcePhysicalContainment) {
    await assertWorkspacePathPhysicallyContained(ref, relativePath);
  }
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);

  const dirStat = await fs.stat(abs);
  if (!dirStat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }

  const dirents = await fs.readdir(abs, { withFileTypes: true });
  const entries: WorkspaceDirEntry[] = [];

  for (const dirent of dirents) {
    if (!includeHidden && dirent.name.startsWith(".")) {
      continue;
    }

    const childRel = relative ? path.posix.join(toPosixSeparators(relative), dirent.name) : dirent.name;
    const childAbs = path.resolve(abs, dirent.name);

    if (options.enforcePhysicalContainment) {
      try {
        await assertWorkspacePathPhysicallyContained(ref, childRel);
      } catch {
        continue;
      }
    }
    if (options.allowEntry && !(await options.allowEntry(childRel))) {
      continue;
    }

    // Use fs.stat to follow symlinks and determine the resolved type
    let stat;
    try {
      stat = await fs.stat(childAbs);
    } catch {
      continue; // broken symlink or inaccessible -- skip
    }

    const isDir = stat.isDirectory();
    const isFile = stat.isFile();
    if (!isDir && !isFile) {
      continue;
    }

    let childCount: number | undefined;
    if (isDir) {
      try {
        const children = await fs.readdir(childAbs);
        childCount = children.filter((c) => !c.startsWith(".")).length;
      } catch {
        childCount = undefined;
      }
    }

    entries.push({
      name: dirent.name,
      path: toPosixSeparators(childRel),
      kind: isDir ? "directory" : "file",
      size: isFile ? stat.size : undefined,
      childCount,
      modifiedAt: stat.mtime.toISOString(),
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "directory" ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return { root, path: relative, entries };
}

/**
 * The bytes a content search looks at, or null for a file too large to search.
 * Under containment the file is opened first and proven to be inside the root,
 * and one another name shares is refused, so a hard link or a name swapped for
 * a link after the walk reads nothing outside.
 */
async function readSearchableContent(abs: string, rootReal: string, contained: boolean): Promise<Buffer | null> {
  if (!contained) {
    const stat = await fs.stat(abs);
    return stat.size <= MAX_SEARCH_FILE_SIZE ? await fs.readFile(abs) : null;
  }
  const held = openContainedFileSync(rootReal, abs, { rejectHardlinks: true });
  try {
    return held.stat.size <= MAX_SEARCH_FILE_SIZE ? await readDescriptorRange(held.fd, 0, held.stat.size) : null;
  } finally {
    fsSync.closeSync(held.fd);
  }
}

export async function searchWorkspace(
  ref: WorkspaceRef,
  query: string,
  relativePath?: string,
  limit = 100,
  options: WorkspaceTraversalOptions = {},
): Promise<{ root: string; path: string; query: string; hits: WorkspaceSearchHit[] }> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return { root: ref.uri, path: normaliseRelativePath(relativePath), query: "", hits: [] };
  }

  if (options.enforcePhysicalContainment) {
    await assertWorkspacePathPhysicallyContained(ref, relativePath);
  }
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  const rootStat = await fs.stat(abs);
  if (!rootStat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }

  const rootReal = options.enforcePhysicalContainment ? await fs.realpath(root) : "";
  const stack: string[] = [abs];
  const isGlob = hasWildcard(trimmedQuery);
  // A glob describes a FILENAME and stays anchored against the basename. A plain
  // query is a substring search across the relative path, which is what "by name"
  // means to a caller looking for step0-project.md.
  const nameRe = isGlob ? globToNameRegex(trimmedQuery) : queryToNameRegex(trimmedQuery);
  const contentRe = isGlob ? null : queryToContentRegex(trimmedQuery);
  const hits: WorkspaceSearchHit[] = [];

  while (stack.length > 0 && hits.length < limit) {
    const dir = stack.pop();
    if (!dir) {
      break;
    }

    const dirents = await fs.readdir(dir, { withFileTypes: true });
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) {
        continue;
      }

      const entryAbs = path.join(dir, dirent.name);
      const entryRel = toPosixSeparators(path.relative(root, entryAbs));

      // The walk never descends through a link (a dirent for one is neither a
      // file nor a directory), and the start path was checked above, so only a
      // link can name something outside the root. Checking just those keeps a
      // large tree from paying two realpath calls per entry.
      if (options.enforcePhysicalContainment && dirent.isSymbolicLink()) {
        try {
          await assertWorkspacePathPhysicallyContained(ref, entryRel);
        } catch {
          continue;
        }
      }
      if (options.allowEntry && !(await options.allowEntry(entryRel))) {
        continue;
      }

      if (dirent.isDirectory()) {
        stack.push(entryAbs);
        continue;
      }

      if (!dirent.isFile()) {
        continue;
      }

      const basenameMatched = nameRe.test(dirent.name);
      const nameMatched = isGlob ? basenameMatched : nameRe.test(entryRel);

      // Glob patterns are filename-only, so there is no content pass for them.
      let snippet: string | undefined;
      if (contentRe) {
        try {
          const raw = await readSearchableContent(entryAbs, rootReal, options.enforcePhysicalContainment === true);
          if (raw && isLikelyText(raw)) {
            snippet = buildSnippet(raw.toString("utf-8"), contentRe);
          }
        } catch {
          // Ignore unreadable files in search.
        }
      }

      // One hit per file. A name match is the stronger signal that this is the
      // file the caller asked for, so it wins the `match` label -- but it still
      // carries the content snippet when there is one, because that says more
      // than restating the filename does.
      if (nameMatched) {
        hits.push({
          path: entryRel,
          match: "name",
          snippet: snippet ?? (basenameMatched ? "(filename match)" : "(path match)"),
        });
      } else if (snippet) {
        hits.push({ path: entryRel, match: "content", snippet });
      }
      if (hits.length >= limit) {
        break;
      }
    }
  }

  return { root, path: relative, query: trimmedQuery, hits };
}

export async function readWorkspaceFileForDownload(
  ref: WorkspaceRef,
  relativePath: string,
  options: { enforcePhysicalContainment?: boolean } = {},
): Promise<{
  root: string;
  path: string;
  fileName: string;
  mimeType: string;
  size: number;
  contentBase64: string;
}> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  if (options.enforcePhysicalContainment) {
    const expectedRoot = workspacePhysicalRootIdentity(root);
    const safe = resolveSafeExistingWorkspaceFileSync(ref, relativePath, expectedRoot, { rejectHardlinks: true });
    // The checks above name a path; the file is read through a descriptor opened
    // and re-checked after the open, so a swap in between reads nothing outside.
    const held = openContainedFileSync(safe.rootReal, safe.abs, { noFollow: true, rejectHardlinks: true });
    try {
      if (held.stat.size > MAX_DOWNLOAD_FILE_SIZE) {
        throw new Error("workspace_file_too_large");
      }
      const guardedRaw = fsSync.readFileSync(held.fd);
      return {
        root: safe.root,
        path: safe.relative,
        fileName: path.basename(safe.abs),
        mimeType: extensionMime(safe.abs),
        size: held.stat.size,
        contentBase64: guardedRaw.toString("base64"),
      };
    } finally {
      fsSync.closeSync(held.fd);
    }
  }
  const stat = await fs.stat(abs);
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }

  if (stat.size > MAX_DOWNLOAD_FILE_SIZE) {
    throw new Error("workspace_file_too_large");
  }

  const raw = await fs.readFile(abs);
  return {
    root,
    path: relative,
    fileName: path.basename(abs),
    mimeType: extensionMime(abs),
    size: stat.size,
    contentBase64: raw.toString("base64"),
  };
}

export type BoundedWorkspaceRead = {
  root: string;
  path: string;
  fileName: string;
  mimeType: string;
  /** Size of the whole file on disk, not of `bytes`. */
  size: number;
  sha256: string;
  /**
   * True when the file exceeded `maxBytes`. `bytes` then holds only a leading
   * preview and the caller must present a reference rather than content.
   */
  truncated: boolean;
  bytes: Buffer;
};

/**
 * Hash a file without holding it in memory. Reads in STREAM_CHUNK_BYTES chunks.
 */
async function hashFileStreaming(abs: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = fsSync.createReadStream(abs, { highWaterMark: STREAM_CHUNK_BYTES });
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** Read at most `limit` bytes from the head of a file. */
async function readFilePrefix(abs: string, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let taken = 0;
  const stream = fsSync.createReadStream(abs, {
    highWaterMark: Math.min(STREAM_CHUNK_BYTES, limit),
    start: 0,
    end: limit - 1,
  });
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    chunks.push(buf);
    taken += buf.length;
    if (taken >= limit) {
      break;
    }
  }
  return Buffer.concat(chunks, Math.min(taken, limit));
}

/**
 * Read a workspace file with a hard ceiling on what is materialised in memory.
 *
 * Below `maxBytes` this is the same single whole-file read the unbounded path
 * did, so behaviour is byte-identical. Above it, the file is never held whole:
 * the caller gets a leading preview plus the size and sha256 needed to describe
 * the file as a reference, at O(chunk) memory regardless of file size.
 *
 * `refuseLarger` is for a caller with no use for that reference: a file above
 * `maxBytes` throws `workspace_file_too_large` before any of it is read.
 */
export async function readWorkspaceFileBounded(
  ref: WorkspaceRef,
  relativePath: string,
  options: {
    maxBytes?: number;
    previewBytes?: number;
    enforcePhysicalContainment?: boolean;
    refuseLarger?: boolean;
  } = {},
): Promise<BoundedWorkspaceRead> {
  const maxBytes = options.maxBytes ?? WORKSPACE_TOOL_INLINE_BYTE_LIMIT;
  const previewBytes = options.previewBytes ?? OVERSIZE_PREVIEW_BYTES;
  const refusedAbove = options.refuseLarger ? Math.min(maxBytes, MAX_DOWNLOAD_FILE_SIZE) : MAX_DOWNLOAD_FILE_SIZE;
  if (options.enforcePhysicalContainment) {
    await assertWorkspacePathPhysicallyContained(ref, relativePath);
  }
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);

  if (options.enforcePhysicalContainment) {
    // Read through a descriptor that was opened and then proven to be inside the
    // root, and refuse a file another name shares (a hard link reads outside).
    const held = openContainedFileSync(await fs.realpath(root), abs, { rejectHardlinks: true });
    try {
      if (held.stat.size > refusedAbove) {
        throw new Error("workspace_file_too_large");
      }
      const described = {
        root,
        path: relative,
        fileName: path.basename(abs),
        mimeType: extensionMime(abs),
        size: held.stat.size,
      };
      if (held.stat.size <= maxBytes) {
        const raw = await readDescriptorRange(held.fd, 0, held.stat.size);
        return { ...described, sha256: createHash("sha256").update(raw).digest("hex"), truncated: false, bytes: raw };
      }
      const [preview, sha256] = await Promise.all([
        readDescriptorRange(held.fd, 0, Math.min(previewBytes, maxBytes)),
        hashDescriptor(held.fd, STREAM_CHUNK_BYTES),
      ]);
      return { ...described, sha256, truncated: true, bytes: preview };
    } finally {
      fsSync.closeSync(held.fd);
    }
  }

  const stat = await fs.stat(abs);
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }
  if (stat.size > refusedAbove) {
    throw new Error("workspace_file_too_large");
  }

  const common = {
    root,
    path: relative,
    fileName: path.basename(abs),
    mimeType: extensionMime(abs),
    size: stat.size,
  };

  if (stat.size <= maxBytes) {
    const raw = await fs.readFile(abs);
    return {
      ...common,
      sha256: createHash("sha256").update(raw).digest("hex"),
      truncated: false,
      bytes: raw,
    };
  }

  const [preview, sha256] = await Promise.all([
    readFilePrefix(abs, Math.min(previewBytes, maxBytes)),
    hashFileStreaming(abs),
  ]);
  return { ...common, sha256, truncated: true, bytes: preview };
}

/**
 * Resolve a workspace file to its validated absolute path, without reading it.
 *
 * Same containment, symlink and hard-link guarantees as the guarded read path
 * -- this is that path with the `readFileSync` removed. Callers that only need
 * to hand the file to something else (stage it, copy it, stream it) should use
 * this rather than materialising the bytes just to write them out again.
 *
 * Every caller hands the bytes on (PDF assets, workspace media references), so
 * a name another path shares is refused like the guarded download refuses it:
 * a hard link reads a file outside the root through a path inside it (sharing
 * security code review FB-A1, the transfer reader left by 3c19fd4edf).
 */
export async function resolveWorkspaceFileForTransfer(
  ref: WorkspaceRef,
  relativePath: string,
): Promise<{ root: string; path: string; absolutePath: string; fileName: string; mimeType: string; size: number }> {
  const { root } = resolveWorkspacePath(ref, relativePath);
  const expectedRoot = workspacePhysicalRootIdentity(root);
  const safe = resolveSafeExistingWorkspaceFileSync(ref, relativePath, expectedRoot, { rejectHardlinks: true });
  const stat = await fs.stat(safe.abs);
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }
  return {
    root: safe.root,
    path: safe.relative,
    absolutePath: safe.abs,
    fileName: path.basename(safe.abs),
    mimeType: extensionMime(safe.abs),
    size: stat.size,
  };
}

export type WorkspaceMutationBeforeCommit = () => void | Promise<void>;

type WorkspaceFileWriteResult = {
  root: string;
  path: string;
  fileName: string;
  size: number;
  modifiedAt: string;
};

/**
 * What a write should put on disk.
 *
 * `text` and `file` exist so callers can avoid the buffer -> base64 -> buffer
 * round trip that the `buffer` form forces on them. `file` never holds the
 * payload in this process at all: the copy happens kernel-side.
 */
export type WorkspaceWriteSource =
  | { kind: "buffer"; buffer: Buffer }
  | { kind: "text"; text: string }
  | { kind: "file"; sourcePath: string };

function writeSourceByteLength(source: WorkspaceWriteSource): number {
  switch (source.kind) {
    case "buffer":
      return source.buffer.length;
    case "text":
      return Buffer.byteLength(source.text, "utf-8");
    case "file":
      return fsSync.statSync(source.sourcePath).size;
  }
}

function lstatIfPresentSync(abs: string): fsSync.Stats | null {
  try {
    return fsSync.lstatSync(abs);
  } catch (error) {
    if (isMissingPathError(error)) {
      return null;
    }
    throw error;
  }
}

/**
 * The folder that holds `relativePath`, held open and proven to be under the
 * physical root, and a path to the entry inside it. An operation on the entry
 * name goes through the held folder, so a swap of any name above it for a link,
 * after the checks, cannot redirect it. The caller closes `pin`.
 */
function pinWorkspaceEntry(
  ref: WorkspaceRef,
  relativePath: string,
  expectedFolder: string,
): { pin: PinnedDirectory; entry: string; name: string } {
  const { root, abs } = resolveWorkspacePath(ref, relativePath);
  const pin = pinContainedDirectorySync(fsSync.realpathSync(root), path.dirname(abs), undefined, expectedFolder);
  const name = path.basename(abs);
  return { pin, entry: pin.entry(name), name };
}

/**
 * Where the folder that holds `relativePath` really is, read now. A caller that
 * has checked or decided something about the entry reads this at that moment
 * and hands it to `pinWorkspaceEntry`, which refuses if the folder it opens is
 * a different one by then (a name above it swapped for a link to somewhere
 * else, outside the root or inside it).
 */
function expectedFolderOf(ref: WorkspaceRef, relativePath: string): string {
  return physicalFolderOf(resolveWorkspacePath(ref, relativePath).abs);
}

/**
 * Like `pinWorkspaceEntry`, for a folder that may not exist yet (a copy or a
 * make-folder creates the missing part). The nearest folder that exists is held
 * open and proven inside the root; `through(...names)` is a path to `names`
 * under `dirAbs` that goes through it, `tail` the folders between the held one
 * and `dirAbs`, and `realDir` is where `dirAbs` is.
 */
function pinFolderForCreate(
  root: string,
  dirAbs: string,
  expectedRealDir: string,
): { pin: PinnedDirectory; through: (...names: string[]) => string; tail: string[]; realDir: string } {
  let existing = dirAbs;
  while (!lstatIfPresentSync(existing) && path.dirname(existing) !== existing) {
    existing = path.dirname(existing);
  }
  const pin = pinContainedDirectorySync(fsSync.realpathSync(root), existing);
  const tail = path.relative(existing, dirAbs).split(path.sep).filter(Boolean);
  const realDir = path.join(pin.real, ...tail);
  if (!isSamePath(expectedRealDir, realDir, { realpath: false })) {
    pin.close();
    throw new Error("invalid_workspace_path");
  }
  const through = (...names: string[]): string => {
    const [head, ...rest] = [...tail, ...names];
    return head === undefined ? pin.self : path.join(pin.entry(head), ...rest);
  };
  return { pin, through, tail, realDir };
}

/** Where the folder `dirAbs` really is, read now, for `pinFolderForCreate`. */
function expectedRealDirOf(dirAbs: string): string {
  return physicalFolderOf(path.join(dirAbs, "-"));
}

/** Make `dirAbs` and any missing folders above it, through the nearest existing folder held open. */
function mkdirContained(root: string, dirAbs: string): void {
  const target = pinFolderForCreate(root, dirAbs, expectedRealDirOf(dirAbs));
  try {
    fsSync.mkdirSync(target.through(), { recursive: true });
  } finally {
    target.pin.close();
  }
}

/** A guarded write lands only on a regular file that no other name shares. */
function assertGuardedWriteTargetSync(existing: fsSync.Stats | null): void {
  if (existing && (!existing.isFile() || existing.nlink > 1)) {
    throw new Error("invalid_workspace_path");
  }
}

function checkBaseHashSync(rootReal: string, targetPath: string, baseHash: string, newHash: string): boolean {
  let held: ReturnType<typeof openContainedFileSync>;
  try {
    held = openContainedFileSync(rootReal, targetPath, { noFollow: true, rejectHardlinks: true });
  } catch (error) {
    if (isMissingPathError(error)) {
      throw new Error("workspace_file_gone", { cause: error });
    }
    throw error;
  }
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(65536);
    for (let n = fsSync.readSync(held.fd, chunk, 0, chunk.length, null); n > 0; ) {
      hash.update(chunk.subarray(0, n));
      n = fsSync.readSync(held.fd, chunk, 0, chunk.length, null);
    }
    const current = hash.digest("hex");
    if (current === newHash) {
      return false;
    }
    if (current !== baseHash) {
      throw new Error("workspace_file_changed");
    }
    return true;
  } finally {
    fsSync.closeSync(held.fd);
  }
}

/**
 * Commit a write source for the guarded (beforeCommit) path. Kept synchronous
 * so it sits inside the assert-then-write window that path relies on.
 *
 * The bytes are staged beside the target in the parent's pinned real directory
 * and renamed into place (linked, when the target must not exist yet), and the
 * landed inode must be the staged one. Writing through the target's own path
 * would truncate whatever inode the name points at: a hard link to engram or
 * the live config (sharing security code review FB-A1), or a link a racing
 * `ln -s` swapped in after the containment check. An existing file's mode is
 * kept.
 */
function commitGuardedWriteSourceSync(
  ref: WorkspaceRef,
  relativePath: string,
  source: WorkspaceWriteSource,
  overwrite: boolean,
  expectedRoot: WorkspacePhysicalRootIdentity,
  baseHash?: string | null,
): void {
  const { relative } = resolveWorkspacePath(ref, relativePath);
  if (!relative) {
    throw new Error("invalid_workspace_path");
  }
  const parentRelative = path.dirname(relative);
  const expectedParent = resolveSafeExistingWorkspaceDirectorySync(
    ref,
    parentRelative === "." ? undefined : parentRelative,
    expectedRoot,
  ).identity;
  const basename = path.basename(relative);
  // The parent is held open from here: the staged file, the rename and the
  // landed check all go through it, so a swap of a folder above it after the
  // checks cannot send the write elsewhere.
  const pin = pinContainedDirectorySync(expectedRoot.realPath, expectedParent.realPath, {
    dev: expectedParent.device,
    ino: expectedParent.inode,
  });
  try {
    commitGuardedWriteThroughPin(
      ref,
      relativePath,
      source,
      overwrite && baseHash !== null,
      expectedRoot,
      expectedParent,
      pin,
      basename,
      baseHash,
    );
  } finally {
    pin.close();
  }
}

function commitGuardedWriteThroughPin(
  ref: WorkspaceRef,
  relativePath: string,
  source: WorkspaceWriteSource,
  overwrite: boolean,
  expectedRoot: WorkspacePhysicalRootIdentity,
  expectedParent: WorkspaceDirectoryIdentity,
  pin: PinnedDirectory,
  basename: string,
  baseHash?: string | null,
): void {
  const existing = lstatIfPresentSync(pin.entry(basename));
  assertGuardedWriteTargetSync(existing);
  if (existing && !overwrite) {
    throw new Error("workspace_file_exists");
  }
  const expectedHash = typeof baseHash === "string" ? baseHash : undefined;
  const newHash =
    expectedHash && source.kind === "buffer" ? createHash("sha256").update(source.buffer).digest("hex") : undefined;
  const matchesBase = (target: string) =>
    !expectedHash || !newHash || checkBaseHashSync(expectedRoot.realPath, target, expectedHash, newHash);
  if (!matchesBase(pin.entry(basename))) {
    return;
  }
  const staged = pin.entry(`.${basename}.${process.pid}.${randomUUID()}.writing`);
  try {
    if (source.kind === "file") {
      // copyFileSync streams kernel-side: O(1) memory in this process
      // regardless of file size.
      fsSync.copyFileSync(source.sourcePath, staged, fsSync.constants.COPYFILE_EXCL);
    } else if (source.kind === "text") {
      fsSync.writeFileSync(staged, source.text, { encoding: "utf-8", flag: "wx" });
    } else {
      fsSync.writeFileSync(staged, source.buffer, { flag: "wx" });
    }
    if (existing) {
      fsSync.chmodSync(staged, existing.mode & 0o7777);
    }
    const stagedStat = fsSync.lstatSync(staged);
    // Re-checks the name and the parent's identity; the write itself lands
    // through the pinned parent.
    resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
    const commitTarget = pin.entry(basename);
    assertGuardedWriteTargetSync(lstatIfPresentSync(commitTarget));
    if (!matchesBase(commitTarget)) {
      return;
    }
    if (overwrite) {
      fsSync.renameSync(staged, commitTarget);
    } else {
      try {
        fsSync.linkSync(staged, commitTarget);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new Error("workspace_file_exists", { cause: error });
        }
        throw error;
      }
    }
    const landed = fsSync.lstatSync(commitTarget);
    if (!landed.isFile() || landed.dev !== stagedStat.dev || landed.ino !== stagedStat.ino) {
      throw new Error("workspace_upload_commit_mismatch");
    }
  } finally {
    // Gone after a rename; still there after a link or a failure. Unlinking
    // never follows a link, so a name swapped in here is all it removes.
    try {
      fsSync.unlinkSync(staged);
    } catch {
      // Already moved into place, or never created.
    }
  }
}

async function writeWorkspaceFileFromRaw(
  ref: WorkspaceRef,
  relativePath: string,
  source: WorkspaceWriteSource,
  overwrite: boolean,
  beforeCommit?: WorkspaceMutationBeforeCommit,
  baseHash?: string | null,
): Promise<WorkspaceFileWriteResult> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);

  if (writeSourceByteLength(source) > MAX_UPLOAD_FILE_SIZE) {
    throw new Error("workspace_upload_too_large");
  }

  const parentDir = path.dirname(abs);
  if (!beforeCommit) {
    await fs.mkdir(parentDir, { recursive: true });
  }

  if (!overwrite && !beforeCommit) {
    try {
      await fs.stat(abs);
      throw new Error("workspace_file_exists");
    } catch (error) {
      if (error instanceof Error && error.message === "workspace_file_exists") {
        throw error;
      }
      // File doesn't exist, continue.
    }
  }

  if (beforeCommit) {
    const expectedRoot = workspacePhysicalRootIdentity(root);
    await beforeCommit();
    assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
      allowMissing: true,
      rejectSymlinks: true,
      expectedRoot,
    });
    if (typeof baseHash === "string" && !lstatIfPresentSync(parentDir)?.isDirectory()) {
      throw new Error("workspace_file_gone");
    }
    mkdirContained(root, parentDir);
    assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
      allowMissing: true,
      rejectSymlinks: true,
      expectedRoot,
    });
    commitGuardedWriteSourceSync(ref, relativePath, source, overwrite, expectedRoot, baseHash);
    const stat = fsSync.statSync(abs);
    return {
      root,
      path: relative,
      fileName: path.basename(abs),
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    };
  }

  if (source.kind === "file") {
    await fs.copyFile(source.sourcePath, abs);
  } else if (source.kind === "text") {
    await fs.writeFile(abs, source.text, "utf-8");
  } else {
    await fs.writeFile(abs, source.buffer);
  }
  const stat = await fs.stat(abs);
  return {
    root,
    path: relative,
    fileName: path.basename(abs),
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

export async function writeWorkspaceFileFromBase64(
  ref: WorkspaceRef,
  relativePath: string,
  contentBase64: string,
  overwrite = true,
  beforeCommit?: WorkspaceMutationBeforeCommit,
  options?: { baseHash?: string | null },
): Promise<WorkspaceFileWriteResult> {
  return writeWorkspaceFileFromRaw(
    ref,
    relativePath,
    { kind: "buffer", buffer: Buffer.from(contentBase64, "base64") },
    overwrite,
    beforeCommit ?? (options?.baseHash !== undefined ? () => undefined : undefined),
    options?.baseHash,
  );
}

export async function writeWorkspaceFileFromBuffer(
  ref: WorkspaceRef,
  relativePath: string,
  raw: Buffer,
  overwrite = true,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<WorkspaceFileWriteResult> {
  return writeWorkspaceFileFromRaw(ref, relativePath, { kind: "buffer", buffer: raw }, overwrite, beforeCommit);
}

/**
 * Write UTF-8 text without the base64 round trip.
 *
 * The buffer -> base64 -> buffer path costs roughly 3.3x the payload in
 * transient off-heap allocation for no benefit when the caller already holds a
 * string. Byte-identical on disk to encoding the same string yourself.
 */
export async function writeWorkspaceFileFromText(
  ref: WorkspaceRef,
  relativePath: string,
  text: string,
  overwrite = true,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<WorkspaceFileWriteResult> {
  return writeWorkspaceFileFromRaw(ref, relativePath, { kind: "text", text }, overwrite, beforeCommit);
}

/**
 * Write by copying an existing file, without holding its bytes in this process.
 *
 * This is the path for genuinely large payloads: a 500 MB write costs the
 * runtime O(0) of its own memory rather than O(file size).
 */
export async function writeWorkspaceFileFromPath(
  ref: WorkspaceRef,
  relativePath: string,
  sourcePath: string,
  overwrite = true,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<WorkspaceFileWriteResult> {
  return writeWorkspaceFileFromRaw(ref, relativePath, { kind: "file", sourcePath }, overwrite, beforeCommit);
}

type ExistingUploadTarget = "missing" | "identical" | "different";
type UploadFileIdentity = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function sameUploadFileIdentity(left: UploadFileIdentity, right: UploadFileIdentity): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

function sameUploadFileNode(left: UploadFileIdentity, right: UploadFileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function uploadTargetPathIdentity(
  targetPath: string,
  expected: UploadFileIdentity,
): Promise<"missing" | "same" | "different"> {
  let current;
  try {
    current = await fs.lstat(targetPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return "missing";
    }
    throw error;
  }
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.size !== expected.size ||
    current.mtimeMs !== expected.mtimeMs ||
    current.ctimeMs !== expected.ctimeMs
  ) {
    return "different";
  }
  return "same";
}

async function compareExistingUploadTarget(sourcePath: string, targetPath: string): Promise<ExistingUploadTarget> {
  let targetPathStat;
  try {
    targetPathStat = await fs.lstat(targetPath);
  } catch (error) {
    if (isMissingPathError(error)) {
      return "missing";
    }
    throw error;
  }
  if (!targetPathStat.isFile() || targetPathStat.isSymbolicLink()) {
    return "different";
  }

  const noFollowFlag = typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0;
  const readFlags = fsSync.constants.O_RDONLY | noFollowFlag;
  const sourceHandle = await fs.open(sourcePath, readFlags);
  let targetHandle;
  try {
    targetHandle = await fs.open(targetPath, readFlags);
  } catch (error) {
    await sourceHandle.close().catch(() => undefined);
    if (isMissingPathError(error)) {
      return "missing";
    }
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      return "different";
    }
    throw error;
  }
  try {
    const [sourceStat, targetStat] = await Promise.all([sourceHandle.stat(), targetHandle.stat()]);
    if (!sourceStat.isFile() || !targetStat.isFile() || sourceStat.size !== targetStat.size) {
      return "different";
    }
    if (sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino) {
      const identity = await uploadTargetPathIdentity(targetPath, targetStat);
      return identity === "same" ? "identical" : identity;
    }

    const sourceBuffer = Buffer.allocUnsafe(64 * 1024);
    const targetBuffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < sourceStat.size) {
      const length = Math.min(sourceBuffer.length, sourceStat.size - position);
      const [sourceRead, targetRead] = await Promise.all([
        sourceHandle.read(sourceBuffer, 0, length, position),
        targetHandle.read(targetBuffer, 0, length, position),
      ]);
      if (
        sourceRead.bytesRead !== targetRead.bytesRead ||
        !sourceBuffer.subarray(0, sourceRead.bytesRead).equals(targetBuffer.subarray(0, targetRead.bytesRead))
      ) {
        return "different";
      }
      if (sourceRead.bytesRead === 0) {
        return "different";
      }
      position += sourceRead.bytesRead;
    }

    const identity = await uploadTargetPathIdentity(targetPath, targetStat);
    return identity === "same" ? "identical" : identity;
  } finally {
    await Promise.allSettled([sourceHandle.close(), targetHandle.close()]);
  }
}

function workspaceUploadCommitTempPath(targetPath: string, sourcePath: string): string {
  const sourceKey = createHash("sha256").update(path.resolve(sourcePath)).digest("hex").slice(0, 16);
  return path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${sourceKey}.uploading`);
}

/** Prepare complete bytes beside the destination without exposing them there. */
async function prepareWorkspaceUploadCommitFile(
  sourcePath: string,
  temporaryPath: string,
  expectedSource: UploadFileIdentity,
): Promise<UploadFileIdentity> {
  const existing = await compareExistingUploadTarget(sourcePath, temporaryPath);
  if (existing === "identical") {
    const [currentSource, temporary] = await Promise.all([fs.lstat(sourcePath), fs.lstat(temporaryPath)]);
    if (!sameUploadFileIdentity(currentSource, expectedSource)) {
      throw new Error("workspace_upload_commit_mismatch");
    }
    return temporary;
  }
  if (existing === "different") {
    await fs.rm(temporaryPath, { force: true });
  }

  await fs.copyFile(sourcePath, temporaryPath, fsSync.constants.COPYFILE_EXCL);
  const [currentSource, temporary] = await Promise.all([fs.lstat(sourcePath), fs.lstat(temporaryPath)]);
  if (
    !currentSource.isFile() ||
    currentSource.isSymbolicLink() ||
    !sameUploadFileIdentity(currentSource, expectedSource) ||
    !temporary.isFile() ||
    temporary.isSymbolicLink() ||
    temporary.size !== expectedSource.size
  ) {
    throw new Error("workspace_upload_commit_mismatch");
  }
  return temporary;
}

/** Publish one complete inode atomically, without replacing a concurrent file. */
async function publishWorkspaceUploadMissingOnly(
  sourcePath: string,
  publicationPath: string,
  targetPath: string,
): Promise<"published" | "identical"> {
  try {
    fsSync.linkSync(publicationPath, targetPath);
    return "published";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    if ((await compareExistingUploadTarget(sourcePath, targetPath)) === "identical") {
      return "identical";
    }
    throw new Error("workspace_file_exists", { cause: error });
  }
}

function resolveWorkspaceUploadCommitTargetSync(
  ref: WorkspaceRef,
  relativePath: string,
  expectedRoot: WorkspacePhysicalRootIdentity,
  expectedParent: WorkspaceDirectoryIdentity,
): string {
  const target = resolveWorkspacePath(ref, relativePath);
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  const parentRelative = path.dirname(target.relative);
  const parent = resolveSafeExistingWorkspaceDirectorySync(
    ref,
    parentRelative === "." ? undefined : parentRelative,
    expectedRoot,
  );
  if (!sameDirectoryIdentity(expectedParent, parent.identity)) {
    throw new Error("workspace_directory_parent_changed");
  }
  return path.join(parent.identity.realPath, path.basename(target.abs));
}

function assertPreparedWorkspaceUploadCommitFileSync(temporaryPath: string, expected: UploadFileIdentity): void {
  const current = fsSync.lstatSync(temporaryPath);
  if (!current.isFile() || current.isSymbolicLink() || !sameUploadFileIdentity(expected, current)) {
    throw new Error("workspace_upload_commit_mismatch");
  }
}

export async function writeWorkspaceFileFromLocalPath(
  ref: WorkspaceRef,
  relativePath: string,
  sourcePath: string,
  overwrite = true,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<WorkspaceFileWriteResult> {
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  const sourceStat = await fs.lstat(sourcePath);

  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error("workspace_upload_source_invalid");
  }
  if (sourceStat.size > MAX_UPLOAD_FILE_SIZE) {
    throw new Error("workspace_upload_too_large");
  }
  if (!relative) {
    throw new Error("invalid_workspace_path");
  }

  const expectedRoot = workspacePhysicalRootIdentity(root);
  const parentDir = path.dirname(abs);
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  mkdirContained(root, parentDir);
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  const parentRelative = path.dirname(relative);
  const expectedParent = resolveSafeExistingWorkspaceDirectorySync(
    ref,
    parentRelative === "." ? undefined : parentRelative,
    expectedRoot,
  ).identity;
  const guardedTargetPath = path.join(expectedParent.realPath, path.basename(abs));
  const temporaryPath = workspaceUploadCommitTempPath(guardedTargetPath, sourcePath);
  let prepared: UploadFileIdentity | undefined;
  try {
    const existing = await compareExistingUploadTarget(sourcePath, guardedTargetPath);
    if (existing === "identical") {
      const commitTargetPath = resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
      const stat = fsSync.statSync(commitTargetPath);
      return {
        root,
        path: relative,
        fileName: path.basename(abs),
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      };
    }
    if (existing === "different" && !overwrite) {
      throw new Error("workspace_file_exists");
    }

    resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
    prepared = await prepareWorkspaceUploadCommitFile(sourcePath, temporaryPath, sourceStat);
    await beforeCommit?.();
    const commitTargetPath = resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
    assertPreparedWorkspaceUploadCommitFileSync(temporaryPath, prepared);
    if (!overwrite) {
      const publication = await publishWorkspaceUploadMissingOnly(sourcePath, temporaryPath, commitTargetPath);
      if (publication === "published") {
        const publicationStat = fsSync.lstatSync(temporaryPath);
        const targetStat = fsSync.lstatSync(commitTargetPath);
        if (
          !targetStat.isFile() ||
          targetStat.isSymbolicLink() ||
          publicationStat.dev !== targetStat.dev ||
          publicationStat.ino !== targetStat.ino ||
          targetStat.size !== sourceStat.size
        ) {
          throw new Error("workspace_upload_commit_mismatch");
        }
      }
    } else {
      fsSync.renameSync(temporaryPath, commitTargetPath);
      const targetStat = fsSync.lstatSync(commitTargetPath);
      if (
        !targetStat.isFile() ||
        targetStat.isSymbolicLink() ||
        prepared.dev !== targetStat.dev ||
        prepared.ino !== targetStat.ino ||
        targetStat.size !== sourceStat.size
      ) {
        throw new Error("workspace_upload_commit_mismatch");
      }
    }
    const finalTargetPath = resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
    const stat = fsSync.statSync(finalTargetPath);
    return {
      root,
      path: relative,
      fileName: path.basename(abs),
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    };
  } finally {
    if (prepared) {
      try {
        resolveWorkspaceUploadCommitTargetSync(ref, relativePath, expectedRoot, expectedParent);
        const currentTemporary = fsSync.lstatSync(temporaryPath);
        if (
          currentTemporary.isFile() &&
          !currentTemporary.isSymbolicLink() &&
          sameUploadFileNode(prepared, currentTemporary)
        ) {
          fsSync.unlinkSync(temporaryPath);
        }
      } catch {
        // A rebound parent or replaced staging path must not be followed during cleanup.
      }
    }
  }
}

export async function deleteWorkspacePath(ref: WorkspaceRef, relativePath: string): Promise<void> {
  const { relative } = resolveWorkspacePath(ref, relativePath);
  // A recursive remove of `""`, `.` or `x/..` is a remove of the whole
  // Workspace. The file browser's guard refuses it first; this is the floor.
  if (!relative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  // Read before the first await: the caller matched its protection list against
  // this folder in the same tick, and the pin refuses a different one.
  const expectedFolder = expectedFolderOf(ref, relativePath);
  await assertWorkspaceParentPhysicallyContained(ref, relativePath);
  const { pin, name } = pinWorkspaceEntry(ref, relativePath, expectedFolder);
  try {
    // Never `fs.rm(..., { recursive: true })`: it removes each child by its
    // joined path, so a child folder swapped for a link mid-delete is followed
    // out of the Workspace (#151, `pinned-tree.ts`).
    await removePinnedTree(pin, [name]);
  } finally {
    pin.close();
  }
}

async function resolveSafeExistingWorkspaceFile(
  ref: WorkspaceRef,
  relativePath: string,
): Promise<{ root: string; rootReal: string; abs: string; relative: string }> {
  const resolved = resolveWorkspacePath(ref, relativePath);
  const rootReal = await fs.realpath(resolved.root);
  const stat = await fs.lstat(resolved.abs);
  if (stat.isSymbolicLink()) {
    throw new Error("workspace_file_symlink_not_allowed");
  }
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }
  const fileReal = await fs.realpath(resolved.abs);
  if (!physicalPathIsWithin(rootReal, fileReal)) {
    throw new Error("invalid_workspace_path");
  }
  return { ...resolved, rootReal };
}

function resolveSafeExistingWorkspaceFileSync(
  ref: WorkspaceRef,
  relativePath: string,
  expectedRoot?: WorkspacePhysicalRootIdentity,
  options: { rejectHardlinks?: boolean } = {},
): { root: string; rootReal: string; abs: string; relative: string } {
  const resolved = resolveWorkspacePath(ref, relativePath);
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    rejectSymlinks: true,
    expectedRoot,
  });
  const rootReal = fsSync.realpathSync(resolved.root);
  const stat = fsSync.lstatSync(resolved.abs);
  if (stat.isSymbolicLink()) {
    throw new Error("workspace_file_symlink_not_allowed");
  }
  if (!stat.isFile()) {
    throw new Error("workspace_path_not_file");
  }
  // A reader of the bytes refuses a name another path shares: a hard link
  // reads a file outside the root through a path inside it (FB-A1). Delete
  // and move change only the name, so they do not ask.
  if (options.rejectHardlinks && stat.nlink > 1) {
    throw new Error("invalid_workspace_path");
  }
  const fileReal = fsSync.realpathSync(resolved.abs);
  if (!physicalPathIsWithin(rootReal, fileReal)) {
    throw new Error("invalid_workspace_path");
  }
  return { ...resolved, rootReal };
}

type WorkspaceDirectoryIdentity = {
  realPath: string;
  device: number;
  inode: number;
};

function directoryIdentitySync(abs: string): WorkspaceDirectoryIdentity {
  const realPath = fsSync.realpathSync(abs);
  const stat = fsSync.statSync(realPath);
  if (!stat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }
  return { realPath, device: stat.dev, inode: stat.ino };
}

function sameDirectoryIdentity(expected: WorkspaceDirectoryIdentity, actual: WorkspaceDirectoryIdentity): boolean {
  return (
    physicalPathsEqual(expected.realPath, actual.realPath) &&
    expected.device === actual.device &&
    expected.inode === actual.inode
  );
}

async function resolveSafeExistingWorkspaceDirectory(
  ref: WorkspaceRef,
  relativePath?: string,
): Promise<{
  root: string;
  rootReal: string;
  abs: string;
  relative: string;
  identity: WorkspaceDirectoryIdentity;
}> {
  const resolved = resolveWorkspacePath(ref, relativePath);
  await assertWorkspacePathPhysicallyContained(ref, relativePath, { rejectSymlinks: true });
  const stat = await fs.lstat(resolved.abs);
  if (stat.isSymbolicLink()) {
    throw new Error("workspace_directory_symlink_not_allowed");
  }
  if (!stat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }
  const rootReal = fsSync.realpathSync(resolved.root);
  const identity = directoryIdentitySync(resolved.abs);
  if (!physicalPathIsWithin(rootReal, identity.realPath)) {
    throw new Error("invalid_workspace_path");
  }
  return { ...resolved, rootReal, identity };
}

function resolveSafeExistingWorkspaceDirectorySync(
  ref: WorkspaceRef,
  relativePath: string | undefined,
  expectedRoot: WorkspacePhysicalRootIdentity,
): {
  root: string;
  rootReal: string;
  abs: string;
  relative: string;
  identity: WorkspaceDirectoryIdentity;
} {
  const resolved = resolveWorkspacePath(ref, relativePath);
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    rejectSymlinks: true,
    expectedRoot,
  });
  const stat = fsSync.lstatSync(resolved.abs);
  if (stat.isSymbolicLink()) {
    throw new Error("workspace_directory_symlink_not_allowed");
  }
  if (!stat.isDirectory()) {
    throw new Error("workspace_path_not_directory");
  }
  const rootReal = fsSync.realpathSync(resolved.root);
  const identity = directoryIdentitySync(resolved.abs);
  if (!physicalPathIsWithin(rootReal, identity.realPath)) {
    throw new Error("invalid_workspace_path");
  }
  return { ...resolved, rootReal, identity };
}

function assertWorkspacePathMissingSync(abs: string, code = "workspace_path_exists"): void {
  try {
    fsSync.lstatSync(abs);
    throw new Error(code);
  } catch (error) {
    if (error instanceof Error && error.message === code) {
      throw error;
    }
    if (!isMissingPathError(error)) {
      throw error;
    }
  }
}

/** Create one exact directory. Its parent must already exist; recursive
 * creation and symlink traversal are deliberately excluded. */
export async function createWorkspaceDirectory(
  ref: WorkspaceRef,
  relativePath: string,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<{ path: string }> {
  const target = resolveWorkspacePath(ref, relativePath);
  if (!target.relative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  await assertWorkspacePathPhysicallyContained(ref, relativePath, {
    allowMissing: true,
    rejectSymlinks: true,
  });
  const parentRelative = path.dirname(target.relative);
  const parent = await resolveSafeExistingWorkspaceDirectory(ref, parentRelative === "." ? undefined : parentRelative);
  assertWorkspacePathMissingSync(target.abs);
  const expectedRoot = workspacePhysicalRootIdentity(target.root);
  const expectedParent = parent.identity;

  await beforeCommit?.();
  assertWorkspacePathPhysicallyContainedSync(ref, relativePath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  const commitParent = resolveSafeExistingWorkspaceDirectorySync(
    ref,
    parentRelative === "." ? undefined : parentRelative,
    expectedRoot,
  );
  if (!sameDirectoryIdentity(expectedParent, commitParent.identity)) {
    throw new Error("workspace_directory_parent_changed");
  }
  assertWorkspacePathMissingSync(target.abs);
  const { pin, entry } = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
  try {
    fsSync.mkdirSync(entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("workspace_path_exists", { cause: error });
    }
    throw error;
  } finally {
    pin.close();
  }
  return { path: target.relative };
}

/** Delete one exact empty directory. The non-recursive operating-system
 * primitive remains the final guard against concurrent content creation. */
export async function deleteWorkspaceDirectory(
  ref: WorkspaceRef,
  relativePath: string,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<{ path: string }> {
  const source = await resolveSafeExistingWorkspaceDirectory(ref, relativePath);
  if (!source.relative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  if ((await fs.readdir(source.abs)).length > 0) {
    throw new Error("workspace_directory_not_empty");
  }
  const expectedRoot = workspacePhysicalRootIdentity(source.root);
  const expectedDirectory = source.identity;

  await beforeCommit?.();
  const commitSource = resolveSafeExistingWorkspaceDirectorySync(ref, relativePath, expectedRoot);
  if (!sameDirectoryIdentity(expectedDirectory, commitSource.identity)) {
    throw new Error("workspace_directory_changed");
  }
  if (fsSync.readdirSync(commitSource.abs).length > 0) {
    throw new Error("workspace_directory_not_empty");
  }
  const { pin, entry } = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
  try {
    fsSync.rmdirSync(entry);
  } finally {
    pin.close();
  }
  return { path: commitSource.relative };
}

/**
 * Delete one directory and everything inside it.
 *
 * The agent-facing file tool could delete single files only while the operator
 * RPC `workspace.files.delete` has always been recursive, so an agent could
 * create a directory tree it had no supported way to remove: the 2026-09-04
 * shakedown of tenant-1a2b3c4e left a 1.2 MB flow source tree and three job output
 * directories behind for exactly that reason (finding F5), and the operator had
 * to sweep them over the RPC.
 *
 * The guards are the directory ones: physical containment, no symlinked
 * component, never the guarded root, and the directory identity is revalidated
 * at the commit boundary so a tree swapped underneath us is not the tree that
 * gets removed. The delete itself walks held folders and never follows a link
 * (`removePinnedTree`, #151), so a child folder swapped for a link mid-delete
 * is not followed either. `entries` counts the folder's own names as it was
 * removed. WHAT may be deleted -- structural files, a protected subtree -- is
 * the caller's guard, because it needs the Workspace record.
 */
export async function deleteWorkspaceTree(
  ref: WorkspaceRef,
  relativePath: string,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<{ path: string; entries: number }> {
  const source = await resolveSafeExistingWorkspaceDirectory(ref, relativePath);
  if (!source.relative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  const expectedRoot = workspacePhysicalRootIdentity(source.root);
  const expectedDirectory = source.identity;

  await beforeCommit?.();
  const commitSource = resolveSafeExistingWorkspaceDirectorySync(ref, relativePath, expectedRoot);
  if (!sameDirectoryIdentity(expectedDirectory, commitSource.identity)) {
    throw new Error("workspace_directory_changed");
  }
  const { pin, name } = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
  try {
    const removed = await removePinnedTree(pin, [name], {
      expected: { dev: commitSource.identity.device, ino: commitSource.identity.inode },
    });
    return { path: commitSource.relative, entries: removed.entries };
  } finally {
    pin.close();
  }
}

/** Delete one regular file. Symlinks and directories are refused here; a
 * directory tree goes through `deleteWorkspaceTree`, which asks the caller's
 * guards first. */
export async function deleteWorkspaceFile(
  ref: WorkspaceRef,
  relativePath: string,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<{ path: string }> {
  const source = await resolveSafeExistingWorkspaceFile(ref, relativePath);
  if (beforeCommit) {
    const expectedRoot = workspacePhysicalRootIdentity(source.root);
    await beforeCommit();
    const commitSource = resolveSafeExistingWorkspaceFileSync(ref, relativePath, expectedRoot);
    const { pin, entry } = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
    try {
      fsSync.unlinkSync(entry);
    } finally {
      pin.close();
    }
    return { path: commitSource.relative };
  }
  const { pin, entry } = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
  try {
    await fs.unlink(entry);
  } finally {
    pin.close();
  }
  return { path: source.relative };
}

/**
 * Move or rename one regular file to an exact path in the same guarded Workspace
 * subtree. Existing destinations and symlink escapes fail closed.
 *
 * The order is: resolve and check both ends and the destination's free name,
 * run the caller's guard, check again where nothing can interleave, and only
 * then create the destination's folders and rename. Every refusal comes before
 * the first change, so a refused move leaves the workspace as it found it.
 */
export async function moveWorkspaceFile(
  ref: WorkspaceRef,
  relativePath: string,
  destinationPath: string,
  beforeCommit?: WorkspaceMutationBeforeCommit,
): Promise<{ from: string; path: string }> {
  const source = await resolveSafeExistingWorkspaceFile(ref, relativePath);
  const destination = resolveWorkspacePath(ref, destinationPath);
  if (!destination.relative) {
    throw new Error("invalid_destination");
  }
  await assertWorkspacePathPhysicallyContained(ref, destinationPath, { allowMissing: true, rejectSymlinks: true });
  assertWorkspacePathMissingSync(destination.abs, "workspace_file_exists");
  const expectedRoot = workspacePhysicalRootIdentity(source.root);
  await beforeCommit?.();
  const commitSource = resolveSafeExistingWorkspaceFileSync(ref, relativePath, expectedRoot);
  assertWorkspacePathPhysicallyContainedSync(ref, destinationPath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  assertWorkspacePathMissingSync(destination.abs, "workspace_file_exists");
  mkdirContained(source.root, path.dirname(destination.abs));
  assertWorkspacePathPhysicallyContainedSync(ref, destinationPath, {
    allowMissing: true,
    rejectSymlinks: true,
    expectedRoot,
  });
  const from = pinWorkspaceEntry(ref, relativePath, expectedFolderOf(ref, relativePath));
  try {
    const to = pinWorkspaceEntry(ref, destinationPath, expectedFolderOf(ref, destinationPath));
    try {
      assertWorkspacePathMissingSync(to.entry, "workspace_file_exists");
      fsSync.renameSync(from.entry, to.entry);
    } finally {
      to.pin.close();
    }
  } finally {
    from.pin.close();
  }
  return { from: commitSource.relative, path: destination.relative };
}

export async function renameWorkspacePath(
  ref: WorkspaceRef,
  relativePath: string,
  newName: string,
): Promise<{ path: string }> {
  if (!newName || newName.includes("/") || newName.includes("\\")) {
    throw new Error("invalid_name");
  }
  const { abs, root } = resolveWorkspacePath(ref, relativePath);
  // Read before the first await, in the tick the caller's protection check ran in.
  const expectedFolder = expectedFolderOf(ref, relativePath);
  const parentDir = path.dirname(abs);
  const destAbs = path.join(parentDir, newName);
  // Safety: the destination must stay PHYSICALLY inside the workspace root.
  // A bare `destAbs.startsWith(root)` is a string test: it accepts a sibling
  // root that shares the prefix, and it sees nothing through a symlink, so a
  // rename under a symlinked parent would move the file out of the workspace
  // while the string still read as contained. This is the same realpath guard
  // every other mutation here applies; the refusal keeps the `invalid_name`
  // that callers already handle, so only the reach of the check changes.
  // The entry's own folder gets the same check, with the same refusal.
  try {
    await assertWorkspaceParentPhysicallyContained(ref, relativePath);
    await assertWorkspacePathPhysicallyContained(ref, path.relative(root, destAbs), {
      allowMissing: true,
    });
  } catch {
    throw new Error("invalid_name");
  }
  try {
    await fs.stat(destAbs);
    throw new Error("name_exists");
  } catch (err) {
    if (err instanceof Error && err.message === "name_exists") {
      throw err;
    }
  }
  const { pin, entry } = pinWorkspaceEntry(ref, relativePath, expectedFolder);
  try {
    await fs.rename(entry, pin.entry(newName));
  } finally {
    pin.close();
  }
  const destRel = toPosixSeparators(path.relative(root, destAbs));
  return { path: destRel };
}

export async function moveWorkspacePath(
  ref: WorkspaceRef,
  relativePath: string,
  destRelativePath: string,
): Promise<{ path: string }> {
  const { abs: srcAbs, root } = resolveWorkspacePath(ref, relativePath);
  const { abs: destAbs } = resolveWorkspacePath(ref, destRelativePath);
  // Read before the first await, in the tick the caller's protection check ran in.
  const expectedFolder = expectedFolderOf(ref, relativePath);
  const expectedInto = expectedRealDirOf(destAbs);
  // Both ends are resolved: the entry's folder, and the folder it moves into.
  await assertWorkspaceParentPhysicallyContained(ref, relativePath);
  await assertWorkspacePathPhysicallyContained(ref, destRelativePath, { allowMissing: true });
  // destRelativePath should be the target directory; move src into it
  const destFile = path.join(destAbs, path.basename(srcAbs));
  if (!destFile.startsWith(root)) {
    throw new Error("invalid_destination");
  }
  // Prevent moving into own subtree
  if (destFile.startsWith(srcAbs + path.sep) || destFile === srcAbs) {
    throw new Error("invalid_destination");
  }
  try {
    await fs.stat(destFile);
    throw new Error("name_exists");
  } catch (err) {
    if (err instanceof Error && (err.message === "name_exists" || err.message === "invalid_destination")) {
      throw err;
    }
  }
  const from = pinWorkspaceEntry(ref, relativePath, expectedFolder);
  try {
    // The destination folder is made, as `moveWorkspaceFile` and a copy make it,
    // through the nearest existing folder held open. Source refusals all come first.
    mkdirContained(root, destAbs);
    const into = pinContainedDirectorySync(fsSync.realpathSync(root), destAbs, undefined, expectedInto);
    try {
      await fs.rename(from.entry, into.entry(path.basename(srcAbs)));
    } finally {
      into.close();
    }
  } finally {
    from.pin.close();
  }
  const destRel = toPosixSeparators(path.relative(root, destFile));
  return { path: destRel };
}

/**
 * Copy a file or directory from one workspace to another (or within the same workspace).
 * Uses recursive copy. Works across filesystem mount points (unlike fs.rename).
 */
export async function copyWorkspacePath(
  srcRef: WorkspaceRef,
  srcRelativePath: string,
  destRef: WorkspaceRef,
  destRelativePath: string,
): Promise<{ path: string }> {
  const expectedFrom = expectedFolderOf(srcRef, srcRelativePath);
  // A copy reads its source, so a source that links out of its root would bring
  // outside bytes into this Workspace, where they can be downloaded.
  await assertWorkspacePathPhysicallyContained(srcRef, srcRelativePath);
  const { abs: srcAbs, relative: srcRelative } = resolveWorkspacePath(srcRef, srcRelativePath);
  // Copying the source root would carry the whole Workspace, or a basePath's
  // whole subtree, into the destination, and into itself when the two are one.
  if (!srcRelative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  await assertWorkspacePathPhysicallyContained(destRef, destRelativePath, { allowMissing: true });
  const { abs: destDir, root: destRoot } = resolveWorkspacePath(destRef, destRelativePath);
  const expectedInto = expectedRealDirOf(destDir);
  const name = path.basename(srcAbs);
  const destFile = path.join(destDir, name);
  if (!destFile.startsWith(destRoot)) {
    throw new Error("invalid_destination");
  }
  // Pasted into its own folder, a copy is a duplicate and takes the next free
  // `name (copy)`, as a file manager names one; anywhere else a taken name
  // refuses. The look at the source only picks the names' shape.
  const besideItself = isSamePath(path.dirname(srcAbs), destDir);
  const names = besideItself ? duplicateNames(name, (await fs.lstat(srcAbs)).isDirectory()) : [name];
  if (!besideItself) {
    try {
      await fs.stat(destFile);
      throw new Error("name_exists");
    } catch (err) {
      if (err instanceof Error && (err.message === "name_exists" || err.message === "invalid_destination")) {
        throw err;
      }
    }
  }
  // Both folders are pinned and proven inside their roots, and the copy reads
  // and writes through them (#151), so a folder swapped for a link mid-copy is
  // neither read through nor written through.
  const from = pinWorkspaceEntry(srcRef, srcRelativePath, expectedFrom);
  try {
    const into = pinFolderForCreate(destRoot, destDir, expectedInto);
    try {
      const copiedAs = await copyIntoPinnedFolder(from, into, srcRelative, names);
      return { path: toPosixSeparators(path.relative(destRoot, path.join(destDir, copiedAs))) };
    } finally {
      into.pin.close();
    }
  } finally {
    from.pin.close();
  }
}

/**
 * Copy the entry `from` holds into the folder `into` holds, under the first of
 * `names` not taken (a taken one answers EEXIST and is passed over; the last
 * one's refusal stands), through the held folders (`copyPinnedTree`): nothing is read or written
 * through a link, and a regular file another name shares refuses, since a copy
 * reads the bytes and a hard link reads a file outside the workspace through a
 * name inside it. A refused copy removes what it had made; the destination did
 * not exist when the copy began. A refused entry is named by its path in the
 * source workspace (`sourcePath` is the copied entry's), so the operator learns
 * which file stopped the copy.
 */
async function copyIntoPinnedFolder(
  from: { pin: PinnedDirectory; name: string },
  into: { pin: PinnedDirectory; tail: string[]; realDir: string },
  sourcePath: string,
  names: readonly string[] = [from.name],
): Promise<string> {
  for (const [index, name] of names.entries()) {
    // A folder copied into itself would copy for ever. The walk refuses a folder
    // it made when it meets it again; this answers before anything is made.
    if (isWithin(path.join(from.pin.real, from.name), path.join(into.realDir, name), { realpath: false })) {
      throw new Error("invalid_destination");
    }
    try {
      await copyPinnedTree(
        { pin: from.pin, name: from.name },
        { pin: into.pin, segments: [...into.tail, name] },
        { refuseSharedFiles: true },
      );
      return name;
    } catch (error) {
      if (errorCode(error) === "EEXIST" && index < names.length - 1) {
        continue;
      }
      throw error instanceof CopyRefusedError ? error.under(path.posix.dirname(sourcePath)) : error;
    }
  }
  throw new Error("name_exists");
}

/**
 * Move a file or directory from one workspace to another.
 * Tries fs.rename first (fast, same filesystem), falls back to copy + delete.
 */
export async function crossMoveWorkspacePath(
  srcRef: WorkspaceRef,
  srcRelativePath: string,
  destRef: WorkspaceRef,
  destRelativePath: string,
): Promise<{ path: string }> {
  const { abs: srcAbs, root: srcRoot, relative: srcRelative } = resolveWorkspacePath(srcRef, srcRelativePath);
  // Moving the source root would carry the whole Workspace into another one.
  if (!srcRelative) {
    throw new Error("workspace_directory_root_forbidden");
  }
  const expectedFrom = expectedFolderOf(srcRef, srcRelativePath);
  // Both ends are resolved: the source's folder (the source itself may be a link,
  // and then the link is what moves), and the folder it lands in.
  await assertWorkspaceParentPhysicallyContained(srcRef, srcRelativePath);
  await assertWorkspacePathPhysicallyContained(destRef, destRelativePath, { allowMissing: true });
  const { abs: destDir, root: destRoot } = resolveWorkspacePath(destRef, destRelativePath);
  const expectedInto = expectedRealDirOf(destDir);
  const destFile = path.join(destDir, path.basename(srcAbs));
  if (!destFile.startsWith(destRoot)) {
    throw new Error("invalid_destination");
  }
  // Prevent moving into own subtree (same workspace only)
  if (srcRoot === destRoot) {
    if (destFile.startsWith(srcAbs + path.sep) || destFile === srcAbs) {
      throw new Error("invalid_destination");
    }
  }
  try {
    await fs.stat(destFile);
    throw new Error("name_exists");
  } catch (err) {
    if (err instanceof Error && (err.message === "name_exists" || err.message === "invalid_destination")) {
      throw err;
    }
  }
  const from = pinWorkspaceEntry(srcRef, srcRelativePath, expectedFrom);
  try {
    const into = pinFolderForCreate(destRoot, destDir, expectedInto);
    try {
      try {
        await fs.rename(from.entry, into.through(path.basename(srcAbs)));
      } catch {
        // Cross-device: copy then remove, both through the held folders.
        await copyIntoPinnedFolder(from, into, srcRelative);
        await removePinnedTree(from.pin, [from.name], { missingOk: true });
      }
    } finally {
      into.pin.close();
    }
  } finally {
    from.pin.close();
  }
  const destRel = toPosixSeparators(path.relative(destRoot, destFile));
  return { path: destRel };
}

export async function mkdirWorkspace(ref: WorkspaceRef, relativePath: string): Promise<{ root: string; path: string }> {
  await assertWorkspacePathPhysicallyContained(ref, relativePath, { allowMissing: true });
  const { root, abs, relative } = resolveWorkspacePath(ref, relativePath);
  const expectedDir = expectedRealDirOf(abs);
  try {
    await fs.stat(abs);
    throw new Error("workspace_dir_exists");
  } catch (error) {
    if (error instanceof Error && error.message === "workspace_dir_exists") {
      throw error;
    }
  }
  // The nearest folder that exists is held open, and the missing part is made
  // beneath it, so a swap of a name above it after the check cannot lead outside.
  const target = pinFolderForCreate(root, abs, expectedDir);
  try {
    await fs.mkdir(target.through(), { recursive: true });
  } finally {
    target.pin.close();
  }
  return { root, path: relative };
}

// ---------------------------------------------------------------------------
// Workspace protection -- prevent deletion/rename/move of structural files
// ---------------------------------------------------------------------------

/** Paths protected as exact entries only -- children are NOT protected. */
const DEFAULT_PROTECTED_EXACT = ["jobs"];

export type WorkspaceProtection = {
  /** Paths where both the entry and all children are protected. */
  protectedPaths: string[];
  /** Paths where only the entry itself is protected (children are free). */
  protectedExact: string[];
  /**
   * The subset of `protectedPaths` that is refused on write and edit as well as
   * on delete, rename and move.
   *
   * The rest of the list guards destruction only, which is what the file
   * browser and the operator RPCs have always enforced: an agent may still
   * rewrite its own `ROLE.md`, and the `agent-tune-sandboxed` skill tells its
   * owner to. These entries are different because a rewrite destroys them just
   * as completely as a delete does, and because `AGENTS.md` reaches every other
   * agent in the scope through the prompt.
   */
  immutablePaths: string[];
};

/** Return the list of protected relative paths for a workspace. */
export function getWorkspaceProtection(ws: Workspace): WorkspaceProtection {
  const immutablePaths = [...STRUCTURAL_PROTECTED_PATHS];
  if (ws.agentId) {
    return {
      protectedPaths: [...STRUCTURAL_PROTECTED_PATHS, ...AGENT_PROTECTED_PATHS],
      protectedExact: [],
      immutablePaths,
    };
  }
  if (ws.isDefault) {
    return { protectedPaths: [...STRUCTURAL_PROTECTED_PATHS], protectedExact: DEFAULT_PROTECTED_EXACT, immutablePaths };
  }
  return { protectedPaths: [...STRUCTURAL_PROTECTED_PATHS], protectedExact: [], immutablePaths };
}

/**
 * Which structural entry a path is, or `null` when it is ordinary content.
 *
 * The refusal has to name the entry, not just the path the caller typed:
 * "engram/inbox/note.md is protected" reads as a rule about that one file, (identity-scan-ok: synthetic path example)
 * while naming `engram` says which tree the rule is about.
 */
export function matchProtectedEntry(entries: string[], relativePath: string): string | null {
  const norm = normaliseProtectionPath(relativePath);
  if (!norm) {
    return null;
  }
  for (const entry of entries) {
    const entryNorm = normaliseProtectionPath(entry);
    if (norm === entryNorm || norm.startsWith(entryNorm + "/")) {
      return entry;
    }
  }
  return null;
}

/**
 * Whether a relative path may not be written or edited, only read.
 *
 * `isProtectedPath` answers the destructive question (delete, rename, move) and
 * covers strictly more paths. This one is the narrower set whose CONTENT is
 * protected too.
 */
export function isImmutablePath(protection: WorkspaceProtection, relativePath: string): boolean {
  return matchProtectedEntry(protection.immutablePaths, relativePath) !== null;
}

/**
 * Check whether a relative path is protected. Recursive entries (protectedPaths)
 * match the path itself and any children. Exact entries (protectedExact) match
 * only the path itself -- children are freely manageable.
 */
export function isProtectedPath(protection: WorkspaceProtection, relativePath: string): boolean {
  return protectedEntryFor(protection, relativePath) !== null;
}

/** `isProtectedPath` with the matched entry, for a refusal that names it. */
export function protectedEntryFor(protection: WorkspaceProtection, relativePath: string): string | null {
  const { protectedPaths, protectedExact } = protection;
  if (protectedPaths.length === 0 && protectedExact.length === 0) {
    return null;
  }
  const recursive = matchProtectedEntry(protectedPaths, relativePath);
  if (recursive) {
    return recursive;
  }
  const norm = normaliseProtectionPath(relativePath);
  if (!norm) {
    return null;
  }
  for (const p of protectedExact) {
    if (norm === normaliseProtectionPath(p)) {
      return p;
    }
  }
  return null;
}

/**
 * One normalisation for both protection questions. `isProtectedPath` had this
 * inline and answered on leading slashes, separators and case; the extra forms
 * here ("./x", "x/", ".") can only turn a refusal ON, never off, which is the
 * safe direction for a guard two RPC verbs and a tool share.
 */
function normaliseProtectionPath(relativePath: string): string {
  // The separator fold is the one normalisation that is NOT safe unconditionally:
  // on POSIX a backslash is an ordinary character in a name, so folding it here
  // matched `engram\x.txt` against the `engram` tree while the writer put that
  // file at the workspace root, outside it (0.3.212 shakedown, abnormality 1).
  // Candidate and entry go through the same function, so both fold or neither
  // does and a Windows spelling still matches.
  return toPosixSeparators(relativePath)
    .replace(/^\.\//, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/^\.$/, "")
    .toLowerCase();
}

/**
 * Protected entries that live INSIDE `relativePath`.
 *
 * `isProtectedPath` asks whether a path is itself protected, or sits under a
 * protected entry. A RECURSIVE delete needs the opposite direction too: a tree
 * that contains AGENTS.md or engram/ takes them with it, and nothing had to ask
 * that question while the agent tool deleted single files only. Both entry kinds
 * count -- an exact entry protects itself even though its children are free.
 *
 * Scope of the claim: every entry in both lists is top-level TODAY, so the only
 * tree that contains one is the guarded root, which the callers refuse before
 * they get here. This is the guard for the day an entry is nested (a
 * `flows/plan.md`, an `engram/memory.md`), not a live refusal -- and it is
 * cheaper to have it than to remember to add it then.
 */
export function protectedPathsWithin(protection: WorkspaceProtection, relativePath: string): string[] {
  const all = [...protection.protectedPaths, ...protection.protectedExact];
  if (all.length === 0) {
    return [];
  }
  const norm = normaliseProtectionPath(relativePath);
  if (!norm) {
    // The guarded root contains every protected entry there is.
    return all;
  }
  const prefix = `${norm}/`;
  return all.filter((entry) => {
    const entryNorm = normaliseProtectionPath(entry);
    return entryNorm === norm || entryNorm.startsWith(prefix);
  });
}
