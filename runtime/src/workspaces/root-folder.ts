import * as fs from "node:fs/promises";

/**
 * Whether a registered workspace's root folder is gone from disk: nothing is
 * at its path, or something that is not a folder. A folder that is there and
 * cannot be read (a permission, a mount that does not answer) is not missing,
 * so any other error answers false.
 */
export async function isWorkspaceRootMissing(localPath: string): Promise<boolean> {
  if (!localPath) {
    return true;
  }
  try {
    return !(await fs.stat(localPath)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}
