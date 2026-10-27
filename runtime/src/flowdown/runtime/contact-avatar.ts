/**
 * The operator's own picture of a contact, set and removed on the Contacts
 * page (`contacts.avatar.set` / `contacts.avatar.remove`).
 *
 * THE SAME STORE AND THE SAME RE-ENCODE AS A PEER'S PICTURE. A contact's
 * picture is served from `/__avatars__/shared/...` whoever filed it, so the
 * upload goes through what a peer's picture goes through: the agent upload's
 * data URL and size checks (`agents/avatar-upload.ts`), then the magic-byte
 * sniff and the re-encode (`a2a/profile/picture-encode.ts`), then the shared
 * store (`a2a/profile/avatar-store.ts`) under a key of this contact's own
 * (`contactAvatarKey`). Nothing the browser sent is kept as sent.
 *
 * THE OPERATOR'S CHOICE WINS. The row is marked `avatarSource = 'operator'`,
 * and the ingress never replaces that (`setContactAvatarRef`). Removing it
 * clears the row, so the next picture a peer shows may fill it again.
 *
 * NOT AN AGENT'S. Only the operator's RPCs reach this module; `contacts_manage`
 * has no picture action and ignores an `avatarRef` argument. On an agent's own
 * card the upload is that agent's picture (`agent-card-picture.ts` writes the
 * same key), the operator's choice that nothing the platform or a peer ships
 * replaces.
 */

import { a2aSharedAvatarPath, removeA2aSharedAvatar, writeA2aSharedAvatar } from "../../a2a/profile/avatar-store.js";
import { encodeA2aSharedPicture } from "../../a2a/profile/picture-encode.js";
import { decodeAvatarUploadDataUrl } from "../../agents/avatar-upload.js";
import {
  clearOperatorContactAvatarRef,
  contactAvatarKey,
  getContact,
  setOperatorContactAvatarRef,
} from "./contacts.js";
import type { Contact } from "./types.js";

export type ContactAvatarResult =
  | { ok: true; contact: Contact }
  | {
      ok: false;
      error: "not_found" | "invalid_image" | "not_an_image" | "store_failed";
      message: string;
    };

/**
 * Store `image` (a base64 `data:image/...` URL, as the crop dialog makes it)
 * as the operator's picture of the contact.
 */
export async function setContactAvatarByOperator(params: {
  contactId: string;
  image: string;
}): Promise<ContactAvatarResult> {
  // The live contact: a merged contact's id names the one it went into, and
  // the picture is kept under that contact's own key.
  const target = getContact(params.contactId);
  if (!target) {
    return { ok: false, error: "not_found", message: `Contact '${params.contactId}' not found` };
  }
  const contactId = target.id;
  const decoded = decodeAvatarUploadDataUrl(params.image);
  if (!decoded.ok) {
    return { ok: false, error: "invalid_image", message: decoded.error };
  }
  const encoded = await encodeA2aSharedPicture(decoded.bytes);
  if (!encoded.ok) {
    return {
      ok: false,
      error: "not_an_image",
      message:
        encoded.reason === "not_an_image"
          ? "The picture must be a PNG, JPEG or WebP image."
          : "The picture could not be read as an image.",
    };
  }
  const key = contactAvatarKey(contactId);
  const stored = await writeA2aSharedAvatar({ key, bytes: encoded.picture.bytes, type: encoded.picture.type });
  if (!stored) {
    return { ok: false, error: "store_failed", message: "The picture could not be stored." };
  }
  // The path carries the file's mtime (`?v=`), so a new picture is a new URL
  // and never hidden behind a cached old one.
  const contact = setOperatorContactAvatarRef(contactId, a2aSharedAvatarPath(key, stored.modifiedMs));
  if (!contact) {
    // Deleted while the picture was being stored: the file is nobody's.
    await removeA2aSharedAvatar(key);
    return { ok: false, error: "not_found", message: `Contact '${params.contactId}' not found` };
  }
  return { ok: true, contact };
}

/**
 * Remove the operator's picture of the contact: the row is cleared and the
 * stored file deleted. A picture somebody else filed is left alone, file and
 * all: a peer's, and on an agent's card the platform's or the peer's, which is
 * kept under the card's own key too.
 */
export async function removeContactAvatarByOperator(ref: string): Promise<ContactAvatarResult> {
  const current = getContact(ref);
  const contact = current ? clearOperatorContactAvatarRef(current.id) : null;
  if (!current || !contact) {
    return { ok: false, error: "not_found", message: `Contact '${ref}' not found` };
  }
  if (current.avatarSource === "operator") {
    await removeA2aSharedAvatar(contactAvatarKey(current.id));
  }
  return { ok: true, contact };
}
