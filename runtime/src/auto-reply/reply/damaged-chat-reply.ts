import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { tellOperatorChatIsDamaged } from "../../sessions/damaged-chat-notice.js";
import { type DamagedChat, damagedChatMessage } from "../../sessions/damaged-chat.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { MsgContext } from "../templating.js";
import type { ReplyPayload } from "../types.js";
import { messageOriginFacts } from "./inbound-turn-use.js";

const log = createSubsystemLogger("auto-reply/damaged-chat");

/**
 * The answer to a message in a damaged chat. The chat's own page says why and what to do. On a channel everyone, the
 * owner included, gets the one neutral sentence, and the operator is told in the Inbox.
 */
export function damagedChatReply(params: {
  chat: DamagedChat;
  ctx: MsgContext;
  sessionKey: string;
  heartbeat?: boolean;
}): ReplyPayload {
  const { chat, ctx, sessionKey, heartbeat } = params;
  log.warn(`evt=chat-stopped-damaged-settings session=${sessionKey} replaceable=${chat.replaceable}`);
  if (!heartbeat && isInternalMessageChannel(messageOriginFacts(ctx).messageProvider)) {
    return { text: damagedChatMessage(chat), isError: true };
  }
  tellOperatorChatIsDamaged(sessionKey, { heartbeat });
  return { text: CONTACT_FAILURE_TEXT, isError: true };
}
