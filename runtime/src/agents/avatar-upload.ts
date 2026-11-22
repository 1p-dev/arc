/**
 * The checks an avatar uploaded from the UI passes before anything reads its
 * bytes: a base64 `data:image/...` URL (what `AvatarCropDialog` produces) of at
 * most 2 MB decoded.
 *
 * One owner for both uploads that take one: an agent's picture
 * (`agent.avatar.upload`, `registry/management-rpc.ts`) and a contact's
 * (`contacts.avatar.set`, `flowdown/runtime/contact-avatar.ts`). The media
 * type in the URL is only the browser's claim; each caller decides from the
 * bytes what they are.
 */

import { encodeAvatarWebp } from "../branding/transcode.js";
import { AGENT_PICTURE_MAX_EDGE } from "./avatar-sizes.js";

/** The decoded size an uploaded avatar may be. */
export const AVATAR_UPLOAD_MAX_BYTES = 2 * 1024 * 1024;

const AVATAR_DATA_URL = /^data:image\/\w+;base64,(.+)$/;

export type AvatarUploadDecodeResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; error: "invalid dataUrl format" | "avatar too large (max 2 MB)" };

export function decodeAvatarUploadDataUrl(dataUrl: string): AvatarUploadDecodeResult {
  const match = AVATAR_DATA_URL.exec(dataUrl);
  if (!match) {
    return { ok: false, error: "invalid dataUrl format" };
  }
  const bytes = Buffer.from(match[1], "base64");
  if (bytes.length > AVATAR_UPLOAD_MAX_BYTES) {
    return { ok: false, error: "avatar too large (max 2 MB)" };
  }
  return { ok: true, bytes };
}

/** The picture formats an avatar can be made from, as the refusal names them. */
export const AVATAR_ACCEPTED_FORMATS = "PNG, JPEG, WebP, GIF, AVIF, TIFF or SVG";

export type AvatarImageResult =
  | { ok: true; webp: Buffer }
  | { ok: false; error: "unsupported_avatar_format"; message: string };

/**
 * An agent avatar as every writer saves it (`avatar_set`, `agent.avatar.upload`,
 * a Forge pack): decoded and re-encoded as WebP at most `AGENT_PICTURE_MAX_EDGE`
 * on its longer side (`avatar-sizes.ts`), so what is on disk is always a clean
 * image the avatar route can serve. A picture the decoder cannot read
 * (BMP, ICO, HEIC, JPEG XL, JPEG 2000, a broken file, anything not a picture)
 * is refused with the formats that work, so the caller can pick another.
 */
export async function normaliseAvatarImage(bytes: Buffer): Promise<AvatarImageResult> {
  try {
    return { ok: true, webp: await encodeAvatarWebp(bytes, AGENT_PICTURE_MAX_EDGE) };
  } catch {
    return {
      ok: false,
      error: "unsupported_avatar_format",
      message: `That picture cannot be used as an avatar. Use a ${AVATAR_ACCEPTED_FORMATS} image.`,
    };
  }
}
