/**
 * Which of this instance's own agents have a picture another instance may see,
 * and where the operator's own picture is served for one.
 *
 * ONE ANSWER FOR TWO DOORS. The share card says whether it has a picture
 * (`http/share-route.ts`), and an agent speaking to a peer says where its
 * picture is (`conversation/outbound.ts`). If the two asked different
 * questions, a peer could be pointed at a picture the card would have called
 * absent, or an SVG this product refuses to hand a stranger.
 *
 * "HAS A PICTURE" MEANS A RASTER FILE. The agent's picture, its contact
 * card's, resolved through the same function every other avatar reader uses
 * (`agents/identity-avatar.ts`), and only when its extension is one of the
 * three types an importing instance will keep (every card picture is a
 * re-encoded WebP, or the PNG an older build kept). Anything else is no picture from outside, and the other
 * side draws the generated face it always did.
 */

import { resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { CONTACT_AVATAR_KEY_PREFIX } from "../../flowdown/runtime/contact-avatar-key.js";
import { readA2aWireAvatarPath } from "../wire/envelope.js";
import { A2A_SHARED_AVATAR_TYPES, A2A_SHARED_AVATAR_URL_PREFIX, findA2aSharedAvatar } from "./avatar-store.js";
import { a2aPictureVersionOfFile } from "./picture-version.js";

/** A picture this instance names to another: where it is served, and which picture it is. */
export type A2aOwnPicture = { path: string; version?: string };

/** The file behind an agent's picture, or null when it has none another instance may see. */
export function a2aShareablePictureFile(agentId: string): string | null {
  try {
    const filePath = resolveAgentAvatarFile(agentId);
    if (!filePath) {
      return null;
    }
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    return A2A_SHARED_AVATAR_TYPES.some((type) => type.ext === extension) ? filePath : null;
  } catch {
    // An agent that has gone, or a store that will not open. No picture is the
    // true answer from outside.
    return null;
  }
}

/**
 * Where this instance serves an agent's picture publicly, as a bare path.
 *
 * The `/__avatars__/<agentId>` route every roster row already uses, without the
 * `?v=` stamp: the receiving side keys its copy on the path, so a stamp in it
 * would turn a changed picture into a second file nobody refreshes. Which
 * picture it is travels beside the path instead (`a2aOwnAgentPicture`), and the
 * receiver replaces its copy under the same key when that changes. Undefined
 * when the agent has no picture, so the wire carries nothing rather than a
 * path that would answer with a fallback.
 */
export function a2aOwnAgentPicturePath(agentId: string): string | undefined {
  return a2aOwnAgentPicture(agentId)?.path;
}

/**
 * An agent's picture as the wire names it: the path, and the version of the
 * file behind it (`picture-version.ts`), so the other side replaces its copy
 * when the picture changes and fetches nothing while it does not.
 */
export function a2aOwnAgentPicture(agentId: string): A2aOwnPicture | undefined {
  const file = a2aShareablePictureFile(agentId);
  if (!file) {
    return undefined;
  }
  const version = a2aPictureVersionOfFile(file);
  return { path: `/__avatars__/${encodeURIComponent(agentId)}`, ...(version ? { version } : {}) };
}

/**
 * Where this instance serves the OPERATOR's picture publicly, as a bare path,
 * or undefined when their card has none.
 *
 * The card's picture is kept in the shared store under a key derived from the
 * card's generated id (`contactAvatarKey`), and served by the same public
 * `/__avatars__/shared/<key>` route every shared picture is. That is the same
 * exposure as an agent picture the operator chose to show: a peer is told the
 * path only when the operator speaks to it, and the path is not guessable,
 * because the key is a digest of a random id. Without the `?v=` stamp, for the
 * reason `a2aOwnAgentPicturePath` gives, and only for a path of that route:
 * anything else on the card (a peer's picture, which the card never holds) is
 * not the operator's to hand on.
 */
export function a2aOperatorPicturePath(avatarRef: string | undefined): string | undefined {
  const path = avatarRef?.split("?")[0];
  // path-comparison-allow: a URL route prefix on a served path, not a filesystem path
  if (!path?.startsWith(`${A2A_SHARED_AVATAR_URL_PREFIX}/${CONTACT_AVATAR_KEY_PREFIX}`)) {
    return undefined;
  }
  return readA2aWireAvatarPath(path);
}

/**
 * The operator's picture as the wire names it: the path
 * (`a2aOperatorPicturePath`), and the version of the stored copy behind it.
 */
export function a2aOperatorPicture(avatarRef: string | undefined): A2aOwnPicture | undefined {
  const path = a2aOperatorPicturePath(avatarRef);
  if (!path) {
    return undefined;
  }
  const key = decodeURIComponent(path.slice(`${A2A_SHARED_AVATAR_URL_PREFIX}/`.length));
  const file = findA2aSharedAvatar(key)?.filePath;
  const version = file ? a2aPictureVersionOfFile(file) : undefined;
  return { path, ...(version ? { version } : {}) };
}
