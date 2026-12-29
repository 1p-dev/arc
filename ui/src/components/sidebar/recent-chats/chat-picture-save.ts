/** Changing a chat's picture (runtime `sidebar/chat-picture-rpc.ts`). */
import type { GatewayClient } from "@/gateway/client";
import { blobToBase64 } from "@/lib/chat-attachment-store";

/** What somebody picks. `initials` takes a chosen picture off again. */
export type ChatPictureChoice =
  | { kind: "initials" }
  | { kind: "icon"; value: string }
  /** A base64 `data:` address of a WebP, PNG or JPEG image. */
  | { kind: "image"; dataUrl: string };

const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/webp", "image/png", "image/jpeg"]);
/** The most the runtime takes (`AVATAR_UPLOAD_MAX_BYTES`, `runtime/src/agents/avatar-upload.ts`). */
export const CHAT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** A PNG this many pixels square holds 1 MB before it is packed, so it always fits. */
const SMALLER_EDGE = 512;

async function redrawnSmaller(image: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = new OffscreenCanvas(SMALLER_EDGE, SMALLER_EDGE);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, SMALLER_EDGE, SMALLER_EDGE);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

/**
 * A cropped, square image as the runtime takes it. The crop asks for WebP, and a browser that can't write it gives a PNG
 * instead, which for a photo can be too large.
 */
export async function chatImageChoice(image: Blob): Promise<ChatPictureChoice> {
  if (!IMAGE_TYPES.has(image.type)) {
    throw new Error("This browser can't save an image as a picture. Pick an icon, or add the image in another browser.");
  }
  const sent = image.size > CHAT_IMAGE_MAX_BYTES ? await redrawnSmaller(image) : image;
  return { kind: "image", dataUrl: `data:${sent.type};base64,${await blobToBase64(sent)}` };
}

/** Throws in words for the person when it was refused. */
export async function setChatPicture(
  gateway: Pick<GatewayClient, "request">,
  sessionKey: string,
  picture: ChatPictureChoice,
): Promise<void> {
  const response = await gateway.request("sidebar.chats.set_picture", { sessionKey, picture });
  if (!response.ok) throw new Error(response.error?.message ?? "");
}
