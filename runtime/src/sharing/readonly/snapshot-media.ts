/**
 * A read-only copy's files: the images and attachments its items name, copied
 * into the snapshot's own folder so the public page never reads a workspace.
 *
 * An upload is read only when the copied chat's own agent may use it (the
 * check `chat.send` makes on an attachment, `requireChatAttachmentRefsAccess`,
 * which is `requireWorkspaceFileAccess` for each file),
 * and only from inside its workspace: the path and its real path must stay
 * there, no segment of either may be hidden (`.env`, `.ssh`), and the file is
 * opened without following a link and must be a regular file with one link.
 * Anything else is named in the copy and left out.
 *
 * What a file IS is decided from its bytes, never from the type a message
 * declared: a file is an image the page shows only when its bytes start like
 * that image, a PDF when its bytes start `%PDF-` and its name ends `.pdf`
 * (shown in the reader's browser viewer, `pdf.ts`, never as its source, even
 * when every byte is ASCII), and text when they read as
 * text. Text is masked like every other text in the copy, and text too large
 * to mask is left out. A PDF is masked by its bytes, keeping its length
 * (`maskPdfBytes`). Images and other binaries cannot be masked, which the
 * dialog's words say.
 */

import { constants as fsConstants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { isAgentWriteOnlyWorkspaceFile } from "../../canon/agent-write-only-workspace-files.js";
import { relativeWithin } from "../../canon/paths.js";
import { containedPath } from "../../sessions/chat-attachment-files.js";
import { requireWorkspaceFileAccess } from "../../workspaces/access.js";
import { workspaceGet } from "../../workspaces/manager.js";
import { namesSecretBearingFile } from "../../workspaces/protected-names.js";
import { READONLY_PDF_TYPE, startsLikePdf } from "./pdf.js";
import type { ReadonlyFileRequest } from "./snapshot-build.js";
import { readonlyStageFile } from "./snapshot-store.js";
import {
  READONLY_FILE_MAX_BYTES,
  READONLY_FILES_MAX_BYTES,
  READONLY_FILES_MAX_COUNT,
  type ReadonlyFile,
} from "./types.js";

const TEXT_MASK_MAX_BYTES = 2 * 1024 * 1024;
const SNIFF_BYTES = 8192;

type Bytes = { ok: true; bytes: Buffer } | { ok: false; left: NonNullable<ReadonlyFile["left"]> };

/** How a copy's files are masked: text as all the copy's text is, a PDF by its bytes (`pdf.ts`). */
export type ReadonlyFileMask = { text: (text: string) => string; pdf: (bytes: Buffer) => Buffer };

export type ReadonlyMediaDeps = {
  /** The workspace's root on this machine, or null. */
  workspaceRoot?: (workspaceId: string) => Promise<string | null>;
  /** Throws when the copied chat's agent may not use the upload. */
  access?: (ref: { workspaceId: string; path: string }) => Promise<void>;
};

/** The image type the bytes are, by their first bytes, or null. */
export function sniffImageType(bytes: Buffer): string | null {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (starts(0xff, 0xd8, 0xff)) {
    return "image/jpeg";
  }
  if (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a") {
    return "image/gif";
  }
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  if (bytes.subarray(4, 12).toString("latin1") === "ftypavif") {
    return "image/avif";
  }
  return null;
}

const PDF_NAME = /\.pdf$/i;

/**
 * A PDF by its first bytes and its name together: an all-ASCII PDF reads as
 * text by its bytes alone, and was previewed as its source (roll 61). Asked
 * before the text check, so it is a PDF like every other. A text file that
 * happens to start `%PDF-` under another name is still text.
 */
function isPdf(bytes: Buffer, names: readonly string[]): boolean {
  return startsLikePdf(bytes) && names.some((name) => PDF_NAME.test(name));
}

/** The names a file goes by: the one the copy shows, and an upload's own path. */
function namesOf(request: ReadonlyFileRequest): string[] {
  return request.kind === "ref" ? [request.name, request.ref.path] : [request.name];
}

/** Whether the bytes read as text: no NUL, and valid UTF-8, in the first few KB. */
export function looksLikeText(bytes: Buffer): boolean {
  const head = bytes.subarray(0, SNIFF_BYTES);
  if (head.includes(0)) {
    return false;
  }
  try {
    // `stream`: a character the first few KB cut in two is not an error.
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: head.length < bytes.length });
    return true;
  } catch {
    return false;
  }
}

function hasHiddenSegment(relative: string): boolean {
  return relative.split(/[\\/]/).some((segment) => segment.startsWith("."));
}

async function defaultRoot(workspaceId: string): Promise<string | null> {
  return (await workspaceGet(workspaceId).catch(() => null))?.localPath ?? null;
}

