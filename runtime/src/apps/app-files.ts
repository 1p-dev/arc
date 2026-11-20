/**
 * An app's file set, before anything is written: bounded, plain relative paths, no repeats by case or Unicode
 * normalization, an `index.html` and an `app.json` that parses for the app's name. Files are bytes, so a copy carries
 * an image or a font unchanged; `add` takes text and turns it into bytes at its boundary.
 */

import { namesSecretBearingFile } from "../workspaces/protected-names.js";
import { APP_ENTRY_FILE, APP_MANIFEST_FILE, parseAppManifestText } from "./manifest.js";

export const APP_MAX_FILES = 30;
export const APP_MAX_BYTES = 1024 * 1024;
/** The longest relative path inside an app, which also bounds how deep a copied tree can go. */
export const APP_MAX_PATH_LENGTH = 200;

export type AppFile = { path: string; bytes: Buffer };
export type AppWriteCode =
  | "invalid_name"
  | "invalid_files"
  | "invalid_manifest"
  | "no_project_workspace"
  | "not_found"
  | "already_exists"
  | "not_writable"
  | "protected_path"
  | "unsafe_folder"
  | "unsafe_root";
/** A refusal. `cause` is a code (an errno code or one of ours), never text, safe to log and to answer. */
export type AppWriteFailure = { ok: false; code: AppWriteCode; message: string; cause?: string };

export const failWrite = (code: AppWriteCode, message: string, cause?: string): AppWriteFailure => ({
  ok: false,
  code,
  message,
  ...(cause ? { cause } : {}),
});

export const TOO_MANY_BYTES = `an app holds at most ${APP_MAX_BYTES} bytes`;

/** Why a relative file path cannot be written into an app, or null. Checked raw and after percent-decoding. */
export function appFilePathProblem(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > APP_MAX_PATH_LENGTH) {
    return `a path is a non-empty string of at most ${APP_MAX_PATH_LENGTH} characters`;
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

/** Checks a file set of bytes, from `add` or read from an app being copied. */
export function checkAppTree(files: AppFile[], name: string): { ok: true; files: AppFile[] } | AppWriteFailure {
  if (files.length === 0 || files.length > APP_MAX_FILES) {
    return failWrite("invalid_files", `an app holds 1 to ${APP_MAX_FILES} files`);
  }
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    const problem = appFilePathProblem(file.path);
    if (problem) {
      return failWrite("invalid_files", problem);
    }
    const key = file.path.normalize("NFC").toLowerCase();
    if (seen.has(key)) {
      return failWrite("invalid_files", `"${file.path}" is listed twice (names differing only by case count)`);
    }
    seen.add(key);
    bytes += file.bytes.length;
  }
  if (bytes > APP_MAX_BYTES) {
    return failWrite("invalid_files", TOO_MANY_BYTES);
  }
  const manifest = files.find((file) => file.path === APP_MANIFEST_FILE);
  if (!manifest || !files.some((file) => file.path === APP_ENTRY_FILE)) {
    return failWrite("invalid_files", `an app needs ${APP_MANIFEST_FILE} and ${APP_ENTRY_FILE} at its top`);
  }
  const parsed = parseAppManifestText(manifest.bytes.toString("utf8"), name);
  if (!parsed.ok) {
    return failWrite("invalid_manifest", parsed.problems.join("; "));
  }
  return { ok: true, files };
}

/** `add`'s boundary: a list of `{ path, content }` with text content, as bytes, then checked as any file set. */
export function checkAppFiles(files: unknown, name: string): { ok: true; files: AppFile[] } | AppWriteFailure {
  if (!Array.isArray(files) || files.length === 0 || files.length > APP_MAX_FILES) {
    return failWrite("invalid_files", `files is a list of 1 to ${APP_MAX_FILES} { path, content } entries`);
  }
  const out: AppFile[] = [];
  for (const file of files as unknown[]) {
    const entry = file && typeof file === "object" ? (file as Record<string, unknown>) : {};
    const problem = appFilePathProblem(entry.path);
    if (problem || typeof entry.path !== "string") {
      return failWrite("invalid_files", problem ?? "a path is a string");
    }
    if (typeof entry.content !== "string") {
      return failWrite("invalid_files", `"${entry.path}" needs text content`);
    }
    out.push({ path: entry.path, bytes: Buffer.from(entry.content, "utf8") });
  }
  return checkAppTree(out, name);
}
