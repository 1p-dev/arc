import { resolveCommandAuthorization } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";

export type DiscordSystemEventOrigin = "operator" | "contact" | "direct" | "group";

function resolveContactOriginFromSessionKey(sessionKey: string, isDirect: boolean): "contact" | "direct" | "group" {
  const tokens = new Set(sessionKey.trim().toLowerCase().split(":").filter(Boolean));
  if (tokens.has("group") || tokens.has("channel")) {
    return "group";
  }
  if (isDirect && (tokens.has("direct") || tokens.has("dm"))) {
    return "direct";
  }
  return "contact";
}

export function resolveDiscordSystemEventOrigin(params: {
  cfg?: PlayerOneConfig;
  accountId?: string;
  isDirectMessage: boolean;
  senderId?: string;
  sessionKey: string;
}): DiscordSystemEventOrigin {
  if (!params.isDirectMessage) {
    return "group";
  }
  const senderId = params.senderId?.trim();
  if (senderId && params.cfg) {
    try {
      const auth = resolveCommandAuthorization({
        ctx: {
          Provider: "discord",
          Surface: "discord",
          OriginatingChannel: "discord",
          AccountId: params.accountId,
          ChatType: "direct",
          From: `discord:${senderId}`,
          SenderId: senderId,
        },
        cfg: params.cfg,
        commandAuthorized: true,
      });
      if (auth.senderIsOwner === true && auth.ownerAuthoritySource !== "none") {
        return "operator";
      }
    } catch {
      // Fail closed to outside contact origin.
    }
  }
  return resolveContactOriginFromSessionKey(params.sessionKey, true);
}