/** An upload's bytes from inside its workspace, or why it is left out. */
export async function readUploadBytes(
  ref: { workspaceId: string; path: string },
  deps: ReadonlyMediaDeps = {},
): Promise<Bytes> {
  const missing: Bytes = { ok: false, left: "missing" };
  if (typeof ref.path !== "string" || hasHiddenSegment(ref.path)) {
    return missing;
  }
  try {
    await deps.access?.(ref);
  } catch {
    return missing;
  }
  const root = await (deps.workspaceRoot ?? defaultRoot)(ref.workspaceId);
  const absolute = root ? containedPath(root, ref.path) : null;
  if (!root || !absolute) {
    return missing;
  }
  let handle: FileHandle | null = null;
  try {
    const [realRoot, real] = await Promise.all([fs.realpath(root), fs.realpath(absolute)]);
    // Both real paths: the file itself, inside the workspace, and no hidden folder on the way.
    const relative = relativeWithin(realRoot, real, { realpath: false });
    // The files share's own name rules, asked again of the file actually read
    // (a pick passed them at admission; a link moved since must not).
    if (
      !relative ||
      hasHiddenSegment(relative) ||
      namesSecretBearingFile(relative) ||
      isAgentWriteOnlyWorkspaceFile(relative)
    ) {
      return missing;
    }
    // No link followed at the last step, and the checks made on what was opened.
    handle = await fs.open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) {
      return missing;
    }
    if (stat.size > READONLY_FILE_MAX_BYTES) {
      return { ok: false, left: "too_large" };
    }
    return { ok: true, bytes: await handle.readFile() };
  } catch {
    return missing;
  } finally {
    await handle?.close().catch(() => undefined);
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

type Settled = { bytes: Buffer; mimeType: string };

/** Text is masked whole or not copied: a mask cut short would publish the rest. */
function maskedText(bytes: Buffer, mask: (text: string) => string, mimeType: string): Settled | null {
  return bytes.length > TEXT_MASK_MAX_BYTES
    ? null
    : { bytes: Buffer.from(mask(bytes.toString("utf8")), "utf8"), mimeType };
}

/** What a file is to the page, from its bytes: an image to show, a PDF, text (masked), or another download. */
function settle(bytes: Buffer, names: readonly string[], mask: ReadonlyFileMask): Settled | null {
  const image = sniffImageType(bytes);
  if (image) {
    return { bytes, mimeType: image };
  }
  if (isPdf(bytes, names)) {
    // Never shown as its source, and masked by its bytes, text-like or not: a stored secret written
    // plainly in it is hidden from its viewer and its download alike (one stored file), and its binary
    // streams and offsets are kept, so it still opens.
    return { bytes: mask.pdf(bytes), mimeType: READONLY_PDF_TYPE };
  }
  if (looksLikeText(bytes)) {
    return maskedText(bytes, mask.text, "text/plain");
  }
  return { bytes, mimeType: "application/octet-stream" };
}

/**
 * Write each requested file into the stage under its index, and answer what
 * the snapshot says about each, with the id its address is (`idOf`). A file
 * past one of the caps is left out and named, never a reason to refuse the
 * copy.
 */
export async function stageReadonlyFiles(
  stage: string,
  filesDir: string,
  requests: readonly ReadonlyFileRequest[],
  mask: ReadonlyFileMask,
  idOf: (request: ReadonlyFileRequest) => string,
  deps: ReadonlyMediaDeps = {},
): Promise<ReadonlyFile[]> {
  const files: ReadonlyFile[] = [];
  let total = 0;
  for (const [index, request] of requests.entries()) {
    const entry: ReadonlyFile = {
      id: idOf(request),
      name: request.name,
      mimeType: "application/octet-stream",
      bytes: 0,
    };
    if (index >= READONLY_FILES_MAX_COUNT) {
      files.push({ ...entry, left: "too_large" });
      continue;
    }
    const read = request.kind === "inline" ? inlineBytes(request.data) : await readUploadBytes(request.ref, deps);
    if (!read.ok) {
      files.push({ ...entry, left: read.left });
      continue;
    }
    const settled = settle(read.bytes, namesOf(request), mask);
    if (!settled || total + settled.bytes.length > READONLY_FILES_MAX_BYTES) {
      files.push({ ...entry, left: "too_large" });
      continue;
    }
    total += settled.bytes.length;
    await fs.writeFile(readonlyStageFile(stage, filesDir, index), settled.bytes, { mode: 0o600 });
    files.push({ ...entry, mimeType: settled.mimeType, bytes: settled.bytes.length });
  }
  return files;
}

/** The access check `chat.send` makes on an attachment, for the copied chat's own agent. */
export function chatAgentAccess(agentId: string, sessionKey: string): ReadonlyMediaDeps["access"] {
  return async (ref) => {
    await requireWorkspaceFileAccess(ref.workspaceId, undefined, ref.path, { agentId, sessionKey }, "use");
  };
}
