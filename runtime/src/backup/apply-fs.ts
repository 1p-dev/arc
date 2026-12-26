// Split out of apply.ts (chunk 21). Bodies verbatim by line range.
//
// Filesystem work every applier shares: copying a tree, reading staged JSON,
// refusing a path that escapes its root, and the merge that records an undo
// so a failed import can be rolled back.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { removeFlowBuildArtifactDirectory } from "../flowdown/builds/artifacts.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { resolveWorkspaceBase } from "../workspaces/files.js";
import type { ApplyContext } from "./apply-types.js";
import type { EntityType } from "./manifest.js";

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/**
 * The mode a restored file is placed with. The extraction opens every staged
 * file `0o600`, so only the gateway reads a backup's content while it is
 * staged, and `copyFileSync` carries that mode along. A file placed in a
 * Workspace, a Memory Space, a skill or a flow folder is read by more than
 * the gateway (the Fold indexer runs in its own container), so it gets the
 * mode a file the gateway writes gets. Imported Memory Space files that kept
 * `0o600` were listed by Fold but never read (mai, 2026-10-09).
 */
export const RESTORED_FILE_MODE = 0o644;

/**
 * Copy every file under `srcDir` beneath `destDir`; with `fileMode`, each copied
 * file is set to it, and with `takes`, only the files it says yes to are copied.
 * With `onlyMissing`, a file that is there stays: the copy itself refuses it, so
 * one that came a moment ago stays too.
 */
export function copyTreeInto(
  srcDir: string,
  destDir: string,
  fileMode?: number,
  takes?: (relPath: string) => boolean,
  onlyMissing = false,
): void {
  if (!existsSync(srcDir)) {
    return;
  }
  const stack: string[] = [srcDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    const entries = readdirSync(dir);
    for (const name of entries) {
      const abs = join(dir, name);
      const st = statSync(abs);
      const rel = relative(srcDir, abs).split("\\").join("/");
      const target = join(destDir, rel);
      if (st.isDirectory()) {
        if (!takes) {
          mkdirSync(target, { recursive: true });
        }
        stack.push(abs);
      } else if (st.isFile() && (!takes || takes(rel))) {
        mkdirSync(dirname(target), { recursive: true });
        try {
          copyFileSync(abs, target, onlyMissing ? constants.COPYFILE_EXCL : 0);
        } catch (error) {
          if (onlyMissing && (error as NodeJS.ErrnoException).code === "EEXIST") {
            continue;
          }
          throw error;
        }
        if (fileMode !== undefined) {
          chmodSync(target, fileMode);
        }
      }
    }
  }
}

/** Says no to every file in one of the folders to leave alone; "" is the whole tree. Undefined takes everything. */
export function outsideFolders(leaves: readonly string[] | undefined): ((relPath: string) => boolean) | undefined {
  if (!leaves || leaves.length === 0) {
    return undefined;
  }
  // Windows and macOS find a folder whatever the case of its name.
  const named = (path: string) => (process.platform === "linux" ? path : path.toLowerCase());
  const isIn = (relPath: string, folder: string) =>
    folder === "" || named(relPath.split("/").slice(0, folder.split("/").length).join("/")) === named(folder);
  return (relPath) => !leaves.some((folder) => isIn(relPath, folder));
}

export function readJsonFromStaging<T>(stagingDir: string, relPath: string): T {
  const abs = join(stagingDir, relPath);
  return JSON.parse(readFileSync(abs, "utf-8")) as T;
}

/**
 * Resolve `relPath` under `baseDir` and assert it cannot escape — a path
 * traversal guard for manifest-supplied relative paths used as fs destinations.
 */
export function assertUnder(baseDir: string, relPath: string): string {
  const root = resolve(baseDir);
  const abs = resolve(root, relPath);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`path escapes target dir: ${relPath}`);
  }
  return abs;
}

export function mappedId(ctx: Pick<ApplyContext, "entityIdMap">, type: EntityType, sourceId: unknown): string | null {
  if (typeof sourceId !== "string" || !sourceId) {
    return null;
  }
  return ctx.entityIdMap?.[`${type}:${sourceId}`] ?? sourceId;
}

