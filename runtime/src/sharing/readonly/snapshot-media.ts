/**
 * A read-only copy's files: the images and attachments its items name, copied
 * into the snapshot's own folder so the public page never reads a workspace.
 *
 * An upload is read only from inside its workspace: the path must resolve
 * there, through no symbolic link, to a regular file with one link, and no
 * segment may be hidden (`.env`, `.ssh`). Anything else is named in the copy
 * and left out. Text files are masked like every other text in the copy;
 * images and other binaries cannot be, which the dialog's words say.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { containedPath } from "../../sessions/chat-attachment-files.js";
import { workspaceGet } from "../../workspaces/manager.js";
import type { ReadonlyFileRequest } from "./snapshot-build.js";
import { readonlyStageFile } from "./snapshot-store.js";
import {
  READONLY_FILE_MAX_BYTES,
  READONLY_FILES_MAX_BYTES,
  READONLY_FILES_MAX_COUNT,
  type ReadonlyFile,
} from "./types.js";

const TEXT_MASK_MAX_BYTES = 2 * 1024 * 1024;
const MIME_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;

type Bytes = { ok: true; bytes: Buffer } | { ok: false; left: NonNullable<ReadonlyFile["left"]> };

function isMaskableText(mimeType: string): boolean {
  return mimeType.startsWith("text/") || mimeType === "application/json" || mimeType === "application/xml";
}

function cleanMime(value: string): string {
  const lower = value.trim().toLowerCase();
  return MIME_SHAPE.test(lower) ? lower : "application/octet-stream";
}

/** An upload's bytes from inside its workspace, or why it is left out. */
export async function readUploadBytes(
  ref: { workspaceId: string; path: string },
  deps: { workspaceRoot?: (workspaceId: string) => Promise<string | null> } = {},
): Promise<Bytes> {
  const missing: Bytes = { ok: false, left: "missing" };
  const rootOf = deps.workspaceRoot ?? (async (id: string) => (await workspaceGet(id).catch(() => null))?.localPath ?? null);
  const root = await rootOf(ref.workspaceId);
  if (!root || typeof ref.path !== "string" || ref.path.split(/[\\/]/).some((segment) => segment.startsWith("."))) {
    return missing;
  }
  const absolute = containedPath(root, ref.path);
  if (!absolute) {
    return missing;
  }
  try {
    const [realRoot, real, stat] = await Promise.all([fs.realpath(root), fs.realpath(absolute), fs.lstat(absolute)]);
    if (!stat.isFile() || stat.nlink > 1 || !real.startsWith(`${realRoot}${path.sep}`)) {
      return missing;
    }
    if (stat.size > READONLY_FILE_MAX_BYTES) {
      return { ok: false, left: "too_large" };
    }
    return { ok: true, bytes: await fs.readFile(real) };
  } catch {
    return missing;
  }
}

function inlineBytes(data: string): Bytes {
  // Base64 is four characters for three bytes: refuse before decoding a very large one.
  if ((data.length / 4) * 3 > READONLY_FILE_MAX_BYTES) {
    return { ok: false, left: "too_large" };
  }
  const bytes = Buffer.from(data, "base64");
  return bytes.length > 0 ? { ok: true, bytes } : { ok: false, left: "missing" };
}

/**
 * Write each requested file into the stage under its index, and answer what
 * the snapshot says about each. A file past one of the caps is left out and
 * named, never a reason to refuse the copy.
 */
export async function stageReadonlyFiles(
  stage: string,
  requests: readonly ReadonlyFileRequest[],
  mask: (text: string) => string,
  deps: Parameters<typeof readUploadBytes>[1] = {},
): Promise<ReadonlyFile[]> {
  const files: ReadonlyFile[] = [];
  let total = 0;
  for (const [index, request] of requests.entries()) {
    const mimeType = cleanMime(request.kind === "inline" ? request.mimeType : request.ref.mimeType);
    const entry: ReadonlyFile = { name: request.name, mimeType, bytes: 0 };
    if (index >= READONLY_FILES_MAX_COUNT) {
      files.push({ ...entry, left: "too_large" });
      continue;
    }
    const read = request.kind === "inline" ? inlineBytes(request.data) : await readUploadBytes(request.ref, deps);
    if (!read.ok) {
      files.push({ ...entry, left: read.left });
      continue;
    }
    let bytes = read.bytes;
    if (isMaskableText(mimeType) && bytes.length <= TEXT_MASK_MAX_BYTES) {
      bytes = Buffer.from(mask(bytes.toString("utf8")), "utf8");
    }
    if (total + bytes.length > READONLY_FILES_MAX_BYTES) {
      files.push({ ...entry, left: "too_large" });
      continue;
    }
    total += bytes.length;
    await fs.writeFile(readonlyStageFile(stage, index), bytes, { mode: 0o600 });
    files.push({ ...entry, bytes: bytes.length });
  }
  return files;
}
