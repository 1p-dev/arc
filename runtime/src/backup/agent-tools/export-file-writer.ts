/**
 * Safe file delivery for `backup_export` (`for: "file"`) and `1p backup export --for file --out <dir>`.
 *
 * Copies finished parts directly from `preparedSetDir(exportId)` on disk (via
 * `openPreparedPart` / `openPreparedSetManifest`) — never over HTTP serve links, so
 * serve tokens never leave the process and `confirmPartDelivered` is never tripped.
 *
 * Security invariants:
 * - Workspace targets (`workspaceId`, `folder`): rejects `..`, absolute paths, symlinks
 *   at every directory segment (including the folder itself), and `protected_path`
 *   destinations (such as `<stateDir>/jobs/backups`). Pins the destination directory
 *   with `pinContainedDirectorySync` (`/proc/self/fd/<fd>/<name>` on Linux) so a race
 *   swapping an ancestor for a symlink after the walk cannot redirect writes.
 * - Host CLI `--out` targets: requires an absolute path, refuses symlinks and
 *   `protected_path` destinations, creates missing directories with mode `0o700`, and
 *   refuses any existing directory that is group- or world-accessible (`(mode & 0o077) !== 0`).
 * - Every file is opened with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` and mode `0o600`
 *   (never `chmod` afterwards). Existing files (including pre-existing `export-<id>-*`
 *   files) and symlinks fail atomically, naming the conflicting file.
 */

import * as fsSync from "node:fs";
import { open as openFile, unlink } from "node:fs/promises";
import path from "node:path";
import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { reserveStorage } from "../../infra/storage-admission.js";
import {
  requireWorkspaceFileAccess,
  workspaceAccessRefusal,
  type WorkspaceCallerContext,
} from "../../workspaces/access.js";
import { pinContainedDirectorySync, type PinnedDirectory } from "../../workspaces/pinned-fs.js";
import { safeRelativePath } from "../conversations/conversation-source.js";
import { openPreparedPart, openPreparedSetManifest, preparedSetDir, preparedSetStatus } from "../prepared-set.js";

const O_RDONLY = fsSync.constants.O_RDONLY;
const O_WRONLY = fsSync.constants.O_WRONLY;
const O_CREAT = fsSync.constants.O_CREAT;
const O_EXCL = fsSync.constants.O_EXCL;
const O_DIRECTORY = fsSync.constants.O_DIRECTORY ?? 0;
const O_NOFOLLOW = fsSync.constants.O_NOFOLLOW ?? 0;

/** Owner-only file mode for exported backup parts. */
export const EXPORT_FILE_MODE = 0o600;
/** Owner-only directory mode for newly created `--out` directories. */
export const EXPORT_OUT_DIR_MODE = 0o700;

export type ExportFileWriteErrorCode =
  | "workspace_not_found"
  | "workspace_inaccessible"
  | "unsafe_path"
  | "protected_path"
  | "unsafe_permissions"
  | "file_exists"
  | "wont_fit"
  | "not_ready"
  | "write_failed";

export class ExportFileWriteError extends Error {
  constructor(
    readonly code: ExportFileWriteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExportFileWriteError";
  }
}

export type ExportFileWriterDeps = {
  resolveWorkspaceRoot?: (
    workspaceId: string,
    folder: string,
    caller?: WorkspaceCallerContext,
  ) => Promise<string | null>;
  assertNotProtected?: (absPath: string) => Promise<void>;
};

/**
 * Resolves the workspace root using the same write-access boundary as
 * `workspace_write_file` (`requireWorkspaceFileAccess(..., "manage")`), so an
 * agent can never write backup parts into another project's workspace, a
 * read-only workspace, or a memory root it cannot write to.
 */
