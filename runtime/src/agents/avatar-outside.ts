/**
 * An agent's picture as it is answered to anyone without sign-in: the one
 * place every such route goes through.
 *
 * `/__avatars__/<agentId>` (Slack's `icon_url`, a paired peer's fetch) and
 * `/avatar/<agentId>` (the Control UI's, advertised in its public bootstrap)
 * both ask here. What comes back is the 250 px PNG derivative of the picture the
 * agent's card keeps, decoded before it is sent, and a 404 for an agent with no
 * picture, a card whose file is not a picture, or a link where the file should
 * be (`serveA2aSharedAvatar` with `outside`). The kept file itself, which is
 * the full-size picture for this installation's own pages (`avatar-sizes.ts`),
 * is never sent from here.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { serveA2aSharedAvatar } from "../a2a/profile/avatar-route.js";
import { resolveAgentAvatar } from "./identity-avatar.js";

export async function serveAgentAvatarToOutside(
  req: IncomingMessage,
  res: ServerResponse,
  agentId: string,
): Promise<void> {
  const resolved = resolveAgentAvatar(agentId);
  await serveA2aSharedAvatar(req, res, resolved.kind === "local" ? resolved.file : null, { outside: true });
}
