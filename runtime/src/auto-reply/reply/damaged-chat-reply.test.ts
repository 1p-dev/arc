import { beforeEach, describe, expect, it, vi } from "vitest";

const tellOperator = vi.hoisted(() => vi.fn());
vi.mock("../../sessions/damaged-chat-notice.js", () => ({ tellOperatorChatIsDamaged: tellOperator }));

import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import { damagedChatMessage } from "../../sessions/damaged-chat.js";
import type { MsgContext } from "../templating.js";
import { damagedChatReply } from "./damaged-chat-reply.js";

const chat = { replaceable: false };
const sessionKey = "agent:main:telegram:default:direct:1";

describe("the answer in a damaged chat", () => {
  beforeEach(() => tellOperator.mockReset());

  it("is one neutral sentence on a channel, and the operator is told", () => {
    const ctx = { Provider: "telegram", Surface: "telegram" } as MsgContext;
    expect(damagedChatReply({ chat, ctx, sessionKey })).toEqual({ text: CONTACT_FAILURE_TEXT, isError: true });
    expect(tellOperator).toHaveBeenCalledWith(sessionKey, { heartbeat: undefined });
  });

  it("says why and what to do on the chat's own page", () => {
    const ctx = { Provider: "webchat", Surface: "webchat" } as MsgContext;
    expect(damagedChatReply({ chat, ctx, sessionKey })).toEqual({ text: damagedChatMessage(chat), isError: true });
    expect(tellOperator).not.toHaveBeenCalled();
  });
});
