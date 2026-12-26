import { extractAttachmentManifest, type ChatAttachmentRef } from "@/lib/chat-attachment-store";
import type { ChatContentBlock } from "@/lib/message-converter";

/** Blocks the manifest replaces: the row's media arrives as signed workspace files instead. */
const MEDIA_BLOCK_TYPES: ReadonlySet<string> = new Set(["image", "image_url", "audio", "file"]);

/**
 * One row's content with its attachment manifest turned into media blocks.
 *
 * The manifest rides inside a text block. The row it rides on is not only
 * text: an assistant step that produced a picture also carries its `toolCall`
 * and often a `thinking` block. The first version rebuilt the row as
 * `[text, ...media]` and dropped everything else, so every screenshot step of a
 * browser-driving reply lost its tool call and its reasoning on the way to the
 * card and the progress log (found by the chat image remount lane, 2026-09-17).
 *
 * So: every block is kept, in place, except the two things the manifest owns.
 * A text block keeps its words without the manifest markup (and is dropped if
 * nothing else was in it), and any inline media block gives way to the manifest's
 * own, which is what stops an older row showing the same picture twice.
 */
export function rebuildManifestRowContent(
  content: string | ChatContentBlock[],
  mediaBlocks: ChatContentBlock[],
): ChatContentBlock[] {
  const next: ChatContentBlock[] = [];
  if (typeof content === "string") {
    const text = extractAttachmentManifest(content).text;
    if (text.trim().length > 0) next.push({ type: "text", text });
  } else {
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string") {
        const text = extractAttachmentManifest(block.text).text;
        if (text.trim().length > 0) next.push({ ...block, text });
      } else if (!MEDIA_BLOCK_TYPES.has(String(block.type))) {
        next.push(block);
      }
    }
  }
  next.push(...mediaBlocks);
  return next;
}

/**
 * Give the media blocks the runtime names by media-store path a URL to draw.
 *
 * An older channel message stored the runtime's note about its files at the
 * head of the sender's words. The runtime now reads that note back on the way
 * out and hands the row over as the caption plus one block per file, each
 * naming the file by `mediaPath` (`gateway/chat-sanitize.ts`). Those files never
 * reached a workspace, so they are signed through the media route instead of a
 * workspace link. Returns null when the row has no such block, so the caller
 * keeps the row it had. A file that cannot be signed keeps its block without a
 * URL, which the converter drops, exactly like an unreachable manifest entry.
 */
export async function hydrateMediaPathBlocks(
  content: string | ChatContentBlock[],
  sign: (mediaPath: string) => Promise<string>,
): Promise<ChatContentBlock[] | null> {
  if (!Array.isArray(content)) return null;
  const pending = content.some(
    (block) => typeof block.mediaPath === "string" && block.mediaPath.length > 0 && !block.url && !block.source,
  );
  if (!pending) return null;
  const next: ChatContentBlock[] = [];
  for (const block of content) {
    const mediaPath = typeof block.mediaPath === "string" ? block.mediaPath : "";
    if (!mediaPath || block.url || block.source) {
      next.push(block);
      continue;
    }
    try {
      const url = await sign(mediaPath);
      next.push({ ...block, url, source: { type: "url", url } });
    } catch {
      next.push(block);
    }
  }
  return next;
}

/** One sent file as the block the chat draws it from: a picture, a player or a file card, at its signed address. */
export function buildAttachmentContentBlock(
  ref: ChatAttachmentRef,
  url: string,
): ChatContentBlock {
  if (ref.mimeType.startsWith("image/")) {
    return {
      type: "image",
      source: { type: "url", url },
      url,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      size: ref.size,
      workspaceId: ref.workspaceId,
      path: ref.path,
    } as ChatContentBlock;
  }

  if (ref.mimeType.startsWith("audio/")) {
    return {
      type: "audio",
      source: { type: "url", url },
      url,
      fileName: ref.fileName,
      mimeType: ref.mimeType,
      size: ref.size,
      workspaceId: ref.workspaceId,
      path: ref.path,
      origin: ref.origin,
    } as ChatContentBlock;
  }

  return {
    type: "file",
    source: { type: "url", url },
    url,
    fileName: ref.fileName,
    mimeType: ref.mimeType,
    size: ref.size,
    workspaceId: ref.workspaceId,
    path: ref.path,
  } as ChatContentBlock;
}
