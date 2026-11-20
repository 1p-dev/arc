/**
 * Writing project apps: add one from a bounded set of files, copy one (Arc's or a project's) into a project, and
 * remove one. Arc's own folder is never written. Every write lands in a temporary folder beside the target, which is
 * then renamed into place, so a half-written app is never listed; a name that is already taken is refused, so a
 * repeated call is a safe error and never an overwrite.
 *
 * There is no workspace trash to move a removed app to, so `remove` deletes the folder, and only with `confirm`;
 * without it, it answers what it would remove.
 */

import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { namesSecretBearingFile } from "../workspaces/protected-names.js";
import { checkAppFolder, DEFAULT_APP_ROOTS, resolveAppDir, type AppRoots } from "./folders.js";
import { APP_ENTRY_FILE, APP_MANIFEST_FILE, isAppName, parseAppManifestText } from "./manifest.js";
import type { AppRef } from "./types.js";

export const APP_MAX_FILES = 30;
export const APP_MAX_BYTES = 1024 * 1024;

export type AppFile = { path: string; content: string };
export type AppWriteCode =
  | "invalid_name"
  | "invalid_files"
  | "invalid_manifest"
  | "no_project_workspace"
  | "not_found"
  | "already_exists"
  | "not_writable"
  | "unsafe_folder"
  | "unsafe_root";
export type AppWriteFailure = { ok: false; code: AppWriteCode; message: string };

const fail = (code: AppWriteCode, message: string): AppWriteFailure => ({ ok: false, code, message });

/** Why a relative file path cannot be written into an app, or null. Checked raw and after percent-decoding. */
export function appFilePathProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 200) {
    return "a path is a non-empty string of at most 200 characters";
  }
  let decoded = value;
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) {
        break;
      }
      decoded = next;
    } catch {
      return `"${value}" is not a plain relative path`;
    }
  }
  for (const form of [value, decoded]) {
    if (form.includes("\\") || form.includes("\0") || form.startsWith("/") || /^[a-zA-Z]:/.test(form)) {
      return `"${value}" must be a relative path with forward slashes`;
    }
    if (form.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
      return `"${value}" must not hold empty, "." or ".." segments`;
    }
  }
  if (namesSecretBearingFile(value) || namesSecretBearingFile(decoded)) {
    return `"${value}" names a secret-bearing file, which an app never holds`;
  }
  return null;
}

/** Checks a file set: bounded, plain relative paths, no repeats, an `index.html` and an `app.json` that parses. */
export function checkAppFiles(files: unknown, name: string): { ok: true; files: AppFile[] } | AppWriteFailure {
  if (!Array.isArray(files) || files.length === 0 || files.length > APP_MAX_FILES) {
    return fail("invalid_files", `files is a list of 1 to ${APP_MAX_FILES} { path, content } entries`);
  }
  const out: AppFile[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of files as Array<Record<string, unknown>>) {
    const problem = appFilePathProblem(file?.path);
    if (problem) {
      return fail("invalid_files", problem);
    }
    if (typeof file.content !== "string") {
      return fail("invalid_files", `"${String(file.path)}" needs text content`);
    }
    const key = (file.path as string).normalize("NFC").toLowerCase();
    if (seen.has(key)) {
      return fail("invalid_files", `"${String(file.path)}" is listed twice (names differing only by case count)`);
    }
    seen.add(key);
    bytes += Buffer.byteLength(file.content, "utf8");
    out.push({ path: file.path as string, content: file.content });
  }
  if (bytes > APP_MAX_BYTES) {
    return fail("invalid_files", `an app holds at most ${APP_MAX_BYTES} bytes`);
  }
  const manifest = out.find((file) => file.path === APP_MANIFEST_FILE);
  if (!manifest || !out.some((file) => file.path === APP_ENTRY_FILE)) {
    return fail("invalid_files", `an app needs ${APP_MANIFEST_FILE} and ${APP_ENTRY_FILE} at its top`);
  }
  const parsed = parseAppManifestText(manifest.content, name);
  if (!parsed.ok) {
    return fail("invalid_manifest", parsed.problems.join("; "));
  }
  return { ok: true, files: out };
}

