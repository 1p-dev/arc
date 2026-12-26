// Whether something is where an import would write a folder.

import fs from "node:fs";
import { dirname } from "node:path";
import { assertUnder } from "./apply-fs.js";

/** The names in a folder; null when there is no folder. Any other error throws. */
export function namesInFolder(folder: string): string[] | null {
  try {
    return fs.readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Whether a folder is certainly gone, or was read and holds nothing. One that
 * cannot be read or reached is neither: a link whose target is missing, there
 * or on the way, can be a volume that is not mounted now.
 */
export function isGoneOrEmpty(folder: string): boolean {
  try {
    const names = namesInFolder(folder);
    if (names !== null) {
      return names.length === 0;
    }
    let path = folder;
    let found = fs.lstatSync(path, { throwIfNoEntry: false });
    while (!found && dirname(path) !== path) {
      path = dirname(path);
      found = fs.lstatSync(path, { throwIfNoEntry: false });
    }
    return found !== undefined && (!found.isSymbolicLink() || fs.existsSync(path));
  } catch {
    return false;
  }
}

/**
 * Whether the folder at `relPath` under `root` holds anything. A folder that
 * cannot be read counts as yes: a no lets the import write there. A path that
 * leaves the root counts as no, since the applier refuses it.
 */
export function holdsAnythingAt(root: string, relPath: string): boolean {
  let folder: string;
  try {
    folder = assertUnder(root, relPath);
  } catch {
    return false;
  }
  try {
    return (namesInFolder(folder)?.length ?? 0) > 0;
  } catch {
    return true;
  }
}