async function defaultResolveWorkspaceRoot(
  workspaceId: string,
  folder: string,
  caller?: WorkspaceCallerContext,
): Promise<string | null> {
  try {
    const accessible = await requireWorkspaceFileAccess(workspaceId, undefined, folder || ".", caller ?? {}, "manage");
    return accessible.workspace.localPath;
  } catch (error) {
    const refusal = workspaceAccessRefusal(error);
    if (refusal) {
      throw new ExportFileWriteError("workspace_inaccessible", refusal.message);
    }
    if (error instanceof Error && error.message === "invalid_workspace_path") {
      throw new ExportFileWriteError(
        "unsafe_path",
        "folder must be a relative path inside the workspace (no '..', leading '/' or link escapes).",
      );
    }
    throw new ExportFileWriteError(
      "workspace_inaccessible",
      error instanceof Error ? error.message : "That workspace is not writable by this agent.",
    );
  }
}

async function checkNotProtected(
  absPath: string,
  assertNotProtected: (absPath: string) => Promise<void>,
): Promise<void> {
  try {
    await assertNotProtected(absPath);
  } catch (error) {
    if (error instanceof ExportFileWriteError) {
      throw error;
    }
    throw new ExportFileWriteError(
      "protected_path",
      error instanceof Error ? error.message : "That destination is a protected runtime path.",
    );
  }
}

function lstatOrNull(target: string): fsSync.Stats | null {
  try {
    return fsSync.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Walks every existing path segment from `root` to `segments` without following symlinks,
 * optionally creating missing leaf directories and re-opening each with `O_DIRECTORY | O_NOFOLLOW`.
 */
function walkAndPinWorkspaceFolder(
  rootPath: string,
  segments: readonly string[],
  options: { createMissing: boolean },
): { pin: PinnedDirectory; dirReal: string } {
  let rootReal: string;
  try {
    const rootLstat = fsSync.lstatSync(rootPath);
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new ExportFileWriteError("unsafe_path", "The workspace root is a link or not a directory.");
    }
    rootReal = fsSync.realpathSync(rootPath);
  } catch (error) {
    if (error instanceof ExportFileWriteError) {
      throw error;
    }
    throw new ExportFileWriteError("unsafe_path", "The workspace root could not be opened safely.");
  }

  let current = rootReal;
  for (const segment of segments) {
    const next = path.join(current, segment);
    const stat = lstatOrNull(next);
    if (stat === null) {
      if (!options.createMissing) {
        // Remaining segments do not exist yet; up-front check passes once the existing prefix is clean.
        break;
      }
      const parentPin = pinContainedDirectorySync(rootReal, current);
      try {
        fsSync.mkdirSync(parentPin.entry(segment), { mode: EXPORT_OUT_DIR_MODE });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new ExportFileWriteError("write_failed", `Could not create folder ${segment}.`);
        }
      } finally {
        parentPin.close();
      }
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ExportFileWriteError("unsafe_path", `Destination path segment '${segment}' is a link or not a folder.`);
    }

    // Open with O_DIRECTORY | O_NOFOLLOW to prove no symlink was swapped in.
    let fd: number;
    try {
      fd = fsSync.openSync(next, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode === "ELOOP" || errCode === "ENOTDIR") {
        throw new ExportFileWriteError(
          "unsafe_path",
          `Destination path segment '${segment}' is a link or not a folder.`,
        );
      }
      throw new ExportFileWriteError("unsafe_path", `Could not safely open destination folder '${segment}'.`);
    }
    fsSync.closeSync(fd);
    current = next;
  }

  let pin: PinnedDirectory;
  try {
    pin = pinContainedDirectorySync(rootReal, current);
  } catch {
    throw new ExportFileWriteError("unsafe_path", "Destination folder escapes the workspace root.");
  }
  return { pin, dirReal: pin.real };
}

/**
 * Validates a workspace target (`workspaceId` + relative `folder`) up front before starting
 * an export, so traversal, symlinks and protected paths fail fast before packing begins.
 */
