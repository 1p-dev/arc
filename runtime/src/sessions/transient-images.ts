import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Images that go to the model with their own turn and are never written to the chat: the caller's live camera on a
 * call (`VOICE_CAMERA_HEADER`, `gateway/openai-http.ts`). A still taken while the caller talks is part of what they
 * are looking at now, not something they sent, so it must not be archived in the transcript, and a long call must
 * not send every earlier still again with each later turn.
 *
 * The mark rides on the image block itself: pi puts the prompt's image objects in the user message as they are, so
 * the live message keeps them for every call of this turn (the tool loop sees the same prefix), while the copy the
 * session writes leaves them out (`withoutTransientImages`, applied in `session-tool-result-guard-wrapper.ts`). The
 * next turn's history is built from that copy. Provider adapters build each image part from `data` and `mimeType`
 * alone, so the mark never reaches a provider.
 */
export const TRANSIENT_IMAGE_MARK = "transient";

type ImageBlock = { type: "image"; data: string; mimeType: string };

/** The same images, each marked to go with this turn only. */
export function markImagesTransient<T extends ImageBlock>(images: T[]): T[] {
  return images.map((image) => ({ ...image, [TRANSIENT_IMAGE_MARK]: true }));
}

function isTransientImageBlock(block: unknown): boolean {
  return (
    !!block &&
    typeof block === "object" &&
    (block as { type?: unknown }).type === "image" &&
    (block as Record<string, unknown>)[TRANSIENT_IMAGE_MARK] === true
  );
}

/** The persisted copy of a user message: its transient images left out. Anything else is returned as it is. */
export function withoutTransientImages<T extends AgentMessage>(message: T): T {
  const content = (message as { role?: unknown; content?: unknown }).content;
  if ((message as { role?: unknown }).role !== "user" || !Array.isArray(content)) {
    return message;
  }
  if (!content.some(isTransientImageBlock)) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    content: content.filter((block) => !isTransientImageBlock(block)),
  } as unknown as T;
}
