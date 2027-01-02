import { describe, expect, it } from "vitest";
import { normalizeQueueSnapshot } from "./server-composer-queue";

describe("normalizeQueueSnapshot command-line wait state", () => {
  it("preserves cliWaitReason and per-item waitReason for other_chat and after_reply", () => {
    const otherChat = normalizeQueueSnapshot({
      sessionKey: "agent:main:main",
      paused: false,
      pauseReason: null,
      revision: 3,
      cliWaitReason: "other_chat",
      items: [
        {
          deliveryId: "d-1",
          idempotencyKey: "k-1",
          kind: "message",
          state: "queued",
          text: "Waiting on other chat",
          ownTurn: true,
          waitReason: "other_chat",
          cancellable: true,
          editable: true,
          agentRead: false,
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    });

    expect(otherChat?.cliWaitReason).toBe("other_chat");
    expect(otherChat?.items[0]).toMatchObject({
      idempotencyKey: "k-1",
      ownTurn: true,
      waitReason: "other_chat",
    });

    const afterReply = normalizeQueueSnapshot({
      sessionKey: "agent:main:main",
      paused: false,
      pauseReason: null,
      revision: 4,
      cliWaitReason: "after_reply",
      items: [
        {
          deliveryId: "d-2",
          idempotencyKey: "k-2",
          kind: "message",
          state: "queued",
          text: "Goes after reply",
          ownTurn: true,
          waitReason: "after_reply",
          cancellable: true,
          editable: true,
          agentRead: false,
          createdAt: 200,
          updatedAt: 200,
        },
      ],
    });

    expect(afterReply?.cliWaitReason).toBe("after_reply");
    expect(afterReply?.items[0]).toMatchObject({
      idempotencyKey: "k-2",
      ownTurn: true,
      waitReason: "after_reply",
    });
  });

  it("drops unrecognized waitReason and cliWaitReason values", () => {
    const snapshot = normalizeQueueSnapshot({
      sessionKey: "agent:main:main",
      paused: false,
      pauseReason: null,
      revision: 1,
      cliWaitReason: "bogus",
      items: [
        {
          deliveryId: "d-3",
          idempotencyKey: "k-3",
          kind: "message",
          state: "queued",
          text: "Hello",
          waitReason: "unexpected",
          cancellable: true,
          editable: true,
          agentRead: false,
          createdAt: 300,
          updatedAt: 300,
        },
      ],
    });

    expect(snapshot?.cliWaitReason).toBeUndefined();
    expect(snapshot?.items[0]?.waitReason).toBeUndefined();
  });
});
