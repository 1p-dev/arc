/**
 * Reading one file of an Arc app to serve it (`app-serve.ts`). A project app's folder is agent-writable: an agent's
 * shell can rename, link, fill or swap any of it while the gateway reads, so a name is never trusted to mean what it
 * meant when it was checked.
 *
 * - The path is a plain relative path inside the app (`appFilePathProblem`, the rule an app's files are written by):
 *   no `..`, `.`, empty segments, backslashes, NUL, absolute or drive paths, raw or percent-encoded up to three times,
 *   and nothing `namesSecretBearingFile` names (`.env`, `.git`, `.npmrc`, `.ssh`). Stricter than hosting: no segment
 *   may start with a dot at all, since an app has no use for one.
 * - The file is opened without following a link as its last part, refused when another name shares it (a hard link
 *   can name `1p.json` or any file outside), refused when it is not a regular file, and proven after the open to sit
 *   inside the app's checked real folder (`openContainedFileSync`). On Linux that proof is the kernel's answer for the
 *   descriptor in hand, so a folder swapped for a link between the check and the open reaches nothing outside.
 * - Its size is checked against `APP_SERVE_MAX_FILE_BYTES` before a byte is read, so a sparse file of gigabytes costs
 *   nothing, and it is read through the descriptor, never by its name again.
 */

import { closeSync } from "node:fs";
import path from "node:path";
import { openContainedFileSync, readDescriptorRange, type ContainedFile } from "../workspaces/pinned-fs.js";
import { APP_MAX_BYTES, appFilePathProblem } from "./app-files.js";

/** The largest single file an app serves: the most an app may hold in all. */
export const APP_SERVE_MAX_FILE_BYTES = APP_MAX_BYTES;

export type AppFileRead =
  | { kind: "ok"; data: Buffer }
  | { kind: "bad_path" }
  | { kind: "not_found" }
  | { kind: "too_large"; size: number };

/** Why `rel` cannot name a file an app serves, or null. */
export function appServePathProblem(rel: string): string | null {
  const problem = appFilePathProblem(rel);
  if (problem) {
    return problem;
  }
  return rel.split("/").some((segment) => segment.startsWith(".")) ? "an app serves no dot file or dot folder" : null;
}

/** One file of the app whose checked real folder is `appDir`, by its relative POSIX path. */
export async function readAppFile(appDir: string, rel: string): Promise<AppFileRead> {
  if (appServePathProblem(rel)) {
    return { kind: "bad_path" };
  }
  let held: ContainedFile;
  try {
    held = openContainedFileSync(appDir, path.join(appDir, ...rel.split("/")), {
      noFollow: true,
      rejectHardlinks: true,
    });
  } catch {
    // Missing, a link, a hard link, a folder, a pipe or outside the app: each answers as a missing file.
    return { kind: "not_found" };
  }
  try {
    if (held.stat.size > APP_SERVE_MAX_FILE_BYTES) {
      return { kind: "too_large", size: held.stat.size };
    }
    return { kind: "ok", data: await readDescriptorRange(held.fd, 0, held.stat.size) };
  } finally {
    closeSync(held.fd);
  }
}