export async function validateWorkspaceExportFolder(
  params: { workspaceId: string; folder: string; workspaceCaller?: WorkspaceCallerContext },
  deps: ExportFileWriterDeps = {},
): Promise<{ root: string; relativeFolder: string }> {
  const workspaceId = params.workspaceId.trim();
  if (!workspaceId) {
    throw new ExportFileWriteError("workspace_not_found", "workspaceId is required for a file export.");
  }
  const rawFolder = params.folder.trim();
  const normalized = rawFolder === "" || rawFolder === "/" ? "" : safeRelativePath(rawFolder);
  if (normalized === null) {
    throw new ExportFileWriteError(
      "unsafe_path",
      "folder must be a relative path inside the workspace (no '..', leading '/' or link escapes).",
    );
  }
  const root = await (deps.resolveWorkspaceRoot ?? defaultResolveWorkspaceRoot)(
    workspaceId,
    normalized,
    params.workspaceCaller,
  );
  if (!root) {
    throw new ExportFileWriteError("workspace_not_found", `No workspace ${workspaceId} with files on this instance.`);
  }
  const assertNotProtected =
    deps.assertNotProtected ??
    ((p: string) =>
      createAgentProtectedPathPolicy()
        .assertPath({ path: p, operation: "write" })
        .then(() => undefined));
  await checkNotProtected(root, assertNotProtected);
  const candidateDir = normalized ? path.join(root, normalized) : root;
  await checkNotProtected(candidateDir, assertNotProtected);

  const segments = normalized ? normalized.split("/").filter(Boolean) : [];
  const { pin } = walkAndPinWorkspaceFolder(root, segments, { createMissing: false });
  pin.close();
  return { root, relativeFolder: normalized };
}

/**
 * Validates and pins a host `--out <dir>` directory for `1p backup export --for file --out <dir>`.
 * Refuses symlinks at any level of existing path, protected paths, non-directories, and any
 * existing directory whose mode grants group or world access (`(mode & 0o077) !== 0`).
 * Creates missing directories with mode `0o700`.
 */
export async function validateAndPinHostOutDir(
  outDir: string,
  options: { createMissing: boolean },
  deps: Pick<ExportFileWriterDeps, "assertNotProtected"> = {},
): Promise<{ pin: PinnedDirectory | null; dirReal: string }> {
  const trimmed = outDir.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new ExportFileWriteError("unsafe_path", "--out must be an absolute directory path.");
  }
  const resolved = path.resolve(trimmed);
  const assertNotProtected =
    deps.assertNotProtected ??
    ((p: string) =>
      createAgentProtectedPathPolicy()
        .assertPath({ path: p, operation: "write" })
        .then(() => undefined));
  await checkNotProtected(resolved, assertNotProtected);

  // Walk from filesystem root downward checking that no existing component is a symlink.
  const parsed = path.parse(resolved);
  const relSegments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let current = parsed.root;
  for (const segment of relSegments) {
    const next = path.join(current, segment);
    const stat = lstatOrNull(next);
    if (stat === null) {
      if (!options.createMissing) {
        return { pin: null, dirReal: resolved };
      }
      fsSync.mkdirSync(next, { mode: EXPORT_OUT_DIR_MODE });
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ExportFileWriteError(
        "unsafe_path",
        `--out path component '${segment}' is a symlink or not a directory.`,
      );
    }
    current = next;
  }

  let fd: number;
  try {
    fd = fsSync.openSync(resolved, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new ExportFileWriteError("unsafe_path", "--out is a symlink or not a directory.");
    }
    throw new ExportFileWriteError("unsafe_path", "--out directory could not be opened safely.");
  }
  try {
    const stat = fsSync.fstatSync(fd);
    if (!stat.isDirectory()) {
      throw new ExportFileWriteError("unsafe_path", "--out must be a directory.");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new ExportFileWriteError(
        "unsafe_permissions",
        `--out directory must be owner-only (mode 0700); refusing mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")}.`,
      );
    }
  } finally {
    fsSync.closeSync(fd);
  }

  const real = fsSync.realpathSync(resolved);
  await checkNotProtected(real, assertNotProtected);
  const pin = pinContainedDirectorySync(real, real);
  return { pin, dirReal: pin.real };
}

