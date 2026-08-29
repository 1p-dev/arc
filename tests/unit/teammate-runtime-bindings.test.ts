import { describe, expect, it, vi } from "vitest";
import {
  bindTeammatePost,
  bindTeammateSend,
} from "../../easyclaw/src/agents/team-chat/teammate-runtime-bindings.js";

describe("teammate runtime bindings", () => {
  it("forwards the current causal chain through direct and broadcast delivery", async () => {
    const send = vi.fn(async () => ({
      status: "accepted" as const,
      runId: "run-1",
      // A RuntimeSend result carries the delivery identifiers too; without them
      // the double was a reply no caller can be handed.
      replyId: "reply-1",
      deliveryId: "delivery-1",
      threadId: "thread-1",
    }));
    const post = vi.fn(async () => ({ postId: "post-1", threadId: "thread-1" }));
    const context = {
      messageChannel: "telegram",
      agentAccountId: "primary",
      messageTo: "operator-chat",
      messageThreadId: "42",
      teamChatChain: { id: "chain-1", hop: 8 },
    };

    await bindTeammateSend(send, context)({
      fromSessionKey: "agent:sender:job-1",
      targetSessionKey: "agent:worker:job-1",
      message: "Please review",
    });
    await bindTeammatePost(post, context)({
      fromSessionKey: "agent:sender:job-1",
      targetSessionKey: "agent:worker:job-1",
      message: "Shared update",
    });

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        teamChatChain: { id: "chain-1", hop: 8 },
        channel: "telegram",
        accountId: "primary",
        to: "operator-chat",
        threadId: "42",
      }),
    );
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ teamChatChain: { id: "chain-1", hop: 8 } }),
    );
  });
});
