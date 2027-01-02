/** Changing a chat's picture (runtime `sidebar/chat-picture-rpc.ts`). */
import type { GatewayClient } from "@/gateway/client";
import { blobToBase64 } from "@/lib/chat-attachment-store";
import { PICTURE_IMAGE_MAX_BYTES, preparePictureBlob } from "@/lib/picture-upload";

/** What somebody picks. `initials` with no value takes a chosen picture off again. */
export type ChatPictureChoice =
  | { kind: "initials"; value?: string }
  | { kind: "icon"; value: string }
  /** A base64 `data:` address of a WebP, PNG or JPEG image. */
  | { kind: "image"; dataUrl: string };

/** The most the runtime takes (`AVATAR_UPLOAD_MAX_BYTES`, `runtime/src/agents/avatar-upload.ts`). */
export const CHAT_IMAGE_MAX_BYTES = PICTURE_IMAGE_MAX_BYTES;

/**
 * A cropped, square image as the runtime takes it. The crop asks for WebP, and a browser that can't write it gives a PNG
 * instead, which for a photo can be too large.
 */
export async function chatImageChoice(image: Blob): Promise<ChatPictureChoice> {
  const sent = await preparePictureBlob(image);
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