/** Ensures the destination folder does not already hold an `export-<exportId>-*` artifact. */
function assertNoConflictingExportFiles(pin: PinnedDirectory, exportId: string): void {
  const prefix = `export-${exportId}-`;
  let entries: string[];
  try {
    entries = fsSync.readdirSync(pin.self);
  } catch {
    return;
  }
  const conflict = entries.find((name) => name.startsWith(prefix));
  if (conflict) {
    throw new ExportFileWriteError(
      "file_exists",
      `Destination folder already holds '${conflict}'; refusing to overwrite existing export files.`,
    );
  }
}

async function copyHandleExclusive(
  source: fsSync.promises.FileHandle,
  pin: PinnedDirectory,
  filename: string,
  expectedParent: fsSync.Stats,
): Promise<string> {
  if (filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
    throw new ExportFileWriteError("unsafe_path", `Refusing unsafe export filename '${filename}'.`);
  }
  const targetPath = pin.entry(filename);
  let out: fsSync.promises.FileHandle;
  try {
    out = await openFile(targetPath, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, EXPORT_FILE_MODE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ELOOP") {
      throw new ExportFileWriteError(
        "file_exists",
        `Destination file '${filename}' already exists or is a symlink; refusing to overwrite.`,
      );
    }
    throw new ExportFileWriteError("write_failed", `Could not create destination file '${filename}'.`);
  }
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let offset = 0;
    while (true) {
      const { bytesRead } = await source.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0) {
        break;
      }
      let written = 0;
      while (written < bytesRead) {
        const res = await out.write(chunk, written, bytesRead - written, offset + written);
        written += res.bytesWritten;
      }
      offset += bytesRead;
    }
    const writtenStat = await out.stat();
    if (!writtenStat.isFile() || writtenStat.nlink !== 1) {
      throw new ExportFileWriteError("unsafe_path", `Destination file '${filename}' is not an unshared regular file.`);
    }
    const parentNow = fsSync.statSync(pin.self);
    if (parentNow.dev !== expectedParent.dev || parentNow.ino !== expectedParent.ino) {
      throw new ExportFileWriteError("unsafe_path", "Destination folder changed while writing export files.");
    }
    return targetPath;
  } catch (error) {
    await out.close().catch(() => undefined);
    await unlink(targetPath).catch(() => undefined);
    throw error;
  } finally {
    await out.close().catch(() => undefined);
  }
}

