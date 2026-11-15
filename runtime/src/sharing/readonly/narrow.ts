/**
 * Showing a Copy's readers less, now (`retake-rule.ts`, `snapshot-narrow.ts`):
 * the stored snapshot is trimmed and masked again with the stored secrets as
 * they are, and put in place the way every snapshot is, a new folder in one
 * rename. The files that stay are carried over unchanged (text ones masked
 * again); a file no longer offered is not carried, so it goes with the old
 * folder in the same rename, and a reader holding the old page finds nothing.
 */

import fs from "node:fs/promises";
import { readonlyRefId } from "./file-id.js";
import type { ReadonlyNarrowing } from "./retake-rule.js";
import { looksLikeText } from "./snapshot-media.js";
import { narrowReadonlySnapshot } from "./snapshot-narrow.js";
import {
  carryReadonlyFile,
  commitReadonlyStage,
  discardReadonlyStage,
  openReadonlyStage,
  readReadonlyFile,
  readReadonlySnapshot,
  readonlyStageFile,
  writeReadonlyStageSnapshot,
} from "./snapshot-store.js";
import { readonlyMask } from "./take.js";
import type { ReadonlyContentSettings, ReadonlyFile } from "./types.js";

const TEXT_TYPES = new Set(["text/plain", "application/pdf"]);

/**
 * Apply the narrowing to the copy's stored snapshot. Answers what the snapshot
 * is taken with after: the narrowing's, with the picks it still offers.
 */
export async function narrowStoredReadonlySnapshot(
  localId: string,
  narrowing: ReadonlyNarrowing,
  secretValues: () => Promise<readonly string[]>,
): Promise<ReadonlyContentSettings> {
  const settled = (present: ReadonlyContentSettings["files"]): ReadonlyContentSettings =>
    narrowing.keepFiles !== null && narrowing.taken.includeFiles
      ? { ...narrowing.taken, files: present ?? [] }
      : narrowing.taken;
  const stored = await readReadonlySnapshot(localId);
  if (!stored) {
    // Nothing is served without a snapshot; what waits is counted from nothing offered.
    return settled([]);
  }
  const mask = readonlyMask(await secretValues());
  const narrowed = narrowReadonlySnapshot(stored, narrowing, (pick) => readonlyRefId(localId, pick), mask);
  const fromDir = stored.filesDir ?? "files";
  const { stage, filesDir } = await openReadonlyStage(localId);
  try {
    const files: ReadonlyFile[] = [];
    for (const [index, file] of narrowed.snapshot.files.entries()) {
      files.push(file.left ? file : await carry(localId, index, file, fromDir, stage, filesDir, mask));
    }
    await writeReadonlyStageSnapshot(stage, { ...narrowed.snapshot, files, filesDir });
    await commitReadonlyStage(localId, stage);
  } catch (error) {
    await discardReadonlyStage(stage);
    throw error;
  }
  return settled(narrowed.present);
}

/** One file into the new folder: text masked again, anything else as it is; a file gone from the disk is left out. */
async function carry(
  localId: string,
  index: number,
  file: ReadonlyFile,
  fromDir: string,
  stage: string,
  toDir: string,
  mask: (text: string) => string,
): Promise<ReadonlyFile> {
  if (TEXT_TYPES.has(file.mimeType)) {
    const bytes = await readReadonlyFile(localId, index, fromDir);
    if (!bytes) {
      return { ...file, bytes: 0, left: "missing" };
    }
    if (looksLikeText(bytes)) {
      const masked = Buffer.from(mask(bytes.toString("utf8")), "utf8");
      await fs.writeFile(readonlyStageFile(stage, toDir, index), masked, { mode: 0o600 });
      return { ...file, bytes: masked.length };
    }
  }
  return (await carryReadonlyFile(localId, index, fromDir, stage, toDir))
    ? file
    : { ...file, bytes: 0, left: "missing" };
}
