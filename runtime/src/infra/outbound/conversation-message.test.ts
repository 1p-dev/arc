import { beforeEach, describe, expect, it, vi } from "vitest";
import { createConversationMessageSender } from "./conversation-message.js";

const mocks = {
  loadConfig: vi.fn(() => ({})),
  normalizeChannelId: vi.fn((channel?: string) => channel?.trim().toLowerCase()),
  resolveOutboundChannelPlugin: vi.fn(() => ({
    config: {
      defaultAccountId: () => "main",
      listAccountIds: () => ["main"],
    },
  })),
  resolveOutboundTarget: vi.fn(async ({ to }: { to: string }) => ({
    ok: true as const,
    to,
  })),
  resolveSessionAgentId: vi.fn(() => "main"),
  resolveOutboundSessionRoute: vi.fn(),
  ensureOutboundSessionEntry: vi.fn(),
  sendMessage: vi.fn(),
};

describe("sendConversationMessage", () => {
  beforeEach(() => {
    mocks.resolveOutboundSessionRoute.mockReset().mockResolvedValue({
      agentId: "main",
      sessionKey: "agent:main:telegram:main:direct:123456",
      baseSessionKey: "agent:main:telegram:main:direct:123456",
      peer: { kind: "direct", id: "123456" },
      from: "telegram:123456",
      to: "telegram:123456",
      chatType: "direct",
    });
    mocks.ensureOutboundSessionEntry.mockReset().mockResolvedValue(undefined);
    mocks.sendMessage.mockReset().mockResolvedValue({
      channel: "telegram",
      to: "123456",
      via: "direct",
      mediaUrl: null,
      accountId: "main",
      sessionKey: "agent:main:telegram:main:direct:123456",
      result: { messageId: "out-1" },
    });
  });

  it("always supplies the raw transport with the canonical session mirror", async () => {
    const send = createConversationMessageSender(mocks as never);
    await send({
      cfg: {},
      channel: "telegram",
      to: "123456",
      content: "Disk space is low",
      idempotencyKey: "warning-1",
    });

    expect(mocks.ensureOutboundSessionEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "main",
        accountId: "main",
        channel: "telegram",
      }),
    );
    expect(mocks.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "main",
        agentId: "main",
        mirror: {
          sessionKey: "agent:main:telegram:main:direct:123456",
          agentId: "main",
          text: "Disk space is low",
          mediaUrls: undefined,
          idempotencyKey: "warning-1",
        },
      }),
    );
  });
});
