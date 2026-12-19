/**
 * How pictures are drawn inside the Inbox, and only there (Frank, 18 Dec 2026: "cap inside inbox only"; ordinary chats
 * keep their pictures as they were). Each cap keeps the picture's shape, and a press opens it in the shared viewer at
 * its own size (D-d8de23b19fd6, D-15d4d470b03e), in the panel and the phone's sheet too.
 */
import type { PictureFrame } from "@/components/assistant-ui/thread/contexts";

/** A picture in an entry's own text (its description and body), the thing being decided: up to 480 tall, never
 *  wider than the card's column. */
export const ENTRY_BODY_PICTURES: PictureFrame = { capClass: "h-auto max-h-[480px] w-auto max-w-full", opensInModal: true };

/** A picture in an entry's conversation: a thumbnail of at most 320 by 240. */
export const ENTRY_REPLY_PICTURES: PictureFrame = {
  capClass: "h-auto max-h-[240px] w-auto max-w-[min(100%,320px)]",
  opensInModal: true,
};
