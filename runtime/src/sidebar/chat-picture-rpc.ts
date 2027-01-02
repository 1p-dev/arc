import { loadConfig } from "../config/config.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import { rejectReservedEngramSessionMutation } from "../gateway/server-methods/reserved-engram-session.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { formatForLog } from "../gateway/ws-log.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { type ChatPictureChoice, ChatPictureError, setChatPicture } from "./chat-picture.js";

function readChoice(value: unknown): ChatPictureChoice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const picture = value as Record<string, unknown>;
  if (picture.kind === "initials") {
    if (picture.value === undefined || picture.value === null) {
      return { kind: "initials" };
    }
    return typeof picture.value === "string" ? { kind: "initials", value: picture.value } : null;
  }
  if (picture.kind === "icon" && typeof picture.value === "string") {
    return { kind: "icon", value: picture.value };
  }
  return picture.kind === "image" && typeof picture.dataUrl === "string"
    ? { kind: "image", dataUrl: picture.dataUrl }
    : null;
}

export const sidebarChatPictureHandlers: GatewayRequestHandlers = {
  // Give a chat an icon or an image as its picture in the chat list, or its letters back.
  "sidebar.chats.set_picture": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, undefined, {
        code: "owner_only",
        message: "Only an owner connection may change a chat's picture.",
      });
      return;
    }
    const refuse = (message: string) => respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
    const sessionKey = typeof params.sessionKey === "string" ? normalizeSessionKey(params.sessionKey) : "";
    const choice = readChoice(params.picture);
    if (!isWellFormedSessionKey(sessionKey) || !choice) {
      refuse("sidebar.chats.set_picture requires a sessionKey and a picture of kind initials, icon or image");
      return;
    }
    try {
      if (rejectReservedEngramSessionMutation({ sessionKey, config: loadConfig(), respond })) {
        return;
      }
      respond(true, { ok: true, ...(await setChatPicture(sessionKey, choice)) });
    } catch (error) {
      if (error instanceof ChatPictureError) {
        refuse(error.message);
        return;
      }
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(error)));
    }
  },
};
