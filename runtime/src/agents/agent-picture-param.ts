/**
 * A picture named by a parameter, onto the agent's contact card: `agents.create`
 * and `agents.update` take `avatar`, `site_admin` takes `identity.avatar`, and
 * the one-time move of every agent's picture (`2026-10-27-agent-card-faces`)
 * reads the file the registration named (operator ruling, 2026-10-27).
 *
 * WHAT A VALUE MAY BE. A base64 `data:image/...` URL, held to the upload's
 * 2 MB, or a path inside the agent's own workspace, read through the Space
 * readers (`knowledge/memory-space-safe-read.ts`): opened without following a
 * link, regular files only, capped, because an agent can rename, link or swap
 * any file in its workspace while the gateway reads it. An http(s) URL is
 * refused: the runtime does not fetch a picture somebody names here, and a
 * browser never drew one from this field either.
 *
 * NOTHING IS KEPT AS READ. The bytes go through the same decode every agent
 * picture takes (`avatar-upload.ts`) and then the card's re-encode
 * (`flowdown/runtime/agent-card-picture.ts`), so a polyglot or a decompression
 * bomb in the workspace never reaches the card.
 */

import path from "node:path";
import { relativeWithin } from "../canon/paths.js";
import { agentPictureDigest } from "../flowdown/runtime/agent-card-names.js";
import { setAgentCardPicture } from "../flowdown/runtime/agent-card-picture.js";
import { readSafeExistingFileBytesAsync } from "../knowledge/memory-space-safe-read.js";
import { AVATAR_MAX_BYTES, isAvatarHttpUrl } from "../shared/avatar-policy.js";
import { decodeAvatarUploadDataUrl, normaliseAvatarImage } from "./avatar-upload.js";

export type AgentPictureParamRefusal = { ok: false; error: "invalid_avatar"; message: string };

function refused(message: string): AgentPictureParamRefusal {
  return { ok: false, error: "invalid_avatar", message };
}

/** The bytes a picture parameter names, or why it names none this runtime reads. */
export async function readAgentPictureParam(
  value: string,
  workspaceDir: string | undefined,
): Promise<{ ok: true; bytes: Buffer } | AgentPictureParamRefusal> {
  const raw = value.trim();
  if (!raw) {
    return refused("The picture is empty.");
  }
  if (raw.startsWith("data:")) {
    const decoded = decodeAvatarUploadDataUrl(raw);
    return decoded.ok ? { ok: true, bytes: decoded.bytes } : refused(`The picture is not usable: ${decoded.error}.`);
  }
  if (isAvatarHttpUrl(raw)) {
    return refused("A picture is given as a data:image URL or a file in the agent's workspace, not a web address.");
  }
  if (!workspaceDir || raw.startsWith("~") || path.isAbsolute(raw)) {
    return refused("A picture file must be named relative to the agent's workspace.");
  }
  const root = path.resolve(workspaceDir);
  const candidate = path.resolve(root, raw);
  // "" is the workspace itself and null is outside it: both refused.
  if (!relativeWithin(root, candidate)) {
    return refused("A picture file must stay inside the agent's workspace.");
  }
  try {
    const bytes = await readSafeExistingFileBytesAsync(
      root,
      candidate,
      "unsafe_avatar_path",
      "unreadable_avatar",
      AVATAR_MAX_BYTES,
    );
    return bytes ? { ok: true, bytes } : refused("No such picture file in the agent's workspace.");
  } catch {
    // A link, not a regular file, larger than an avatar may be, or unreadable.
    return refused("That file cannot be used as the agent's picture.");
  }
}

/**
 * Put picture bytes a parameter named on the agent's card, as the operator's
 * choice: whoever names one here is choosing it.
 */
export async function setAgentPictureFromBytes(params: {
  agentId: string;
  bytes: Buffer;
}): Promise<{ ok: true; avatarRef: string } | { ok: false; error: string; message: string }> {
  const image = await normaliseAvatarImage(params.bytes);
  if (!image.ok) {
    return image;
  }
  const result = await setAgentCardPicture({
    agentId: params.agentId,
    bytes: image.webp,
    source: "operator",
    digest: agentPictureDigest(params.bytes),
  });
  return result.ok ? { ok: true, avatarRef: result.avatarRef } : result;
}

/** `readAgentPictureParam`, then `setAgentPictureFromBytes`. */
export async function setAgentPictureFromParam(params: {
  agentId: string;
  value: string;
  workspaceDir: string | undefined;
}): Promise<{ ok: true; avatarRef: string } | { ok: false; error: string; message: string }> {
  const read = await readAgentPictureParam(params.value, params.workspaceDir);
  return read.ok ? await setAgentPictureFromBytes({ agentId: params.agentId, bytes: read.bytes }) : read;
}
