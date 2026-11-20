/**
 * Writing project apps: add one from a bounded set of files, copy one (Arc's or a project's) into a project, and
 * remove one. Arc's own folder is never written. How a write lands safely in an agent-writable workspace is
 * `app-folder-write.ts`; how a copy reads its source is `app-tree-read.ts`.
 *
 * There is no workspace trash to move a removed app to, so `remove` deletes the folder, and only with `confirm`;
 * without it, it answers what it would remove. The delete is the workspace layer's own tree delete
 * (`deleteWorkspaceTree`): no linked folder on the way, the folder's identity checked again at the commit, and every
 * entry removed through the held folder that holds it, never following a link (`pinned-tree.ts`). The dry run's count
 * walks the same way (`pinned-measure.ts`), so a folder swapped for a link counts nothing from where it points.
 * Before the delete, the workspace's protection lists are asked, as every other destructive workspace call asks them.
 */

import { deleteWorkspaceTree, isProtectedPath, protectedPathsWithin } from "../workspaces/files.js";
import { pinContainedDirectorySync } from "../workspaces/pinned-fs.js";
import { measurePinnedTree } from "../workspaces/pinned-measure.js";
import { checkAppFiles, checkAppTree, failWrite, type AppFile, type AppWriteFailure } from "./app-files.js";
import { writeProjectApp } from "./app-folder-write.js";
import { readAppTree } from "./app-tree-read.js";
import { safeErrorCode } from "./apps-log.js";
import {
  APPS_DIRNAME,
  checkAppFolder,
  DEFAULT_APP_ROOTS,
  resolveAppDir,
  type AppRoots,
  type AppsRoot,
} from "./folders.js";
import { APP_MANIFEST_FILE, isAppName } from "./manifest.js";
import type { AppRef } from "./types.js";

const INVALID_NAME = "An app name is a lowercase slug of at most 40 characters: a-z, 0-9 and dashes.";

export async function addApp(
  params: { projectId: string; name: unknown; files: unknown },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; ref: AppRef } | AppWriteFailure> {
  if (!isAppName(params.name)) {
    return failWrite("invalid_name", INVALID_NAME);
  }
  const checked = checkAppFiles(params.files, params.name);
  return checked.ok ? writeChecked(params.projectId, params.name, checked.files, roots) : checked;
}

async function writeChecked(
  projectId: string,
  name: string,
  files: AppFile[],
  roots: AppRoots,
): Promise<{ ok: true; ref: AppRef } | AppWriteFailure> {
  const workspace = await roots.projectWorkspace(projectId);
  if (!workspace) {
    return failWrite("no_project_workspace", "This project has no default workspace to keep apps in.");
  }
  const written = await writeProjectApp(workspace, name, files);
  return written.ok ? { ok: true, ref: { source: "project", projectId, name } } : written;
}

/** Copies an app into a project under `name` (`<name>-copy` by default), rewriting the copy's manifest `name`. */
export async function copyApp(
  params: { from: AppRef; projectId: string; name?: unknown },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; ref: AppRef } | AppWriteFailure> {
  const name = params.name === undefined ? `${params.from.name}-copy` : params.name;
  if (!isAppName(name)) {
    return failWrite("invalid_name", INVALID_NAME);
  }
  const source = await resolveAppDir(params.from, roots);
  if (!source.ok) {
    return failWrite(source.code, source.message);
  }
  const tree = await readAppTree(source.dir);
  if (!tree.ok) {
    return tree;
  }
  const files = tree.files.map((file) => {
    if (file.path !== APP_MANIFEST_FILE) {
      return file;
    }
    try {
      const manifest: unknown = JSON.parse(file.bytes.toString("utf8"));
      const renamed = manifest && typeof manifest === "object" ? { ...manifest, name } : manifest;
      return { ...file, bytes: Buffer.from(`${JSON.stringify(renamed, null, 2)}\n`, "utf8") };
    } catch {
      return file;
    }
  });
  const checked = checkAppTree(files, name);
  return checked.ok ? writeChecked(params.projectId, name, checked.files, roots) : checked;
}

export type RemovePlan = { files: number; bytes: number };

/** How many entries the dry run counts before it stops: an agent can fill a folder with any number. */
const MEASURE_MAX_ENTRIES = 10_000;

/**
 * What a remove would take, counted up to a bound rather than over a tree of any size, through the apps folder held
 * open and proven to be the workspace's own. A link is counted as itself and never followed.
 */
async function measureApp(root: AppsRoot, name: string): Promise<RemovePlan> {
  const apps = pinContainedDirectorySync(root.boundary, root.real, undefined, root.real);
  try {
    return await measurePinnedTree(apps, name, MEASURE_MAX_ENTRIES);
  } finally {
    apps.close();
  }
}

/** Removes a project app's folder with `confirm`; without it, answers what it would remove. Arc's apps are refused. */
export async function removeAppFolder(
  params: { ref: AppRef; confirm: boolean },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; removed: boolean; plan: RemovePlan } | AppWriteFailure> {
  if (params.ref.source !== "project") {
    return failWrite("not_writable", "Arc's own apps ship with Arc and cannot be removed; copy one to change it.");
  }
  const resolved = await resolveAppDir(params.ref, roots);
  if (!resolved.ok) {
    return failWrite(resolved.code, resolved.message);
  }
  const { root } = resolved;
  const relative = `${APPS_DIRNAME}/${params.ref.name}`;
  const protection = root.workspace?.protection;
  if (!protection || isProtectedPath(protection, relative) || protectedPathsWithin(protection, relative).length > 0) {
    return failWrite("protected_path", `"${relative}" is protected in this workspace and cannot be removed.`);
  }
  let plan: RemovePlan;
  try {
    plan = await measureApp(root, params.ref.name);
  } catch (error) {
    return failWrite(
      "unsafe_folder",
      "The app's folder changed or could not be read while it was counted, so nothing was removed.",
      safeErrorCode(error),
    );
  }
  if (!params.confirm) {
    return { ok: true, removed: false, plan };
  }
  try {
    await deleteWorkspaceTree({ provider: "local", uri: root.boundary }, relative, async () => {
      // At the commit boundary: still the app's own real folder in the workspace's own apps folder.
      const again = await checkAppFolder(root, params.ref.name);
      if (!again.ok) {
        throw new Error("app_folder_changed");
      }
    });
  } catch (error) {
    return failWrite(
      "unsafe_folder",
      "The app's folder changed or could not be read while it was being removed, so it may not be fully removed. Nothing outside it was touched.",
      safeErrorCode(error),
    );
  }
  return { ok: true, removed: true, plan };
}
