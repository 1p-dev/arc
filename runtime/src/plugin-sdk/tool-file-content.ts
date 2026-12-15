/**
 * One place that decides what a file's bytes look like to a model.
 *
 * Two tools mean "read a file" -- the coding `read` tool and
 * `workspace_read_file` -- and they disagreed about what a file is. `read`
 * returns an image as an image content block, corrects a mis-declared mime,
 * and downsizes an oversized image before it reaches the provider.
 * `workspace_read_file` was written in March as "decode text, otherwise hand
 * back the bytes", before this path had any notion of images, and never
 * grew one. So an image opened through it arrived as a base64 string in a
 * text block: billed as tokens, and invisible.
 *
 * The two tools stay separate because their access control genuinely differs
 * (one is sandboxed to a single root, the other addresses any workspace by id
 * and authorises the caller). They should not differ about content. This
 * module is the shared answer, so a tool that reads bytes inherits correct
 * behaviour instead of reinventing it.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageSanitizationLimits } from "../agents/image-sanitization.js";
import { sanitizeContentBlocksImages } from "../agents/tool-images.js";
import { sniffMimeFromBase64 } from "../media/sniff-mime-from-base64.js";

export type ToolContentBlock = AgentToolResult<unknown>["content"][number];

/** Mime prefixes whose bytes are UTF-8 text rather than an opaque payload. */
const TEXT_MIME_PREFIXES = [
  "text/",
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/yaml",
  "application/toml",
  "application/x-sh",
];

export function isTextMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return TEXT_MIME_PREFIXES.some((p) => lower.startsWith(p));
}

export type FileToolContentKind = "text" | "image" | "base64" | "omitted";

export interface FileToolContent {
  kind: FileToolContentKind;
  /**
   * The mime actually used. An image whose declared type disagrees with its
   * bytes is corrected here, because a provider rejects the mismatch rather
   * than guessing.
   */
  mimeType: string;
  /** `encoding` for a JSON payload, matching what `payloadText` holds. */
  encoding: "utf-8" | "base64" | "image" | "omitted";
  /**
   * What belongs in a JSON payload's content field. For an image this is a
   * short note rather than the base64, so the bytes travel exactly once --
   * as the image block, where they can actually be seen.
   */
  payloadText: string;
  /** Blocks to append after the JSON text block. Empty unless an image. */
  blocks: ToolContentBlock[];
}

/**
 * Turn file bytes into the content a tool should return.
 *
 * Text and other binaries behave exactly as before. Only images change, and
 * they change to match what `read` already does.
 */
export async function buildFileToolContent(params: {
  bytes: Buffer;
  mimeType: string;
  fileName: string;
  /** Used in sanitiser logs to say which file was downsized. */
  label?: string;
  imageSanitization?: ImageSanitizationLimits;
}): Promise<FileToolContent> {
  const declared = params.mimeType || "application/octet-stream";

  if (isTextMime(declared)) {
    return {
      kind: "text",
      mimeType: declared,
      encoding: "utf-8",
      payloadText: params.bytes.toString("utf-8"),
      blocks: [],
    };
  }

  const base64 = params.bytes.toString("base64");

  if (!declared.startsWith("image/")) {
    // Audio, video, archives and everything else keep the existing payload.
    // Audio in particular wants a transcript rather than bytes, but that is a
    // different question from this one and is tracked separately.
    return {
      kind: "base64",
      mimeType: declared,
      encoding: "base64",
      payloadText: base64,
      blocks: [],
    };
  }

  // A wrong declared mime is common when the name and the bytes disagree
  // (a .png that is really a .jpg). Providers reject the mismatch, so trust
  // the bytes over the declaration, exactly as the coding read tool does.
  const sniffed = await sniffMimeFromBase64(base64);
  const mimeType = sniffed?.startsWith("image/") ? sniffed : declared;

  const imageBlock = { type: "image", data: base64, mimeType } as unknown as ToolContentBlock;
  const blocks = await sanitizeContentBlocksImages(
    [imageBlock],
    params.label ?? params.fileName,
    params.imageSanitization ?? {},
  );

  const imageOut = blocks.find(
    (block): block is Extract<ToolContentBlock, { type: "image" }> =>
      block.type === "image" && typeof block.data === "string" && block.data.trim().length > 0,
  );
  if (!imageOut) {
    // The sanitiser drops an image it cannot bring under the provider's
    // limits (returning a text notice or nothing). Never claim the image is
    // visible when no image block survived.
    const omissionText = blocks
      .filter((block): block is Extract<ToolContentBlock, { type: "text" }> => block.type === "text")
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n");
    return {
      kind: "omitted",
      mimeType,
      encoding: "omitted",
      payloadText: omissionText || `Image (${mimeType}) could not be attached as an image block.`,
      blocks: [],
    };
  }

  const effectiveMimeType = imageOut.mimeType || mimeType;
  return {
    kind: "image",
    mimeType: effectiveMimeType,
    encoding: "image",
    payloadText: `Returned as an image block (${effectiveMimeType}); it is visible in this result.`,
    blocks,
  };
}
