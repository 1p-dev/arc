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

import type { MoveSetRef } from "../full-contracts.js";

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
