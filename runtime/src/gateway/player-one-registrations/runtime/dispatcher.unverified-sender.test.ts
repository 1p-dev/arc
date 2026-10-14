/**
 * A flow that asked the owner must not take a message from a sender the
 * channel could not verify as the owner's answer, whatever address it claims.
 * The message still reaches flows as an ordinary channel message, now marked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const findOpenAskAwaitingInboundFrom = vi.hoisted(() => vi.fn(() => null));
const completeAskWithReply = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../../flowdown/runtime/pending-asks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../flowdown/runtime/pending-asks.js")>()),
  findOpenAskAwaitingInboundFrom,
}));
vi.mock("../../../flowdown/runtime/ask-reply.js", () => ({ completeAskWithReply }));
vi.mock("../../../flowdown/runtime/contacts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../flowdown/runtime/contacts.js")>()),
  findChannelByAddress: () => null,
}));

const { __dispatcherTesting } = await import("./dispatcher.js");
const { normaliseChannelMessage, tryCompletePendingAskFromInbound } = __dispatcherTesting;

const ask = { correlationId: "ask-1", ownerRunId: "run-1" };

function received(metadata: Record<string, unknown> = {}) {
  return normaliseChannelMessage(
    {
      from: "owner@example.com",
      content: "Approved.",
      metadata: { originatingChannel: "email", senderId: "owner@example.com", ...metadata },
    },
    { channelId: "email", accountId: "inbox", conversationId: "owner@example.com" },
  );
}

describe("flow asks and a sender the channel could not verify", () => {
  beforeEach(() => {
    findOpenAskAwaitingInboundFrom.mockReset();
    findOpenAskAwaitingInboundFrom.mockReturnValue(ask as never);
    completeAskWithReply.mockClear();
  });

  it("completes the ask from the owner's verified reply", async () => {
    const event = received();
    expect(event?.payload).not.toHaveProperty("senderIdentityUnverified");
    await expect(tryCompletePendingAskFromInbound({} as never, event!)).resolves.toEqual({
      correlationId: "ask-1",
      ownerRunId: "run-1",
    });
    expect(completeAskWithReply).toHaveBeenCalledTimes(1);
  });

  it("does not take an unverified reply as the answer, and marks the message for flows", async () => {
    const event = received({ senderIdentityUnverified: true });
    expect(event?.payload).toMatchObject({ senderIdentityUnverified: true, senderId: "owner@example.com" });
    await expect(tryCompletePendingAskFromInbound({} as never, event!)).resolves.toBeNull();
    expect(findOpenAskAwaitingInboundFrom).not.toHaveBeenCalled();
    expect(completeAskWithReply).not.toHaveBeenCalled();
  });
});
