/**
 * Where a contact's own picture is kept in the shared store
 * (`a2a/profile/avatar-store.ts`). A leaf, so the light readers of an agent's
 * card (`agent-card-names.ts`, `agents/identity-avatar.ts`) can find its
 * picture without importing the contacts module and everything it pulls in.
 */

import { createHash } from "node:crypto";
import { a2aSharedAvatarKeyOfPath } from "../../a2a/profile/avatar-store.js";

/**
 * What every contact's own picture key starts with, and no other key in the
 * store does: a peer's picture is `peer-`, a share link's preview `pending-`,
 * and an imported agent's copy from before cards its local agent id.
 */
export const CONTACT_AVATAR_KEY_PREFIX = "contact-";

/**
 * The shared-store key a contact's own picture is kept under: the operator's
 * upload, and every agent card's picture. Hashed, because a contact id may be
 * any text and a key is a filename held to `[a-z0-9-]`: lowering or replacing
 * characters would let two ids share one file.
 */
export function contactAvatarKey(contactId: string): string {
  return `${CONTACT_AVATAR_KEY_PREFIX}${createHash("sha256").update(contactId).digest("hex").slice(0, 40)}`;
}

/**
 * True when a key in the shared store is a contact's own picture, false when
 * it is a cache this instance fills again by itself (a peer's picture, a share
 * link's preview). THE ONE RULE for which pictures in the store travel in a
 * backup: a contact's own picture goes with its contact (the contact list's
 * bundle, `backup/contact-list-pictures.ts`; an agent's pack,
 * `backup/agent-card-pack.ts`), and the census leaves every cache on the target
 * (`backup/census.ts`, which names the prefix).
 */
export function isContactAvatarKey(key: string): boolean {
  return key.startsWith(CONTACT_AVATAR_KEY_PREFIX);
}

/**
 * True when `avatarRef` is the picture kept under this contact's own key, as
 * `a2aSharedAvatarPath` spells it, and nothing else: an agent's picture is the
 * file under its card's key, so a reference to any other file (a peer's
 * picture, another contact's) is not its picture.
 */
export function isOwnContactAvatarRef(contactId: string, avatarRef: unknown): avatarRef is string {
  return a2aSharedAvatarKeyOfPath(avatarRef) === contactAvatarKey(contactId);
}
