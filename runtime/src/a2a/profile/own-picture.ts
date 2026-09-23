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
 * "HAS A PICTURE" MEANS A RASTER FILE. The avatar the operator configured, or
 * the workspace's default one, resolved through the same function every other
 * avatar reader uses, and only when its extension is one of the three types an
 * importing instance will keep. Anything else is no picture from outside, and
 * the other side draws the generated face it always did.
 */

import { resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { loadConfig } from "../../config/config.js";
import { readA2aWireAvatarPath } from "../wire/envelope.js";
import { A2A_SHARED_AVATAR_TYPES, A2A_SHARED_AVATAR_URL_PREFIX } from "./avatar-store.js";

/** The file behind an agent's picture, or null when it has none another instance may see. */
export function a2aShareablePictureFile(agentId: string): string | null {
  try {
    const filePath = resolveAgentAvatarFile(loadConfig(), agentId);
    if (!filePath) {
      return null;
    }
    const extension = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();
    return A2A_SHARED_AVATAR_TYPES.some((type) => type.ext === extension) ? filePath : null;
  } catch {
    // An agent that has gone, or a config that will not load. No picture is
    // the true answer from outside.
    return null;
  }
}

/**
 * Where this instance serves an agent's picture publicly, as a bare path.
 *
 * The `/__avatars__/<agentId>` route every roster row already uses, without the
 * `?v=` stamp: the receiving side imports once and keeps it (operator ruling,
 * 2026-09-22), so a version would only turn a changed picture into a second
 * file nobody refreshes. Undefined when the agent has no picture, so the wire
 * carries nothing rather than a path that would answer with a fallback.
 */
export function a2aOwnAgentPicturePath(agentId: string): string | undefined {
  return a2aShareablePictureFile(agentId) ? `/__avatars__/${encodeURIComponent(agentId)}` : undefined;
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
  if (!path?.startsWith(`${A2A_SHARED_AVATAR_URL_PREFIX}/contact-`)) {
    return undefined;
  }
  return readA2aWireAvatarPath(path);
}
