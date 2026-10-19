/**
 * The workspace files a PDF conversion reads: the file being converted, and
 * the assets its print document names (a Markdown file's pictures, an HTML
 * file's stylesheets and images), which reach the gateway as the signed
 * workspace-file links the UI drew them with.
 *
 * A workspace is agent-writable, so every read goes through the safe reader
 * (`knowledge/memory-space-safe-read.ts`: opened through a descriptor walk, no
 * link anywhere on the way, a byte cap), and an asset is answered only when
 * its link is validly signed and names the converted file's own workspace.
 * Anything else the document asks for is refused.
 */
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isWithin } from "../../canon/paths.js";
import { readSafeExistingFileBytesAsync } from "../../knowledge/memory-space-safe-read.js";
import { resolveWorkspaceFileForTransfer } from "../../workspaces/files.js";
import type { PdfAsset } from "../../workspaces/pdf-export/html-pdf-types.js";

/** What a signed workspace-file link was signed for, with the type the file route serves it under; null when it is not one. */
export type SignedAssetReader = (url: URL) => { workspaceId: string; path: string; contentType: string } | null;

export type LocatedFile =
  | { ok: true; realRoot: string; absolutePath: string; fileName: string; size: number }
  | { ok: false; status: 400 | 403 | 404 };

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The file a request names, inside its workspace, no link at its end and its real path inside the real root. */
export async function locateWorkspaceFile(root: string, relativePath: string): Promise<LocatedFile> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, status: 404 };
  }
  try {
    const file = await resolveWorkspaceFileForTransfer({ provider: "local", uri: realRoot }, relativePath);
    return { ok: true, realRoot, absolutePath: file.absolutePath, fileName: file.fileName, size: file.size };
  } catch (error) {
    if (isMissing(error)) {
      return { ok: false, status: 404 };
    }
    return { ok: false, status: (error as Error).message === "workspace_path_not_file" ? 400 : 403 };
  }
}

/** The bytes of a file inside `realRoot`, or null when it is missing, a link, too large or unreadable. */
export async function readWorkspaceBytes(
  realRoot: string,
  absolutePath: string,
  maxBytes: number,
): Promise<Buffer | null> {
  return readSafeExistingFileBytesAsync(
    realRoot,
    absolutePath,
    "workspace_pdf_unsafe",
    "workspace_pdf_unreadable",
    maxBytes,
  ).catch(() => null);
}

/** Answers the document's own signed assets from disk, and nothing else. */
export function workspaceAssetResolver(options: {
  workspaceId: string;
  realRoot: string;
  signedAsset: SignedAssetReader;
  maxAssetBytes: number;
}): (url: URL) => Promise<PdfAsset | null> {
  return async (url) => {
    const signed = options.signedAsset(url);
    if (!signed || signed.workspaceId !== options.workspaceId) {
      return null;
    }
    const candidate = resolve(options.realRoot, signed.path.replace(/\\/g, "/").replace(/^\/+/, ""));
    if (candidate === options.realRoot || !isWithin(options.realRoot, candidate)) {
      return null;
    }
    const body = await readWorkspaceBytes(options.realRoot, candidate, options.maxAssetBytes);
    return body ? { body, contentType: signed.contentType } : null;
  };
}
