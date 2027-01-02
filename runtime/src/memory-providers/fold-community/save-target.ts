/**
 * The guarded write target of a Memory Space on this instance: the registered
 * Workspace an agent's `workspace_write_file` takes, the Space's root inside
 * it, and its inbox and library. Part of the instance's save entry
 * (`save-how.ts`); the file boundary repeats the same checks on the write.
 */

import { existsSync, lstatSync, realpathSync, statSync } from "fs";
import * as path from "path";
import { relativeWithin } from "../../canon/paths.js";
import { memorySystemInboxPath, type MemorySystemRow } from "../../knowledge/memory-systems.js";
import { workspaceFindByLocalPath } from "../../workspaces/manager.js";
import { NOTE_FILE_TEMPLATE } from "./note-path.js";

export type MemoryWorkspaceTarget = {
  workspaceId: string;
  basePath?: string;
  inboxPath: string;
  libraryPath?: string;
  pathTemplate: string;
};

export class MemoryWorkspaceTargetError extends Error {
  constructor(
    readonly code:
      | "memory_workspace_not_registered"
      | "memory_workspace_path_mismatch"
      | "memory_workspace_path_unsafe"
      | "memory_inbox_missing",
    message: string,
  ) {
    super(message);
    this.name = "MemoryWorkspaceTargetError";
  }
}

export type MemoryWorkspaceResolution = {
  row: MemorySystemRow;
  target?: MemoryWorkspaceTarget;
  error?: { code: MemoryWorkspaceTargetError["code"]; message: string };
};

/**
 * Through the canon API: `workspaces.localPath` and `memory_systems.system_root`
 * are two INDEPENDENTLY persisted roots for one tree, written by different code
 * paths and so possibly under different spellings of the config home. Raw, a
 * Space "escaped" its own workspace. The remainder is used afterwards (it
 * becomes the Space's basePath and its inbox/library paths), so it comes from
 * this one call rather than a second `path.relative`.
 */
function relativePathInside(root: string, target: string): string | null {
  return relativeWithin(root, target);
}

function assertDirectoryHasNoLinkedComponents(params: {
  row: MemorySystemRow;
  baseRoot: string;
  directory: string;
  label: string;
  missingCode: MemoryWorkspaceTargetError["code"];
}): string {
  const relative = relativePathInside(params.baseRoot, params.directory);
  if (relative === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${params.row.slug}" has ${params.label} outside its registered boundary. Ask the operator to repair its paths before saving.`,
    );
  }
  try {
    let current = path.resolve(params.baseRoot);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      if (lstatSync(current).isSymbolicLink()) {
        throw new MemoryWorkspaceTargetError(
          "memory_workspace_path_unsafe",
          `Memory Space "${params.row.slug}" has a linked ${params.label} path. Saving is disabled until the operator repairs that path.`,
        );
      }
    }
    const stat = lstatSync(params.directory);
    if (stat.isSymbolicLink()) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_unsafe",
        `Memory Space "${params.row.slug}" has a linked ${params.label} path. Saving is disabled until the operator repairs that path.`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error("not_directory");
    }
    return realpathSync(params.directory);
  } catch (error) {
    if (error instanceof MemoryWorkspaceTargetError) {
      throw error;
    }
    throw new MemoryWorkspaceTargetError(
      params.missingCode,
      `Memory Space "${params.row.slug}" has no usable ${params.label}. Ask the operator to repair its Memory Space paths before saving.`,
    );
  }
}

export type MemorySpaceContainerTarget = {
  workspaceId: string;
  basePath?: string;
  memoryRoot: string;
  realMemoryRoot: string;
};

/**
 * Resolve a Memory Space's container Workspace and root-relative `basePath`
 * through its stored container path, verifying lexical containment, zero
 * symlinked segments, and realpath containment.
 *
 * Workspace names/slugs are deliberately not accepted via `workspaceGet` here:
 * every `memorySpace` lookup resolves through the `memory_systems` registry
 * into the exact registered container Workspace UUID and verified root.
 */
