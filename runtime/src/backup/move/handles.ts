/**
 * The strings the move hands the transfer component, and reads back.
 *
 * The component stores a source reference and a destination handle verbatim
 * and gives them back after a restart; the shared installer routes a port call
 * to the move by their prefix (`instance-transfer-host/dispatch.ts`). So every
 * one starts with `MOVE_HANDLE_PREFIX`, names an export or an import and
 * nothing else, and is parsed strictly: a string this module did not write
 * opens nothing.
 */

import type { FileHandle } from "node:fs/promises";
import { AGE_FILE_MAGIC, type MoveSetRef } from "../full-contracts.js";

export const MOVE_HANDLE_PREFIX = "backup-move:";

const ID = "([0-9a-z]{1,64})";
const PART_REF = new RegExp(`^${MOVE_HANDLE_PREFIX}part:${ID}:([1-9][0-9]{0,5})$`, "i");
const MANIFEST_REF = new RegExp(`^${MOVE_HANDLE_PREFIX}manifest:${ID}$`, "i");
const IMPORT_DESTINATION = new RegExp(`^${MOVE_HANDLE_PREFIX}import:${ID}$`, "i");

/** The source reference of one part, or of the prepared-set manifest. */
export function moveSourceRef(ref: MoveSetRef): string {
  return ref.part === "manifest"
    ? `${MOVE_HANDLE_PREFIX}manifest:${ref.exportId}`
    : `${MOVE_HANDLE_PREFIX}part:${ref.exportId}:${ref.part}`;
}

export function parseMoveSourceRef(sourceRef: string): MoveSetRef | null {
  const part = PART_REF.exec(sourceRef);
  if (part) {
    return { exportId: part[1], part: Number(part[2]) };
  }
  const manifest = MANIFEST_REF.exec(sourceRef);
  return manifest ? { exportId: manifest[1], part: "manifest" } : null;
}

/** Where a pulled set lands: the import's staging, named by the import id alone. */
export function pullDestination(importId: string): string {
  return `${MOVE_HANDLE_PREFIX}import:${importId}`;
}

export function parsePullDestination(destination: string): string | null {
  return IMPORT_DESTINATION.exec(destination)?.[1] ?? null;
}

/** An `age` header is a few hundred bytes; anything past this is not one. */
const AGE_HEADER_MAX_BYTES = 64 * 1024;

/**
 * The `age` header at the start of an encrypted part, as base64: every line
 * from the version line through the `---` MAC line. What the new instance's
 * unlock checks a passphrase against before a byte of data moves. Null when
 * the file does not start with one.
 */
export async function readAgeHeaderBase64(handle: FileHandle): Promise<string | null> {
  const buffer = Buffer.alloc(AGE_HEADER_MAX_BYTES);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  const head = buffer.subarray(0, bytesRead);
  if (!head.subarray(0, AGE_FILE_MAGIC.length + 1).equals(Buffer.from(`${AGE_FILE_MAGIC}\n`))) {
    return null;
  }
  const mac = head.indexOf("\n---");
  const end = mac < 0 ? -1 : head.indexOf("\n", mac + 1);
  return end < 0 ? null : head.subarray(0, end + 1).toString("base64");
}
