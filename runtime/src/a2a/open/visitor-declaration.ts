/**
 * Who a caller on a public link says it is across conversations: a contact key, never authority.
 *
 * A website visitor who comes back opens a new conversation, and the contact
 * directory filed each conversation as a new visitor, because the only thing
 * this instance knew about them was the conversation id it issued. So a caller
 * (the web SDK, or any A2A client) may send an id of its own, generated once in
 * the browser and kept there:
 *
 *   message.metadata["player-one.visitor"] = { id: "<base64url, 16 to 64 characters>" }
 *
 * WHAT IT DECIDES, AND ALL IT DECIDES. Which contact the conversation's
 * speaker is filed under (`conversation/speaker-contact.ts`): one returning
 * visitor with the same id is one contact across conversations of one
 * publication. It is a bearer value the caller chose, so it is never verified
 * (`contacts-for-remote-parties.md` item 2), and it is NEVER AUTHORITY. The
 * server-issued conversation id stays the only capability (`visitor-ids.ts`):
 * this id cannot join, read or continue any conversation, a message carrying it
 * and no conversation id opens a NEW one, and a message naming a conversation it
 * does not hold is refused exactly as it is without one. The request handler
 * reads it only after every refusal, and only for a first message.
 *
 * STORED ONLY AS A KEYED DIGEST. HMAC-SHA256 under this instance's own key for
 * this purpose (`../instance-hmac.ts`), over the publication id and the id, so
 * the plaintext is never written anywhere, a leaked database does not give the
 * ids back, and one browser's id yields unrelated digests on two publications.
 * The digest is marked `v.`, which a conversation digest (hex) cannot contain,
 * so an address says which kind of key it is.
 *
 * BOUNDED AND FORGIVING, like `caller-declaration.ts`. Anything but an object
 * whose `id` is base64url of 16 to 64 characters is no declaration, and no
 * declaration is today's behaviour: a contact per conversation. A malformed
 * value never refuses the message. Other fields beside `id` are ignored, so the
 * SDK can grow the object without this reader refusing it.
 */

import { LEGACY_A2A_OPEN_VISITOR_METADATA_KEY } from "../../canon/legacy-names.js";
import { A2A_OPEN_VISITOR_HMAC_PURPOSE, a2aInstanceHmac } from "../instance-hmac.js";

/** The metadata key a public caller declares its visitor id under. */
export const A2A_OPEN_VISITOR_METADATA_KEY = "player-one.visitor";

/** base64url, and the bounds agreed with the web SDK. */
const VISITOR_ID_SHAPE = /^[A-Za-z0-9_-]{16,64}$/;

/** Marks a declared-id key in a contact address. Outside the hex a conversation digest uses. */
export const A2A_OPEN_DECLARED_VISITOR_KEY_MARK = "v.";

/**
 * The caller's declared visitor id, or undefined when it made none that can be read.
 *
 * The web SDK published before the rename sends it under the old key
 * (`LEGACY_A2A_OPEN_VISITOR_METADATA_KEY`), and a site keeps that SDK until it
 * upgrades, so the old key is read when the new one is absent. It is the same
 * declaration, read by the same rule, and decides no more under either key.
 */
export function readA2aOpenVisitorDeclaration(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return undefined;
  }
  const bag = metadata as Record<string, unknown>;
  const raw = bag[A2A_OPEN_VISITOR_METADATA_KEY] ?? bag[LEGACY_A2A_OPEN_VISITOR_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const id = (raw as Record<string, unknown>).id;
  return typeof id === "string" && VISITOR_ID_SHAPE.test(id) ? id : undefined;
}

/**
 * The key a declared visitor id is filed under on one publication, `v.<digest>`,
 * or undefined when this instance has no identity to key it with (the caller
 * then keys the visitor by conversation, as it would without a declaration).
 */
export function a2aOpenDeclaredVisitorKey(publicationId: string, visitorId: string): string | undefined {
  // The newline cannot occur in either half (a publication id is a uuid and
  // the visitor id is base64url), so the pair is unambiguous.
  const digest = a2aInstanceHmac(A2A_OPEN_VISITOR_HMAC_PURPOSE, `${publicationId}\n${visitorId}`);
  return digest ? `${A2A_OPEN_DECLARED_VISITOR_KEY_MARK}${digest}` : undefined;
}

/** Is this the key of a declared visitor id, rather than a conversation digest? */
export function isA2aOpenDeclaredVisitorKey(key: string): boolean {
  return key.startsWith(A2A_OPEN_DECLARED_VISITOR_KEY_MARK);
}