export async function resolveMemorySpaceContainerTarget(row: MemorySystemRow): Promise<MemorySpaceContainerTarget> {
  const workspace = await workspaceFindByLocalPath(row.workspace_path);
  if (!workspace) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_not_registered",
      `Memory Space "${row.slug}" has no registered Workspace for its configured container path. Ask the operator to repair the Memory Space registration before saving.`,
    );
  }

  const workspaceRoot = path.resolve(workspace.localPath);
  const memoryRoot = path.resolve(row.system_root);
  const relativeRoot = relativePathInside(workspaceRoot, memoryRoot);
  if (relativeRoot === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${row.slug}" is outside its registered Workspace. Ask the operator to repair the Memory Space paths before saving.`,
    );
  }

  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = realpathSync(workspaceRoot);
    if (!statSync(realWorkspaceRoot).isDirectory()) {
      throw new Error("not_directory");
    }
  } catch {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_not_registered",
      `Memory Space "${row.slug}" has no usable registered Workspace root. Ask the operator to repair its registration before saving.`,
    );
  }
  const realMemoryRoot = relativeRoot
    ? assertDirectoryHasNoLinkedComponents({
        row,
        baseRoot: workspaceRoot,
        directory: memoryRoot,
        label: "Memory Space root",
        missingCode: "memory_workspace_path_mismatch",
      })
    : realWorkspaceRoot;
  if (relativePathInside(realWorkspaceRoot, realMemoryRoot) === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_unsafe",
      `Memory Space "${row.slug}" physically escapes its registered Workspace. Saving is disabled until the operator repairs that path.`,
    );
  }

  const basePath = relativeRoot ? relativeRoot.split(path.sep).join("/") : undefined;
  return {
    workspaceId: workspace.id,
    ...(basePath ? { basePath } : {}),
    memoryRoot,
    realMemoryRoot,
  };
}

/**
 * Resolve a Memory Space's full guarded write target: its verified container
 * Workspace and root (`resolveMemorySpaceContainerTarget`), plus its verified
 * inbox and optional library paths.
 */
export async function resolveMemoryWorkspaceTarget(row: MemorySystemRow): Promise<MemoryWorkspaceTarget> {
  const { workspaceId, basePath, memoryRoot, realMemoryRoot } = await resolveMemorySpaceContainerTarget(row);
  const inboxRoot = memorySystemInboxPath(row);
  const inboxRelative = relativePathInside(memoryRoot, inboxRoot);
  if (!inboxRelative) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${row.slug}" has an inbox outside its registered root. Ask the operator to repair the Memory Space paths before saving.`,
    );
  }
  const realInboxRoot = assertDirectoryHasNoLinkedComponents({
    row,
    baseRoot: memoryRoot,
    directory: inboxRoot,
    label: "inbox directory",
    missingCode: "memory_inbox_missing",
  });
  if (relativePathInside(realMemoryRoot, realInboxRoot) === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_unsafe",
      `Memory Space "${row.slug}" has an inbox which physically escapes its registered root. Saving is disabled until the operator repairs that path.`,
    );
  }
  const inboxPath = inboxRelative.split(path.sep).join("/");
  const libraryRoot = path.join(path.dirname(inboxRoot), "library");
  let libraryPath: string | undefined;
  if (existsSync(libraryRoot)) {
    const libraryRelative = relativePathInside(memoryRoot, libraryRoot);
    if (!libraryRelative) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_mismatch",
        `Memory Space "${row.slug}" has a library outside its registered root. Ask the operator to repair its paths before saving.`,
      );
    }
    const realLibraryRoot = assertDirectoryHasNoLinkedComponents({
      row,
      baseRoot: memoryRoot,
      directory: libraryRoot,
      label: "library directory",
      missingCode: "memory_workspace_path_unsafe",
    });
    if (relativePathInside(realMemoryRoot, realLibraryRoot) === null) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_unsafe",
        `Memory Space "${row.slug}" has a library which physically escapes its registered root. Saving is disabled until the operator repairs that path.`,
      );
    }
    libraryPath = libraryRelative.split(path.sep).join("/");
  }
  return {
    workspaceId,
    ...(basePath ? { basePath } : {}),
    inboxPath,
    ...(libraryPath ? { libraryPath } : {}),
    pathTemplate: `${inboxPath}/${NOTE_FILE_TEMPLATE}`,
  };
}

export async function resolveMemoryWorkspaceTargets(rows: MemorySystemRow[]): Promise<MemoryWorkspaceResolution[]> {
  return Promise.all(
    rows.map(async (row) => {
      try {
        return { row, target: await resolveMemoryWorkspaceTarget(row) };
      } catch (error) {
        if (error instanceof MemoryWorkspaceTargetError) {
          return { row, error: { code: error.code, message: error.message } };
        }
        return {
          row,
          error: {
            code: "memory_workspace_path_unsafe" as const,
            message: `Memory Space "${row.slug}" has no safe guarded write target. Ask the operator to inspect its registration.`,
          },
        };
      }
    }),
  );
}