export function portableWorkspacePath(meta: Record<string, unknown>, targetId: string): string {
  const slug =
    textFromUnknown(meta.slug ?? meta.name ?? "workspace")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "workspace";
  const suffix = targetId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "imported";
  return assertUnder(resolveWorkspaceBase(), `${slug}-${suffix}`);
}

/** List regular files under `root` as posix-style relative paths (sync). */
export function listFilesRel(root: string): string[] {
  const out: string[] = [];
  if (!existsSync(root)) {
    return out;
  }
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        out.push(relative(root, abs).split("\\").join("/"));
      }
    }
  }
  return out;
}

/**
 * Copy `srcDir` over `destDir` (merge semantics: existing files survive unless
 * overwritten), registering a filesystem-undo closure on `ctx` so the import
 * can roll the directory back if a later entity fails. When `ctx.fsUndo` is
 * absent the snapshot is skipped and this behaves like a plain merge copy.
 */
/**
 * A restored Workspace whose files did not travel (a project's home nobody
 * ticked, or any export without workspace files) still gets its folder, empty,
 * so the Workspace it names exists on disk. Created only when missing, and a
 * failed apply removes it again while it is still empty.
 */
export function ensureEmptyDirWithUndo(ctx: ApplyContext, dir: string): void {
  if (existsSync(dir)) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  ctx.fsUndo?.push(() => {
    try {
      rmdirSync(dir);
    } catch {
      // Not empty any more, or already gone: leave it.
    }
  });
}

/**
 * Write one file an applier owns outright (an agent's profile), recording how
 * to put back what was there: the previous bytes, or nothing. A tree goes
 * through `mergeDirWithUndo`.
 */
export function writeFileWithUndo(ctx: ApplyContext, filePath: string, content: string | Buffer): void {
  const previous = existsSync(filePath) ? readFileSync(filePath) : null;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  ctx.fsUndo?.push(() => {
    if (previous) {
      writeFileSync(filePath, previous);
    } else {
      rmSync(filePath, { force: true });
    }
  });
}

export function mergeDirWithUndo(
  ctx: ApplyContext,
  destDir: string,
  srcDir: string,
  takes?: (relPath: string) => boolean,
): void {
  if (!ctx.fsUndo) {
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(srcDir, destDir, RESTORED_FILE_MODE, takes, ctx.onlyMissing);
    return;
  }
  if (existsSync(destDir)) {
    // Snapshot the live dir by renaming it aside, restore the original content,
    // then merge the import on top.
    const backup = `${destDir}.preimport-${randomUUID().slice(0, 8)}`;
    renameSync(destDir, backup);
    ctx.fsUndo.push(() => {
      // Atomic-ish swap: move the merged dir aside (reversible) BEFORE deleting
      // anything, restore the snapshot, then delete the merged copy last — so a
      // failing rename can never leave destDir empty with the snapshot gone.
      const merged = `${destDir}.failed-${randomUUID().slice(0, 8)}`;
      let movedMerged = false;
      if (existsSync(destDir)) {
        renameSync(destDir, merged);
        movedMerged = true;
      }
      try {
        renameSync(backup, destDir);
      } catch (err) {
        if (movedMerged) {
          try {
            renameSync(merged, destDir);
          } catch {
            // both copies remain on disk for manual recovery
          }
        }
        throw err;
      }
      try {
        removeFlowBuildArtifactDirectory(merged);
      } catch {
        // ignore
      }
    });
    ctx.fsCleanup?.push(() => {
      try {
        removeFlowBuildArtifactDirectory(backup);
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
    copyTreeInto(backup, destDir);
  } else {
    ctx.fsUndo.push(() => {
      try {
        removeFlowBuildArtifactDirectory(destDir);
      } catch {
        // ignore
      }
    });
    mkdirSync(destDir, { recursive: true });
  }
  copyTreeInto(srcDir, destDir, RESTORED_FILE_MODE, takes, ctx.onlyMissing);
}
