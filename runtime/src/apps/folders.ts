/**
 * Where Arc apps live, and the one place a ref turns into a directory.
 *
 * - Arc's own: `resolvePlayerOneBundledContentDir("apps")`, the shipped `runtime/assets/apps/`, read only.
 * - A project's: `apps/` in the project's default workspace (`projects.default_workspace_id`). A project without
 *   one has no apps, and adding one is refused.
 *
 * A name never becomes a path by itself: it must match `APP_NAME_PATTERN`, and is then found among the entries the
 * root actually lists. A workspace is agent-writable, so a check here is about a moment, not a promise: an agent's
 * shell can swap `apps/` or an app's folder for a link right after it. So every answer carries its `boundary`, the
 * real folder nothing may leave (the workspace's root, or Arc's own apps folder), and is checked against it: the
 * apps folder must really be `<boundary>/apps` and an app's folder `<boundary>/apps/<name>`, not merely somewhere
 * inside a resolved root. What then lists, reads, writes or deletes there holds the folder open or re-proves each file
 * it opens against these paths (`listAppsRoot` below, `app-tree-read.ts`, `app-folder-write.ts`, `write.ts`), so a
 * later swap cannot redirect it.
 */

import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { isSamePath } from "../canon/paths.js";
import { getProject } from "../projects/store.js";
import { getWorkspaceProtection, type WorkspaceProtection } from "../workspaces/files.js";
import { workspaceGet } from "../workspaces/manager.js";
import { pinContainedDirectorySync, type PinnedDirectory } from "../workspaces/pinned-fs.js";
import { isAppName } from "./manifest.js";
import type { AppRef } from "./types.js";

export const APPS_DIRNAME = "apps";

/** A project's default workspace as apps see it: its folder, and the protection lists a remove obeys. */
export type AppsWorkspace = { root: string; protection: WorkspaceProtection };

/** The two roots, as deps so tests point them at temporary folders. */
export type AppRoots = {
  arcDir: () => string;
  /** The project's default workspace, or null when it has none. */
  projectWorkspace: (projectId: string) => Promise<AppsWorkspace | null>;
};

export function resolveArcAppsDir(): string {
  return resolvePlayerOneBundledContentDir(APPS_DIRNAME);
}

export async function resolveProjectAppsWorkspace(projectId: string): Promise<AppsWorkspace | null> {
  const workspaceId = getProject(projectId)?.defaultWorkspaceId;
  if (!workspaceId) {
    return null;
  }
  const workspace = await workspaceGet(workspaceId);
  return workspace?.localPath ? { root: workspace.localPath, protection: getWorkspaceProtection(workspace) } : null;
}

export const DEFAULT_APP_ROOTS: AppRoots = { arcDir: resolveArcAppsDir, projectWorkspace: resolveProjectAppsWorkspace };

/** A source's apps folder, checked. */
export type AppsRoot = {
  /** Where the apps folder really is: `<boundary>/apps` for a project, `boundary` itself for Arc. */
  real: string;
  /** The real folder nothing an app holds may leave: the workspace's root, or Arc's apps folder. */
  boundary: string;
  /** The project's workspace; absent for Arc's own apps. */
  workspace?: AppsWorkspace;
};

export type AppsFolderCode = "invalid_name" | "no_project_workspace" | "not_found" | "unsafe_root" | "unsafe_folder";
export type AppsFolderFailure = { ok: false; code: AppsFolderCode; message: string };
export type AppDirResult = { ok: true; dir: string; root: AppsRoot } | AppsFolderFailure;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const sameReal = (a: string, b: string) => isSamePath(a, b, { realpath: false });

const UNSAFE_ROOT: AppsFolderFailure = {
  ok: false,
  code: "unsafe_root",
  message: "The apps folder is a link, not a folder, or not the workspace's own.",
};

/** `dir` as a real folder, not a link: where it really is, `"unsafe"`, or null when it is missing. */
async function realFolder(dir: string): Promise<{ real: string } | "unsafe" | null> {
  try {
    const stat = await lstat(dir);
    return stat.isSymbolicLink() || !stat.isDirectory() ? "unsafe" : { real: await realpath(dir) };
  } catch (error) {
    if (isMissing(error)) {
      return null;
    }
    throw error;
  }
}

