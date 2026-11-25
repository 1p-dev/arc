/**
 * Writing a new app folder into a project's `apps/`.
 *
 * The workspace is agent-writable, so `apps/` (or a folder inside the staging folder) can be swapped for a link
 * between any two calls. Every step therefore goes through a folder held open and proven to be the one meant
 * (`pinContainedDirectorySync` with the real path expected): the workspace's root, then its own `apps`, then the
 * staging folder and each folder made inside it. A swap of a name after it was held changes nothing that is written;
 * a swap before it was held is refused. Files are created exclusively (`wx`), so a name planted in the staging
 * folder is never written through.
 *
 * The files land in a dot folder beside the target, which is then renamed into place, so a half-written app is
 * never listed; a name that is already taken is refused, so a repeated call is a safe error and never an overwrite.
 * A staging folder left by a refused write is removed through the held `apps` folder by `removePinnedTree`, so links
 * are never followed.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, renameSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pinContainedDirectorySync, type PinnedDirectory } from "../workspaces/pinned-fs.js";
import { removePinnedTree } from "../workspaces/pinned-tree.js";
import { failWrite, type AppFile, type AppWriteFailure } from "./app-files.js";
import { APP_STAGING_LEFT_EVT, appsLog, safeErrorCode } from "./apps-log.js";
import { APPS_DIRNAME, type AppsWorkspace } from "./folders.js";

/** Codes that mean a name was swapped or planted under the write, which is refused rather than thrown. */
const SWAPPED = new Set(["invalid_workspace_path", "workspace_directory_changed", "EEXIST", "ELOOP", "ENOTDIR"]);
const TAKEN = new Set(["EEXIST", "ENOTEMPTY", "ENOTDIR"]);

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

function present(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Writes `files` as the app `name` in the workspace's `apps/`, made when missing. */
export async function writeProjectApp(
  workspace: AppsWorkspace,
  name: string,
  files: AppFile[],
): Promise<{ ok: true } | AppWriteFailure> {
  const apps = await holdAppsFolder(workspace);
  if (!apps.ok) {
    return apps;
  }
  try {
    return await writeStaged(apps.pin, name, files);
  } finally {
    apps.pin.close();
  }
}

/** The workspace's own `apps` folder, made when missing and held open, or why not. */
async function holdAppsFolder(workspace: AppsWorkspace): Promise<{ ok: true; pin: PinnedDirectory } | AppWriteFailure> {
  let boundary: string;
  try {
    boundary = realpathSync(workspace.root);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return failWrite("no_project_workspace", "This project's workspace folder is missing.");
    }
    throw error;
  }
  const top = pinContainedDirectorySync(boundary, boundary);
  try {
    const apps = top.entry(APPS_DIRNAME);
    await mkdir(apps).catch((error: unknown) => {
      if (errorCode(error) !== "EEXIST") {
        throw error;
      }
    });
    const stat = lstatSync(apps);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return failWrite("unsafe_root", "The project's apps folder is a link or not a folder.");
    }
    return { ok: true, pin: pinContainedDirectorySync(boundary, apps, undefined, path.join(boundary, APPS_DIRNAME)) };
  } catch (error) {
    if (SWAPPED.has(safeErrorCode(error))) {
      return failWrite("unsafe_root", "The project's apps folder is not the workspace's own.", safeErrorCode(error));
    }
    throw error;
  } finally {
    top.close();
  }
}

/** Folders inside the staging folder, made and held one segment at a time, each proven to be the one made. */
function folderHolder(staging: PinnedDirectory) {
  const held = new Map<string, PinnedDirectory>([["", staging]]);
  return {
    async hold(segments: string[]): Promise<PinnedDirectory> {
      let current = staging;
      for (let i = 0; i < segments.length; i += 1) {
        const key = segments.slice(0, i + 1).join("/");
        const known = held.get(key);
        if (known) {
          current = known;
          continue;
        }
        const segment = segments[i] ?? "";
        await mkdir(current.entry(segment)).catch((error: unknown) => {
          if (errorCode(error) !== "EEXIST") {
            throw error;
          }
        });
        current = pinContainedDirectorySync(
          staging.real,
          current.entry(segment),
          undefined,
          path.join(current.real, segment),
        );
        held.set(key, current);
      }
      return current;
    },
    /** Closes every folder held, the staging folder included. */
    close(): void {
      for (const pin of held.values()) {
        pin.close();
      }
    },
  };
}

async function writeStaged(
  apps: PinnedDirectory,
  name: string,
  files: AppFile[],
): Promise<{ ok: true } | AppWriteFailure> {
  const taken = failWrite("already_exists", `There is already an app "${name}" in this project.`);
  if (present(apps.entry(name))) {
    return taken;
  }
  const stagingName = `.${name}.${randomUUID()}.tmp`;
  try {
    return await fillAndPublish(apps, stagingName, name, files, taken);
  } finally {
    // After a publish there is nothing left here. A cleanup that is refused leaves a dot folder, never listed as an
    // app, and is logged here, where it is handled; the write's own answer stands.
    await removePinnedTree(apps, [stagingName], { missingOk: true }).catch((error: unknown) => {
      appsLog().warn({ evt: APP_STAGING_LEFT_EVT, app: name, cause: safeErrorCode(error) });
    });
  }
}

/** Writes `files` into the new staging folder `stagingName` and renames it into place as `name`. */
async function fillAndPublish(
  apps: PinnedDirectory,
  stagingName: string,
  name: string,
  files: AppFile[],
  taken: AppWriteFailure,
): Promise<{ ok: true } | AppWriteFailure> {
  const staging = apps.entry(stagingName);
  let folders: ReturnType<typeof folderHolder> | undefined;
  try {
    await mkdir(staging);
    folders = folderHolder(pinContainedDirectorySync(apps.real, staging, undefined, path.join(apps.real, stagingName)));
    for (const file of files) {
      const dirs = file.path.split("/");
      const fileName = dirs.pop() ?? "";
      const parent = await folders.hold(dirs);
      await writeFile(parent.entry(fileName), file.bytes, { flag: "wx" });
    }
    if (present(apps.entry(name))) {
      return taken;
    }
    try {
      renameSync(staging, apps.entry(name));
    } catch (error) {
      if (TAKEN.has(errorCode(error) ?? "")) {
        return taken;
      }
      throw error;
    }
    return { ok: true };
  } catch (error) {
    if (SWAPPED.has(safeErrorCode(error))) {
      return failWrite(
        "unsafe_folder",
        "A folder changed while the app was written, so nothing was kept.",
        safeErrorCode(error),
      );
    }
    throw error;
  } finally {
    folders?.close();
  }
}
