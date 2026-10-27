/**
 * Where a contact's own picture is kept in the shared store
 * (`a2a/profile/avatar-store.ts`). A leaf, so the light readers of an agent's
 * card (`agent-card-names.ts`, `agents/identity-avatar.ts`) can find its
 * picture without importing the contacts module and everything it pulls in.
 */

import { createHash } from "node:crypto";
import { A2A_SHARED_AVATAR_URL_PREFIX } from "../../a2a/profile/avatar-store.js";

/**
 * The shared-store key a contact's own picture is kept under: the operator's
 * upload, and every agent card's picture. Hashed, because a contact id may be
 * any text and a key is a filename held to `[a-z0-9-]`: lowering or replacing
 * characters would let two ids share one file.
 */
export function contactAvatarKey(contactId: string): string {
  return `contact-${createHash("sha256").update(contactId).digest("hex").slice(0, 40)}`;
}

/** What `a2aSharedAvatarPath` puts after the path: the file's mtime in base 36. */
const OWN_PICTURE_VERSION = /^\?v=[0-9a-z]{1,16}$/;

/**
 * True when `avatarRef` is the picture kept under this contact's own key, as
 * `a2aSharedAvatarPath` spells it, and nothing else: an agent's picture is the
 * file under its card's key, so a reference to any other file (a peer's
 * picture, another contact's) is not its picture.
 */
export function isOwnContactAvatarRef(contactId: string, avatarRef: unknown): avatarRef is string {
  if (typeof avatarRef !== "string") {
    return false;
  }
  const own = `${A2A_SHARED_AVATAR_URL_PREFIX}/${contactAvatarKey(contactId)}`;
  if (!avatarRef.startsWith(own)) {
    return false;
  }
  const rest = avatarRef.slice(own.length);
  return rest === "" || OWN_PICTURE_VERSION.test(rest);
}
