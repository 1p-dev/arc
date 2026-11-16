/**
 * A read-only copy's file addresses (`/f/<id>`, `/p/<id>`): an id of where the
 * file comes from, the same at every snapshot of the copy, never its place in
 * the snapshot's list. A Live refresh that adds a file before another, or
 * drops one, so never sends a saved link to a different file (roll 61,
 * 2026-11-15: `/p/4` went from a note to a PDF after an attachment came in).
 *
 * An upload's id is its workspace and path, an inline image's its bytes, each
 * hashed with the copy's own id: a reader never learns a path from it, and the
 * same file in two copies has two ids. A file that left the copy has no
 * address any more, and the route answers its one 404.
 */

import { createHash } from "node:crypto";
import type { ReadonlyFileRequest } from "./snapshot-build.js";
import type { ReadonlyFile } from "./types.js";

/** 96 bits of the hash, as base64url: never guessed, short in a link. */
const ID_CHARS = 16;

function sha256(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function idOf(localId: string, source: string): string {
  return sha256(`readonly-file\u0000${localId}\u0000${source}`).toString("base64url").slice(0, ID_CHARS);
}

/** The id of a workspace file in a copy: an upload, or a file offered for preview. */
export function readonlyRefId(localId: string, ref: { workspaceId: string; path: string }): string {
  return idOf(localId, `ref\u0000${ref.workspaceId}\u0000${ref.path}`);
}

/** The id of a file a copy wants, from its source: the same file, the same id, at every snapshot. */
export function readonlyFileId(localId: string, request: ReadonlyFileRequest): string {
  return request.kind === "ref"
    ? readonlyRefId(localId, request.ref)
    : idOf(localId, `inline\u0000${sha256(request.data).toString("hex")}`);
}

/** The address of the file at this place; a snapshot an older build wrote has no ids, and keeps places. */
export function readonlyFileAddress(files: readonly ReadonlyFile[], index: number): string {
  return files[index]?.id ?? String(index);
}

/** The place of the file at this address that is in the copy, or -1: left out or gone is a miss. */
export function findReadonlyFile(files: readonly ReadonlyFile[], address: string): number {
  return files.findIndex((file, index) => !file.left && readonlyFileAddress(files, index) === address);
}
