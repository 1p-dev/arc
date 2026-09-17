import { extractAttachmentManifest } from "@/lib/chat-attachment-store";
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