/** The project's `apps/` folder, made when missing, never a link. */
async function projectRoot(projectId: string, roots: AppRoots): Promise<{ ok: true; root: string } | AppWriteFailure> {
  const root = await roots.projectDir(projectId);
  if (!root) {
    return fail("no_project_workspace", "This project has no default workspace to keep apps in.");
  }
  await mkdir(root, { recursive: true });
  const stat = await lstat(root);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return fail("unsafe_root", "The project's apps folder is a link or not a folder.");
  }
  return { ok: true, root };
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Writes `files` into a fresh folder beside `root/name`, then renames it into place. */
async function writeAppFolder(root: string, name: string, files: AppFile[]): Promise<{ ok: true } | AppWriteFailure> {
  const target = path.join(root, name);
  if (await exists(target)) {
    return fail("already_exists", `There is already an app "${name}" in this project.`);
  }
  const staging = path.join(root, `.${name}.${randomUUID()}.tmp`);
  try {
    await mkdir(staging);
    for (const file of files) {
      const destination = path.join(staging, ...file.path.split("/"));
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.content, { flag: "wx" });
    }
    if (await exists(target)) {
      return fail("already_exists", `There is already an app "${name}" in this project.`);
    }
    await rename(staging, target);
    return { ok: true };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function addApp(
  params: { projectId: string; name: unknown; files: unknown },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; ref: AppRef } | AppWriteFailure> {
  if (!isAppName(params.name)) {
    return fail("invalid_name", "An app name is a lowercase slug of at most 40 characters: a-z, 0-9 and dashes.");
  }
  const name = params.name;
  const checked = checkAppFiles(params.files, name);
  if (!checked.ok) {
    return checked;
  }
  const rooted = await projectRoot(params.projectId, roots);
  if (!rooted.ok) {
    return rooted;
  }
  const written = await writeAppFolder(rooted.root, name, checked.files);
  return written.ok ? { ok: true, ref: { source: "project", projectId: params.projectId, name } } : written;
}

/** Every regular file under `dir`, as relative POSIX paths; a link anywhere refuses the copy. */
async function readTree(dir: string, prefix = ""): Promise<AppFile[] | null> {
  const files: AppFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const inner = await readTree(path.join(dir, entry.name), rel);
      if (!inner) {
        return null;
      }
      files.push(...inner);
    } else if (entry.isFile()) {
      files.push({ path: rel, content: await readFile(path.join(dir, entry.name), "utf8") });
    } else {
      return null;
    }
    if (files.length > APP_MAX_FILES) {
      return files;
    }
  }
  return files;
}

/** Copies an app into a project under `name` (`<name>-copy` by default), rewriting the copy's manifest `name`. */
export async function copyApp(
  params: { from: AppRef; projectId: string; name?: unknown },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; ref: AppRef } | AppWriteFailure> {
  const name = params.name === undefined ? `${params.from.name}-copy` : params.name;
  if (!isAppName(name)) {
    return fail("invalid_name", "An app name is a lowercase slug of at most 40 characters: a-z, 0-9 and dashes.");
  }
  const source = await resolveAppDir(params.from, roots);
  if (!source.ok) {
    return fail(source.code === "invalid_name" ? "invalid_name" : "not_found", source.message);
  }
  const tree = await readTree(source.dir);
  if (!tree) {
    return fail("unsafe_folder", "The app to copy holds a link or something other than files and folders.");
  }
  const files = tree.map((file) => {
    if (file.path !== APP_MANIFEST_FILE) {
      return file;
    }
    try {
      return { ...file, content: `${JSON.stringify({ ...JSON.parse(file.content), name }, null, 2)}\n` };
    } catch {
      return file;
    }
  });
  return addApp({ projectId: params.projectId, name, files }, roots);
}

export type RemovePlan = { files: number; bytes: number };

async function measure(dir: string): Promise<RemovePlan> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const inner = await measure(full);
      files += inner.files;
      bytes += inner.bytes;
    } else {
      files += 1;
      bytes += (await lstat(full)).size;
    }
  }
  return { files, bytes };
}

/** Removes a project app's folder with `confirm`; without it, answers what it would remove. Arc's apps are refused. */
export async function removeAppFolder(
  params: { ref: AppRef; confirm: boolean },
  roots: AppRoots = DEFAULT_APP_ROOTS,
): Promise<{ ok: true; removed: boolean; plan: RemovePlan } | AppWriteFailure> {
  if (params.ref.source !== "project") {
    return fail("not_writable", "Arc's own apps ship with Arc and cannot be removed; copy one to change it.");
  }
  const resolved = await resolveAppDir(params.ref, roots);
  if (!resolved.ok) {
    return fail(resolved.code === "no_project_workspace" ? "no_project_workspace" : "not_found", resolved.message);
  }
  // Checked again just before the delete: the folder must still be the real one inside the root.
  const again = await checkAppFolder(resolved.root, params.ref.name);
  if (!again.ok) {
    return fail("unsafe_folder", again.message);
  }
  const plan = await measure(again.dir);
  if (!params.confirm) {
    return { ok: true, removed: false, plan };
  }
  await rm(again.dir, { recursive: true, force: false });
  return { ok: true, removed: true, plan };
}