/** The root folder of a ref's source, or why not. A root that is a link is refused; a missing one is `not_found`. */
export async function resolveAppsRoot(
  ref: AppRef,
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; root: AppsRoot } | AppsFolderFailure> {
  const missing: AppsFolderFailure = { ok: false, code: "not_found", message: "There is no apps folder." };
  if (ref.source === "arc") {
    const found = await realFolder(roots.arcDir());
    if (found === null) {
      return missing;
    }
    return found === "unsafe" ? UNSAFE_ROOT : { ok: true, root: { real: found.real, boundary: found.real } };
  }
  const workspace = await roots.projectWorkspace(ref.projectId);
  if (!workspace) {
    return { ok: false, code: "no_project_workspace", message: "This project has no default workspace, so no apps." };
  }
  let boundary: string;
  try {
    boundary = await realpath(workspace.root);
  } catch (error) {
    if (isMissing(error)) {
      return missing;
    }
    throw error;
  }
  const real = path.join(boundary, APPS_DIRNAME);
  const found = await realFolder(real);
  if (found === null) {
    return missing;
  }
  // Not merely a real folder: the workspace's own `apps`, so a link swapped in between the two calls is refused too.
  return found === "unsafe" || !sameReal(found.real, real)
    ? UNSAFE_ROOT
    : { ok: true, root: { real, boundary, workspace } };
}

/** Pin errors that mean the apps folder is no longer the one checked: a link out, a link elsewhere inside, a file. */
const SWAPPED_ROOT = new Set(["invalid_workspace_path", "ENOTDIR", "ELOOP"]);

/**
 * The entries of a checked apps folder, listed through the folder held open and proven to be `root.real` (on Linux,
 * by the kernel's answer for the descriptor). Listing `root.real` by its path would list whatever a link swapped in
 * since the check points at, and hand its names back as rows.
 */
export async function listAppsRoot(root: AppsRoot): Promise<{ ok: true; entries: Dirent[] } | AppsFolderFailure> {
  let pin: PinnedDirectory;
  try {
    pin = pinContainedDirectorySync(root.boundary, root.real, undefined, root.real);
  } catch (error) {
    if (isMissing(error)) {
      return { ok: false, code: "not_found", message: "There is no apps folder." };
    }
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.message : "");
    if (SWAPPED_ROOT.has(code)) {
      return UNSAFE_ROOT;
    }
    throw error;
  }
  try {
    return { ok: true, entries: await readdir(pin.self, { withFileTypes: true }) };
  } finally {
    pin.close();
  }
}

/** Checks one entry of a root: a real folder, not a link, that really is `<root>/<name>`. */
export async function checkAppFolder(root: AppsRoot, name: string): Promise<AppDirResult> {
  const dir = path.join(root.real, name);
  const found = await realFolder(dir);
  if (found === null) {
    return { ok: false, code: "not_found", message: `There is no app "${name}".` };
  }
  // `root.real` was proven to be the source's own apps folder, so a folder whose real path is still `<root>/<name>`
  // sits inside the boundary; one that resolves anywhere else (its apps folder swapped since) is refused.
  return found !== "unsafe" && sameReal(found.real, dir)
    ? { ok: true, dir, root }
    : {
        ok: false,
        code: "unsafe_folder",
        message: `"${name}" is a link, not a folder, or not inside its apps folder.`,
      };
}

/** Checks a single app name against an already-resolved root without listing the whole apps folder. */
export async function resolveAppDirFromRoot(root: AppsRoot, name: string): Promise<AppDirResult> {
  if (!isAppName(name)) {
    return { ok: false, code: "invalid_name", message: "An app name is a lowercase slug: a-z, 0-9 and dashes." };
  }
  return checkAppFolder(root, name);
}

/** The checked real directory of an app, or why not. Part 2 serves an app from this folder and nothing else. */
export async function resolveAppDir(ref: AppRef, roots: AppRoots = DEFAULT_APP_ROOTS): Promise<AppDirResult> {
  if (!isAppName(ref.name)) {
    return { ok: false, code: "invalid_name", message: "An app name is a lowercase slug: a-z, 0-9 and dashes." };
  }
  const rooted = await resolveAppsRoot(ref, roots);
  if (!rooted.ok) {
    return rooted;
  }
  return checkAppFolder(rooted.root, ref.name);
}
