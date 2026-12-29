import * as fs from "node:fs/promises";
import * as path from "node:path";

export const WORKSPACE_BOOTSTRAP_FILENAME = "BOOTSTRAP.md";

export type BootstrapRemovalResult = {
  removed: boolean;
  undo: (() => Promise<void>) | null;
};

function isNotFoundError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

/**
 * Remove `BOOTSTRAP.md` from a workspace and return an undo closure that writes
 * back its exact prior bytes (and file mode when snapshotted here).
 *
 * Shared by `onboarding_complete` and by full restore when the restored `main`
 * workspace already records completed setup. When `priorBytes` is omitted,
 * checks `BOOTSTRAP.md` with `lstat` first and removes it only when it is a
 * regular file (never following a symlink or removing a directory).
 */
export async function removeWorkspaceBootstrapFile(
  workspaceDir: string,
  priorBytes?: Buffer | null,
): Promise<BootstrapRemovalResult> {
  const bootstrapFile = path.join(workspaceDir, WORKSPACE_BOOTSTRAP_FILENAME);
  let snapshot: Buffer | null;
  let mode: number | undefined;

  if (priorBytes !== undefined) {
    snapshot = priorBytes;
  } else {
    try {
      const stat = await fs.lstat(bootstrapFile);
      if (!stat.isFile()) {
        return { removed: false, undo: null };
      }
      mode = stat.mode & 0o777;
      snapshot = await fs.readFile(bootstrapFile);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return { removed: false, undo: null };
      }
      throw err;
    }
  }

  if (snapshot === null) {
    return { removed: false, undo: null };
  }

  await fs.unlink(bootstrapFile);
  const bytes = snapshot;
  return {
    removed: true,
    undo: async () => {
      if (mode !== undefined) {
        await fs.writeFile(bootstrapFile, bytes, { mode });
        if (process.platform !== "win32") {
          await fs.chmod(bootstrapFile, mode);
        }
      } else {
        await fs.writeFile(bootstrapFile, bytes);
      }
    },
  };
}
