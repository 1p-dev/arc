/**
 * Which of this instance's own agents have a picture another instance may see.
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
import { A2A_SHARED_AVATAR_TYPES } from "./avatar-store.js";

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
