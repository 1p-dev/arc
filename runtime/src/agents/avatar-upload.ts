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