async function copyPreparedSetIntoPin(exportId: string, pin: PinnedDirectory): Promise<string[]> {
  const status = await preparedSetStatus(exportId, { links: false, paths: false });
  if (!status || status.phase !== "done") {
    throw new ExportFileWriteError("not_ready", `Export ${exportId} is not complete yet.`);
  }
  assertNoConflictingExportFiles(pin, exportId);
  const infoName = `export-${exportId}-info.txt`;
  const infoPath = path.join(preparedSetDir(exportId), infoName);
  const infoBytes = fsSync.existsSync(infoPath) ? fsSync.statSync(infoPath).size : 0;
  let manifestBytes = 0;
  const manifestProbe = await openPreparedSetManifest(exportId);
  if (manifestProbe) {
    try {
      manifestBytes = (await manifestProbe.handle.stat()).size;
    } finally {
      await manifestProbe.handle.close().catch(() => undefined);
    }
  }
  const totalBytes = status.parts.reduce((sum, part) => sum + (part.bytes ?? 0), 0) + manifestBytes + infoBytes;
  const admitted = await reserveStorage({
    demands: [{ path: pin.real, peakBytes: totalBytes, label: "backup export files" }],
  });
  if (!admitted.ok) {
    throw new ExportFileWriteError(
      "wont_fit",
      `Destination filesystem does not have enough free space for this backup: ${admitted.detail}`,
    );
  }
  const expectedParent = fsSync.statSync(pin.self);
  const writtenNames: string[] = [];
  const writtenPaths: string[] = [];
  try {
    for (const part of status.parts) {
      const opened = await openPreparedPart(exportId, part.partNumber);
      if (!opened) {
        throw new ExportFileWriteError(
          "not_ready",
          `Part ${part.partNumber} of export ${exportId} is missing on disk.`,
        );
      }
      try {
        const landed = await copyHandleExclusive(opened.handle, pin, opened.filename, expectedParent);
        writtenPaths.push(landed);
        writtenNames.push(opened.filename);
      } finally {
        await opened.handle.close().catch(() => undefined);
      }
    }
    const manifest = await openPreparedSetManifest(exportId);
    if (manifest) {
      try {
        const landed = await copyHandleExclusive(manifest.handle, pin, manifest.filename, expectedParent);
        writtenPaths.push(landed);
        writtenNames.push(manifest.filename);
      } finally {
        await manifest.handle.close().catch(() => undefined);
      }
    }
    // Optional plain-language info note beside the parts, read straight from disk if present.
    if (fsSync.existsSync(infoPath)) {
      const infoHandle = await openFile(infoPath, O_RDONLY | O_NOFOLLOW);
      try {
        const landed = await copyHandleExclusive(infoHandle, pin, infoName, expectedParent);
        writtenPaths.push(landed);
        writtenNames.push(infoName);
      } finally {
        await infoHandle.close().catch(() => undefined);
      }
    }
    return writtenNames;
  } catch (error) {
    // Clean up any partial files written during this failed copy.
    for (const file of writtenPaths) {
      await unlink(file).catch(() => undefined);
    }
    throw error;
  } finally {
    admitted.reservation.release();
  }
}

/**
 * Copies every finalized part and manifest of `exportId` straight from `preparedSetDir(exportId)`
 * into a validated, descriptor-pinned workspace folder. Returns workspace-relative paths.
 */
export async function writeExportToWorkspaceFolder(
  params: { exportId: string; workspaceId: string; folder: string; workspaceCaller?: WorkspaceCallerContext },
  deps: ExportFileWriterDeps = {},
): Promise<{ workspaceId: string; folder: string; files: string[] }> {
  const validated = await validateWorkspaceExportFolder(
    { workspaceId: params.workspaceId, folder: params.folder, workspaceCaller: params.workspaceCaller },
    deps,
  );
  const segments = validated.relativeFolder ? validated.relativeFolder.split("/").filter(Boolean) : [];
  const { pin } = walkAndPinWorkspaceFolder(validated.root, segments, { createMissing: true });
  try {
    const assertNotProtected =
      deps.assertNotProtected ??
      ((p: string) =>
        createAgentProtectedPathPolicy()
          .assertPath({ path: p, operation: "write" })
          .then(() => undefined));
    await checkNotProtected(pin.real, assertNotProtected);
    const names = await copyPreparedSetIntoPin(params.exportId, pin);
    const files = names.map((name) => (validated.relativeFolder ? `${validated.relativeFolder}/${name}` : name));
    return { workspaceId: params.workspaceId.trim(), folder: validated.relativeFolder, files };
  } finally {
    pin.close();
  }
}

/**
 * Copies every finalized part and manifest of `exportId` straight from `preparedSetDir(exportId)`
 * into a validated, owner-only (`0o700`) host `--out` directory with mode `0o600` files.
 */
export async function writeExportToHostOutDir(
  params: { exportId: string; outDir: string },
  deps: Pick<ExportFileWriterDeps, "assertNotProtected"> = {},
): Promise<{ outDir: string; files: string[] }> {
  const { pin, dirReal } = await validateAndPinHostOutDir(params.outDir, { createMissing: true }, deps);
  if (!pin) {
    throw new ExportFileWriteError("write_failed", "Could not pin --out directory.");
  }
  try {
    const names = await copyPreparedSetIntoPin(params.exportId, pin);
    return { outDir: dirReal, files: names };
  } finally {
    pin.close();
  }
}
