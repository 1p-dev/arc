import { resolveCommandAuthorization } from "player-one/plugin-sdk/command-auth";
import type { PlayerOneConfig } from "../runtime-api.js";

export type MattermostSystemEventOrigin = "operator" | "contact" | "direct" | "group";

export function resolveMattermostFallbackOrigin(sessionKey: string, isDirect = false): "contact" | "direct" | "group" {
  const tokens = new Set(sessionKey.trim().toLowerCase().split(":").filter(Boolean));
  if (tokens.has("group") || tokens.has("channel")) {
    return "group";
  }
  if (isDirect && (tokens.has("direct") || tokens.has("dm"))) {
    return "direct";
  }
  return "contact";
}

export function resolveMattermostSystemEventOrigin(params: {
  cfg?: PlayerOneConfig;
  accountId?: string;
  chatType?: "direct" | "group" | "channel";
  senderId?: string;
  sessionKey: string;
}): MattermostSystemEventOrigin {
  if (params.chatType === "group" || params.chatType === "channel") {
    return "group";
  }
  const isDirect = params.chatType === "direct";
  const senderId = params.senderId?.trim();
  if (isDirect && senderId && params.cfg) {
    try {
      const auth = resolveCommandAuthorization({
        ctx: {
          Provider: "mattermost",
          Surface: "mattermost",
          OriginatingChannel: "mattermost",
          AccountId: params.accountId,
          ChatType: "direct",
          From: `mattermost:${senderId}`,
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
  return resolveMattermostFallbackOrigin(params.sessionKey, isDirect);
}
