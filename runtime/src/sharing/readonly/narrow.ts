/**
 * Showing a Copy's readers less, now (`retake-rule.ts`, `snapshot-narrow.ts`):
 * the stored snapshot is changed and masked again with the stored secrets as
 * they are, and put in place the way every snapshot is, a new folder in one
 * rename. Its files are carried over (text ones masked again).
 */

import fs from "node:fs/promises";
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

/** Apply the narrowing to the copy's stored snapshot. Answers what the snapshot is taken with after. */
export async function narrowStoredReadonlySnapshot(
  localId: string,
  narrowing: ReadonlyNarrowing,
  secretValues: () => Promise<readonly string[]>,
): Promise<ReadonlyContentSettings> {
  const stored = await readReadonlySnapshot(localId);
  if (!stored) {
    return narrowing.taken;
  }
  const mask = readonlyMask(await secretValues());
  const narrowed = narrowReadonlySnapshot(stored, narrowing, mask);
  const fromDir = stored.filesDir ?? "files";
  const { stage, filesDir } = await openReadonlyStage(localId);
  try {
    const files: ReadonlyFile[] = [];
    for (const [index, file] of narrowed.files.entries()) {
      files.push(file.left ? file : await carry(localId, index, file, fromDir, stage, filesDir, mask));
    }
    await writeReadonlyStageSnapshot(stage, { ...narrowed, files, filesDir });
    await commitReadonlyStage(localId, stage);
  } catch (error) {
    await discardReadonlyStage(stage);
    throw error;
  }
  return narrowing.taken;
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
