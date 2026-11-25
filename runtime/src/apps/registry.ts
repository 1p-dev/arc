/**
 * The Arc apps registry: every app in Arc's own folder and in the asked projects' folders, each as a row that reads
 * or a row of problems. One bad app (a missing or oversized `app.json`, no `index.html`, a manifest that fails, a
 * link, a folder that cannot be read) affects only its own row and never the list.
 *
 * Reads only: nothing here writes, and nothing caches, so an agent's fix shows on the next list.
 */

import { lstat } from "node:fs/promises";
import path from "node:path";
import { readSafeExistingFileAsync } from "../knowledge/memory-space-safe-read.js";
import {
  checkAppFolder,
  DEFAULT_APP_ROOTS,
  listAppsRoot,
  resolveAppDir,
  resolveAppsRoot,
  type AppRoots,
} from "./folders.js";
import {
  APP_ENTRY_FILE,
  APP_MANIFEST_FILE,
  APP_MANIFEST_MAX_BYTES,
  APP_NAME_PATTERN,
  isAppName,
  parseAppManifestText,
} from "./manifest.js";
import { appRefKey, type AppEntry, type AppRef } from "./types.js";

const problemsRow = (ref: AppRef, problems: string[]): AppEntry => ({
  ref,
  key: appRefKey(ref),
  ok: false,
  problems,
});

/** The `index.html` is a regular file with one link (a hard link could name a file outside the folder). */
async function entryProblem(dir: string): Promise<string | null> {
  try {
    const stat = await lstat(path.join(dir, APP_ENTRY_FILE));
    return stat.isFile() && stat.nlink === 1 ? null : `${APP_ENTRY_FILE} is a link or not a regular file`;
  } catch {
    return `${APP_ENTRY_FILE} is missing`;
  }
}

/**
 * Reads one app from its checked folder. The manifest is read through the descriptor walk from `boundary` (the
 * workspace's root, or Arc's folder), so an `apps/` or app folder swapped for a link since the check is refused.
 */
async function readAppAt(ref: AppRef, dir: string, boundary: string): Promise<AppEntry> {
  const manifestPath = path.join(dir, APP_MANIFEST_FILE);
  let text: string | null;
  try {
    const stat = await lstat(manifestPath);
    if (stat.isFile() && stat.nlink > 1) {
      return problemsRow(ref, [`${APP_MANIFEST_FILE} is hard-linked; write it as a file of its own`]);
    }
    text = await readSafeExistingFileAsync(
      boundary,
      manifestPath,
      "app_unsafe",
      "app_unreadable",
      APP_MANIFEST_MAX_BYTES,
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      text = null;
    } else {
      return problemsRow(ref, [
        code === "app_unsafe"
          ? `${APP_MANIFEST_FILE} is a link or not a regular file`
          : `${APP_MANIFEST_FILE} cannot be read or is larger than ${APP_MANIFEST_MAX_BYTES} bytes`,
      ]);
    }
  }
  if (text === null) {
    return problemsRow(ref, [`${APP_MANIFEST_FILE} is missing`]);
  }
  const parsed = parseAppManifestText(text, ref.name);
  const entry = await entryProblem(dir);
  if (!parsed.ok || entry) {
    return problemsRow(ref, [...(parsed.ok ? [] : parsed.problems), ...(entry ? [entry] : [])]);
  }
  return { ref, key: appRefKey(ref), ok: true, manifest: parsed.manifest, trust: ref.source };
}

const refFor = (source: { projectId?: string }, name: string): AppRef =>
  source.projectId ? { source: "project", projectId: source.projectId, name } : { source: "arc", name };

/** Every app of one source, sorted by name. A source without a folder has none. */
async function listSource(source: { projectId?: string }, roots: AppRoots): Promise<AppEntry[]> {
  // A root that is a link is reported once, as a row with an empty name; a missing root has no apps.
  const rootRef = refFor(source, "");
  const rooted = await resolveAppsRoot(rootRef, roots);
  if (!rooted.ok) {
    return rooted.code === "unsafe_root" ? [problemsRow(rootRef, [rooted.message])] : [];
  }
  let names: string[];
  try {
    // Through the folder held open, so an `apps/` swapped for a link since the check lists nothing from elsewhere.
    const listed = await listAppsRoot(rooted.root);
    if (!listed.ok) {
      return listed.code === "unsafe_root" ? [problemsRow(rootRef, [listed.message])] : [];
    }
    names = listed.entries
      // A dot folder is a write in progress (`write.ts`) or the workspace's own, never an app.
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return [];
  }
  const rows: AppEntry[] = [];
  for (const name of names) {
    const ref = refFor(source, name);
    if (!isAppName(name)) {
      rows.push(problemsRow(ref, [`the folder name must match ${APP_NAME_PATTERN.source}`]));
      continue;
    }
    try {
      const checked = await checkAppFolder(rooted.root, name);
      rows.push(
        checked.ok ? await readAppAt(ref, checked.dir, checked.root.boundary) : problemsRow(ref, [checked.message]),
      );
    } catch {
      rows.push(problemsRow(ref, ["the folder cannot be read"]));
    }
  }
  return rows;
}

/** Arc's apps, then each asked project's, in the order asked. */
export async function listApps(
  params: { projectIds?: readonly string[] },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<AppEntry[]> {
  const rows = await listSource({}, roots);
  for (const projectId of new Set(params.projectIds ?? [])) {
    rows.push(...(await listSource({ projectId }, roots)));
  }
  return rows;
}

/** One app's row, or null when there is no such app. */
export async function getApp(ref: AppRef, roots: AppRoots = DEFAULT_APP_ROOTS): Promise<AppEntry | null> {
  const resolved = await resolveAppDir(ref, roots);
  if (!resolved.ok) {
    return resolved.code === "not_found" || resolved.code === "no_project_workspace" || resolved.code === "invalid_name"
      ? null
      : problemsRow(ref, [resolved.message]);
  }
  return readAppAt(ref, resolved.dir, resolved.root.boundary);
}
