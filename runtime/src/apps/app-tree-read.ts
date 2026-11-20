/**
 * Reading an app's folder for a copy: every plain file under it, as bytes, and nothing else.
 *
 * The folder is agent-writable, so a name is not trusted to mean what it meant when it was listed. Each file is
 * opened without following a link and proven, after the open, to sit inside the app's real folder
 * (`openContainedFileSync`): a folder swapped for a link mid-walk reaches files elsewhere, and those are refused. A
 * file another name shares (a hard link, which can name a file outside, `1p.json` among them) is refused, since
 * nothing about its name or real path shows where else it lives. A file's size is checked against what is left of
 * the app's budget before a byte is read, so a sparse file of gigabytes costs nothing. The walk is bounded too: a
 * folder is streamed, and a tree with more entries than an app could hold stops at the first one past the bound.
 */

import { closeSync } from "node:fs";
import { opendir } from "node:fs/promises";
import path from "node:path";
import { openContainedFileSync, readDescriptorRange, type ContainedFile } from "../workspaces/pinned-fs.js";
import {
  APP_MAX_BYTES,
  APP_MAX_FILES,
  APP_MAX_PATH_LENGTH,
  failWrite,
  TOO_MANY_BYTES,
  type AppFile,
  type AppWriteFailure,
} from "./app-files.js";
import { safeErrorCode } from "./apps-log.js";

/** Files and folders together: room for every file an app may hold, each a few folders deep. */
const MAX_TREE_ENTRIES = APP_MAX_FILES * 4;

const UNSAFE = "The app to copy holds a link, a hard-linked file or something other than plain files and folders.";
const TOO_MANY_FILES = `an app holds 1 to ${APP_MAX_FILES} files`;

type TreeRead = { ok: true; files: AppFile[] } | AppWriteFailure;

/** Every plain file under `appDir` (an app's checked real folder), as relative POSIX paths and bytes. */
export async function readAppTree(appDir: string): Promise<TreeRead> {
  const state = { files: [] as AppFile[], bytes: 0, entries: 0 };
  const failed = await walk(appDir, appDir, "", state);
  return failed ?? { ok: true, files: state.files };
}

async function walk(
  appDir: string,
  folder: string,
  prefix: string,
  state: { files: AppFile[]; bytes: number; entries: number },
): Promise<AppWriteFailure | null> {
  for await (const entry of await opendir(folder)) {
    state.entries += 1;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (state.entries > MAX_TREE_ENTRIES || state.files.length >= APP_MAX_FILES) {
      return failWrite("invalid_files", TOO_MANY_FILES);
    }
    if (rel.length > APP_MAX_PATH_LENGTH) {
      return failWrite("invalid_files", `a path inside an app is at most ${APP_MAX_PATH_LENGTH} characters`);
    }
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      const inner = await walk(appDir, full, rel, state);
      if (inner) {
        return inner;
      }
      continue;
    }
    if (!entry.isFile()) {
      return failWrite("unsafe_folder", UNSAFE);
    }
    const read = await readContainedFile(appDir, full, APP_MAX_BYTES - state.bytes);
    if (!read.ok) {
      return read;
    }
    state.bytes += read.bytes.length;
    state.files.push({ path: rel, bytes: read.bytes });
  }
  return null;
}

async function readContainedFile(
  appDir: string,
  abs: string,
  budget: number,
): Promise<{ ok: true; bytes: Buffer } | AppWriteFailure> {
  let held: ContainedFile;
  try {
    held = openContainedFileSync(appDir, abs, { noFollow: true, rejectHardlinks: true });
  } catch (error) {
    return failWrite("unsafe_folder", UNSAFE, safeErrorCode(error));
  }
  try {
    if (held.stat.size > budget) {
      return failWrite("invalid_files", TOO_MANY_BYTES);
    }
    return { ok: true, bytes: await readDescriptorRange(held.fd, 0, held.stat.size) };
  } finally {
    closeSync(held.fd);
  }
}
