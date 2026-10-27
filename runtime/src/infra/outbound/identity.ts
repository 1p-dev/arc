import fs from "node:fs";
import { resolveOwnAgentName } from "../../agents/agent-name.js";
import { AVATAR_VERSION_PARAM, buildAvatarVersion } from "../../agents/avatar-cache.js";
import { resolveAgentAvatar, resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { resolveAgentIdentity } from "../../agents/identity.js";
import type { PlayerOneConfig } from "../../config/config.js";

/** Where the instance serves an agent's avatar image without sign-in (`gateway/player-one-http/routes.ts`). */
const PUBLIC_AVATAR_ROUTE = "/__avatars__";

export type OutboundIdentity = {
  name?: string;
  avatarUrl?: string;
  emoji?: string;
  theme?: string;
};

export function normalizeOutboundIdentity(identity?: OutboundIdentity | null): OutboundIdentity | undefined {
  if (!identity) {
    return undefined;
  }
  const name = identity.name?.trim() || undefined;
  const avatarUrl = identity.avatarUrl?.trim() || undefined;
  const emoji = identity.emoji?.trim() || undefined;
  const theme = identity.theme?.trim() || undefined;
  if (!name && !avatarUrl && !emoji && !theme) {
    return undefined;
  }
  return { name, avatarUrl, emoji, theme };
}

export function resolveAgentOutboundIdentity(cfg: PlayerOneConfig, agentId: string): OutboundIdentity | undefined {
  const agentIdentity = resolveAgentIdentity(cfg, agentId);
  const avatar = resolveAgentAvatar(cfg, agentId);
  return normalizeOutboundIdentity({
    // Its card's name; none rather than its id, so a channel keeps its own.
    name: resolveOwnAgentName(cfg, agentId),
    emoji: agentIdentity?.emoji,
    avatarUrl: avatar.kind === "remote" ? avatar.url : resolvePublicAvatarUrl(cfg, agentId),
    theme: agentIdentity?.theme,
  });
}

/**
 * The agent's own avatar as a URL another service fetches itself, such as
 * Slack's `icon_url`: the instance's public avatar route on `PLAYER_ONE_PUBLIC_URL`,
 * which serves that agent's avatar image and nothing else without sign-in,
 * fingerprinted by the file's modification time so a changed avatar is a new
 * URL. Undefined without an https public address or an avatar file; the
 * service then shows its own default (the app's icon on Slack).
 */
function resolvePublicAvatarUrl(cfg: PlayerOneConfig, agentId: string): string | undefined {
  const base = process.env.PLAYER_ONE_PUBLIC_URL?.trim();
  if (!base) {
    return undefined;
  }
  try {
    if (new URL(base).protocol !== "https:") {
      return undefined;
    }
    const file = resolveAgentAvatarFile(cfg, agentId);
    const stat = file ? fs.statSync(file) : undefined;
    if (!stat?.isFile()) {
      return undefined;
    }
    const version = buildAvatarVersion(stat.mtimeMs);
    return `${base.replace(/\/+$/, "")}${PUBLIC_AVATAR_ROUTE}/${encodeURIComponent(agentId)}?${AVATAR_VERSION_PARAM}=${version}`;
  } catch {
    return undefined;
  }
}
