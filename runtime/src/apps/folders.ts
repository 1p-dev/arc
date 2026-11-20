/**
 * Where Arc apps live, and the one place a ref turns into a directory.
 *
 * - Arc's own: `resolvePlayerOneBundledContentDir("apps")`, the shipped `runtime/assets/apps/`, read only.
 * - A project's: `apps/` in the project's default workspace (`projects.default_workspace_id`). A project without
 *   one has no apps, and adding one is refused.
 *
 * A name never becomes a path by itself: it must match `APP_NAME_PATTERN`, and is then found among the entries the
 * root actually lists. The root and the app folder are each a real directory, never a link, and the folder sits
 * inside its root after both are resolved. A workspace is agent-writable, so every read below this is checked again
 * by the safe reader (`registry.ts`).
 */

import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { resolvePlayerOneBundledContentDir } from "../canon/bundled-content-dir.js";
import { isPathInside } from "../infra/path-guards.js";
import { getProject } from "../projects/store.js";
import { workspaceGet } from "../workspaces/manager.js";
import { isAppName } from "./manifest.js";
import type { AppRef } from "./types.js";

export const APPS_DIRNAME = "apps";

/** The two roots, as deps so tests point them at temporary folders. */
export type AppRoots = {
  arcDir: () => string;
  /** The project's `apps/` folder (which may not exist yet), or null when the project has no default workspace. */
  projectDir: (projectId: string) => Promise<string | null>;
};

export function resolveArcAppsDir(): string {
  return resolvePlayerOneBundledContentDir(APPS_DIRNAME);
}

export async function resolveProjectAppsDir(projectId: string): Promise<string | null> {
  const workspaceId = getProject(projectId)?.defaultWorkspaceId;
  if (!workspaceId) {
    return null;
  }
  const workspace = await workspaceGet(workspaceId);
  return workspace?.localPath ? path.join(workspace.localPath, APPS_DIRNAME) : null;
}

export const DEFAULT_APP_ROOTS: AppRoots = { arcDir: resolveArcAppsDir, projectDir: resolveProjectAppsDir };

export type AppDirResult =
  | { ok: true; dir: string; root: string }
  | {
      ok: false;
      code: "invalid_name" | "no_project_workspace" | "not_found" | "unsafe_root" | "unsafe_folder";
      message: string;
    };

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** The root folder of a ref's source, or why not. A root that is a link is refused; a missing one is `not_found`. */
export async function resolveAppsRoot(
  ref: AppRef,
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; root: string } | Extract<AppDirResult, { ok: false }>> {
  const root = ref.source === "arc" ? roots.arcDir() : await roots.projectDir(ref.projectId);
  if (!root) {
    return { ok: false, code: "no_project_workspace", message: "This project has no default workspace, so no apps." };
  }
  try {
    const stat = await lstat(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return { ok: false, code: "unsafe_root", message: "The apps folder is a link or not a folder." };
    }
  } catch (error) {
    if (isMissing(error)) {
      return { ok: false, code: "not_found", message: "There is no apps folder." };
    }
    throw error;
  }
  return { ok: true, root };
}

/** Checks one entry of a root: a real directory, not a link, inside the root once both are resolved. */
export async function checkAppFolder(root: string, name: string): Promise<AppDirResult> {
  const dir = path.join(root, name);
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { ok: false, code: "unsafe_folder", message: `"${name}" is a link or not a folder.` };
  }
  const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)]);
  if (!isPathInside(realRoot, realDir) || realRoot === realDir) {
    return { ok: false, code: "unsafe_folder", message: `"${name}" resolves outside its apps folder.` };
  }
  return { ok: true, dir: realDir, root: realRoot };
}

/** The checked real directory of an app, or why not. Part 2 serves an app from this root and nothing else. */
export async function resolveAppDir(ref: AppRef, roots: AppRoots = DEFAULT_APP_ROOTS): Promise<AppDirResult> {
  if (!isAppName(ref.name)) {
    return { ok: false, code: "invalid_name", message: "An app name is a lowercase slug: a-z, 0-9 and dashes." };
  }
  const rooted = await resolveAppsRoot(ref, roots);
  if (!rooted.ok) {
    return rooted;
  }
  const entries = await readdir(rooted.root);
  // The listed entry, never the name joined blindly: the pattern already rules out separators and dots.
  if (!entries.includes(ref.name)) {
    return { ok: false, code: "not_found", message: `There is no app "${ref.name}".` };
  }
  return checkAppFolder(rooted.root, ref.name);
}
