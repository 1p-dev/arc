/**
 * Where a read-only copy's snapshot lives: `state/sharing/readonly/<id>/`,
 * apart from the chat's transcript, as `snapshot.json` and `files/<index>`.
 *
 * A snapshot is written whole into a staging folder and renamed into place, so
 * the public page never reads half of one: an update replaces the folder in
 * one rename, and the old one is deleted after. Ending a copy deletes the
 * folder. The id is the copy's own UUID, checked here before it names a path.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { playerOneStatePath } from "../../canon/paths.js";
import type { ReadonlySnapshot } from "./types.js";

const ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SNAPSHOT_FILE = "snapshot.json";
const FILES_DIR = "files";

export function readonlyRoot(): string {
  return playerOneStatePath("sharing", "readonly");
}

function copyDir(localId: string): string {
  if (!ID_SHAPE.test(localId)) {
    throw new Error("not a copy id");
  }
  return path.join(readonlyRoot(), localId);
}

/**
 * A staging folder for one snapshot, and the name of its files' folder: write
 * `snapshot.json` and the files into it, then `commitReadonlyStage`. The files'
 * folder is named for this snapshot and recorded in it (`filesDir`), so a file
 * is always read from the snapshot that names it: a reader holding an older
 * snapshot while a newer one lands finds no file, never another one's bytes.
 */
export async function openReadonlyStage(localId: string): Promise<{ stage: string; filesDir: string }> {
  copyDir(localId);
  const stage = path.join(readonlyRoot(), `.stage-${localId}-${randomUUID()}`);
  const filesDir = `${FILES_DIR}-${randomUUID()}`;
  await fs.mkdir(path.join(stage, filesDir), { recursive: true, mode: 0o700 });
  return { stage, filesDir };
}

export function readonlyStageFile(stage: string, filesDir: string, index: number): string {
  return path.join(stage, filesDir, String(index));
}

export async function writeReadonlyStageSnapshot(stage: string, snapshot: ReadonlySnapshot): Promise<number> {
  const body = JSON.stringify(snapshot);
  await fs.writeFile(path.join(stage, SNAPSHOT_FILE), body, { mode: 0o600 });
  return Buffer.byteLength(body, "utf8");
}

export async function discardReadonlyStage(stage: string): Promise<void> {
  await fs.rm(stage, { recursive: true, force: true });
}

/** Put a staged snapshot in place of the copy's current one, in one rename. */
export async function commitReadonlyStage(localId: string, stage: string): Promise<void> {
  const target = copyDir(localId);
  const retired = path.join(readonlyRoot(), `.retired-${localId}-${randomUUID()}`);
  let moved = false;
  try {
    await fs.rename(target, retired);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  await fs.rename(stage, target);
  if (moved) {
    await fs.rm(retired, { recursive: true, force: true });
  }
}

/** The copy's snapshot, or null when it has none (ended, never taken, a backup restored without it). */
export async function readReadonlySnapshot(localId: string): Promise<ReadonlySnapshot | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(copyDir(localId), SNAPSHOT_FILE), "utf8")) as unknown;
    const record = parsed && typeof parsed === "object" ? (parsed as Partial<ReadonlySnapshot>) : null;
    return record?.v === 1 && Array.isArray(record.items) && Array.isArray(record.files)
      ? (record as ReadonlySnapshot)
      : null;
  } catch {
    return null;
  }
}

const FILES_DIR_SHAPE = /^files(-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/;

/** One file of a snapshot by its index, from the folder that snapshot names, or null. */
export async function readReadonlyFile(
  localId: string,
  index: number,
  filesDir: string = FILES_DIR,
): Promise<Buffer | null> {
  if (!Number.isSafeInteger(index) || index < 0 || !FILES_DIR_SHAPE.test(filesDir)) {
    return null;
  }
  try {
    return await fs.readFile(path.join(copyDir(localId), filesDir, String(index)));
  } catch {
    return null;
  }
}

/**
 * Carry one file of the copy's snapshot in place into a stage as it is: a hard
 * link (both folders are under the copies' root), or a copy where a link cannot
 * be made. Answers false when the snapshot has no such file.
 */
export async function carryReadonlyFile(
  localId: string,
  index: number,
  fromDir: string,
  stage: string,
  toDir: string,
): Promise<boolean> {
  if (!Number.isSafeInteger(index) || index < 0 || !FILES_DIR_SHAPE.test(fromDir)) {
    return false;
  }
  const from = path.join(copyDir(localId), fromDir, String(index));
  const to = readonlyStageFile(stage, toDir, index);
  try {
    await fs.link(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
  }
  try {
    await fs.copyFile(from, to);
    return true;
  } catch {
    return false;
  }
}

/** Delete the copy's snapshot and its files. */
export async function deleteReadonlySnapshot(localId: string): Promise<void> {
  await fs.rm(copyDir(localId), { recursive: true, force: true });
}

const LEFTOVER_AGE_MS = 60 * 60_000;

/**
 * Remove what no copy owns, once it is an hour old (a snapshot is put in place
 * before its row is written, so a younger one may be a copy being made): a
 * staging or retired folder a crash left, and a copy's folder whose row is
 * gone. Answers how many were removed.
 */
export async function removeReadonlyLeftovers(hasCopy: (localId: string) => boolean, now: number): Promise<number> {
  let entries: string[];
  try {
    entries = await fs.readdir(readonlyRoot());
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const full = path.join(readonlyRoot(), name);
    const transient = name.startsWith(".stage-") || name.startsWith(".retired-");
    if (!transient && (!ID_SHAPE.test(name) || hasCopy(name))) {
      continue;
    }
    // Young folders are left alone: a snapshot is put in place before its row is written.
    const stat = await fs.stat(full).catch(() => null);
    if (!stat || now - stat.mtimeMs < LEFTOVER_AGE_MS) {
      continue;
    }
    await fs.rm(full, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
