/**
 * Extracts and saves images from assistant message content blocks.
 *
 * When a multimodal model (GPT-4o, Gemini) generates images natively
 * in a chat completion response, the image arrives as a content block
 * with a data URL or a temporary hosted URL. This module:
 *
 * 1. Detects image content blocks in assistant messages
 * 2. Downloads hosted URLs / decodes data URLs to buffers
 * 3. Saves the buffers to the workspace media directory
 * 4. Returns local paths so the message can be rewritten for persistence
 *
 * Moved out of `plugin/src/assistant-images.ts` by plugin-migration chunk 22, body verbatim.
 */

import * as crypto from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { textFromUnknown } from "../shared/unknown-text.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type SavedAssistantImage = {
  /** Index into the content array where this image block lives. */
  blockIndex: number;
  /** Local filesystem path where the image was saved. */
  localPath: string;
  /** MIME type of the saved image. */
  mimeType: string;
  /** Original URL (data: or https:) from the content block. */
  originalUrl: string;
};

type ContentBlock = {
  type: string;
  [key: string]: unknown;
};

// ─────────────────────────────────────────────────────────────────────────────
// URL extraction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract the image URL from a content block, handling multiple formats:
 * - OpenAI chat completions: { type: "image", image_url: { url: "data:..." } }
 * - Anthropic base64:         { type: "image", source: { type: "base64", data, media_type } }
 * - Flat data:                { type: "image", data: "base64...", mimeType: "image/png" }
 * - Google inline:            { type: "image", inlineData: { data, mimeType } }
 */
function extractImageUrl(block: ContentBlock): { url: string; mimeType: string } | null {
  // OpenAI chat completions format
  const imageUrl = block.image_url as { url?: string } | undefined;
  if (typeof imageUrl?.url === "string" && imageUrl.url.length > 0) {
    const mime = guessMimeFromDataUrl(imageUrl.url) ?? "image/png";
    return { url: imageUrl.url, mimeType: mime };
  }

  // Anthropic nested base64
  const source = block.source as { type?: string; data?: string; media_type?: string } | undefined;
  if (source?.type === "base64" && typeof source.data === "string" && source.data.length > 0) {
    const mime = source.media_type ?? "image/png";
    return { url: `data:${mime};base64,${source.data}`, mimeType: mime };
  }

  // Flat data + mimeType
  if (typeof block.data === "string" && block.data.length > 0) {
    const mime = typeof block.mimeType === "string" ? block.mimeType : "image/png";
    return { url: `data:${mime};base64,${block.data}`, mimeType: mime };
  }

  // Google inlineData
  const inline = block.inlineData as { data?: string; mimeType?: string } | undefined;
  if (typeof inline?.data === "string" && inline.data.length > 0) {
    const mime = inline.mimeType ?? "image/png";
    return { url: `data:${mime};base64,${inline.data}`, mimeType: mime };
  }

  return null;
}

function guessMimeFromDataUrl(url: string): string | null {
  const match = url.match(/^data:(image\/[^;]+);/);
  return match?.[1] ?? null;
}

function extensionForMime(mime: string): string {
  if (mime.includes("jpeg") || mime.includes("jpg")) {
    return "jpg";
  }
  if (mime.includes("webp")) {
    return "webp";
  }
  if (mime.includes("gif")) {
    return "gif";
  }
  return "png";
}

// ─────────────────────────────────────────────────────────────────────────────
// Buffer resolution (decode data URL or fetch hosted URL)
// ─────────────────────────────────────────────────────────────────────────────

async function resolveImageBuffer(url: string): Promise<Buffer> {
  if (url.startsWith("data:")) {
    const commaIndex = url.indexOf(",");
    if (commaIndex < 0) {
      throw new Error("Invalid data URL: no comma separator");
    }
    const base64 = url.slice(commaIndex + 1);
    return Buffer.from(base64, "base64");
  }

  // Hosted URL -- fetch immediately before it expires
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`Failed to fetch image (${response.status}): ${response.statusText}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Scan assistant message content for image blocks and return their indices
 * and extracted URLs. Does not download or save anything.
 */
export function detectAssistantImages(content: unknown): Array<{ blockIndex: number; url: string; mimeType: string }> {
  if (!Array.isArray(content)) {
    return [];
  }
  const results: Array<{ blockIndex: number; url: string; mimeType: string }> = [];

  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block !== "object") {
      continue;
    }
    if ((block as ContentBlock).type !== "image") {
      continue;
    }
    const extracted = extractImageUrl(block as ContentBlock);
    if (extracted) {
      results.push({ blockIndex: i, ...extracted });
    }
  }

  return results;
}

/**
 * Extract, download, and save all image blocks from an assistant message.
 * Returns the saved image metadata so the caller can rewrite content blocks.
 */
export async function saveAssistantImages(params: {
  content: unknown;
  mediaDir: string;
  logger?: { warn: (msg: string) => void };
}): Promise<SavedAssistantImage[]> {
  const detected = detectAssistantImages(params.content);
  if (detected.length === 0) {
    return [];
  }

  await fs.mkdir(params.mediaDir, { recursive: true });
  const saved: SavedAssistantImage[] = [];

  for (const img of detected) {
    try {
      const buffer = await resolveImageBuffer(img.url);
      const ext = extensionForMime(img.mimeType);
      const filename = `gen-${crypto.randomUUID()}.${ext}`;
      const localPath = path.join(params.mediaDir, filename);
      await fs.writeFile(localPath, buffer);
      saved.push({
        blockIndex: img.blockIndex,
        localPath,
        mimeType: img.mimeType,
        originalUrl: img.url,
      });
    } catch (err) {
      params.logger?.warn(`assistant-images: failed to save image block ${img.blockIndex}: ${textFromUnknown(err)}`);
    }
  }

  return saved;
}

/**
 * Rewrite image content blocks in a message to use local file paths
 * instead of data URLs or hosted URLs. Returns a new content array
 * (does not mutate the original).
 */
export function rewriteImageBlocks(content: unknown[], savedImages: SavedAssistantImage[]): unknown[] {
  if (savedImages.length === 0) {
    return content;
  }

  const indexMap = new Map(savedImages.map((img) => [img.blockIndex, img]));
  return content.map((block, i) => {
    const saved = indexMap.get(i);
    if (!saved) {
      return block;
    }
    // Replace with a source.url reference to the local file
    return {
      ...(block as Record<string, unknown>),
      source: { type: "url", url: `file://${saved.localPath}` },
      mimeType: saved.mimeType,
      _originalUrl: saved.originalUrl,
      _localPath: saved.localPath,
    };
  });
}
