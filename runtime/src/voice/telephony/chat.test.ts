import { describe, expect, it, vi } from "vitest";
import { ensureTelephonyChat } from "./chat.js";

/** A caller's chat is born the way an external sender's is: the catalogue row, then the entry bound to it. */
describe("ensureTelephonyChat", () => {
  it("leaves an existing chat exactly as it is", async () => {
    const recordExternalUserActivityAsync = vi.fn();
    const ensureSessionInputTarget = vi.fn();
    const result = await ensureTelephonyChat(
      { sessionKey: "agent:main:main", agentId: "main" },
      {
        loadSessionEntry: (() => ({ entry: { sessionId: "existing-1" } })) as never,
        recordExternalUserActivityAsync: recordExternalUserActivityAsync as never,
        ensureSessionInputTarget: ensureSessionInputTarget as never,
      },
    );
    expect(result).toEqual({ created: false, sessionId: "existing-1" });
    expect(recordExternalUserActivityAsync).not.toHaveBeenCalled();
    expect(ensureSessionInputTarget).not.toHaveBeenCalled();
  });

  it("bears a new chat: the catalogue row first, then the entry and transcript bound to it", async () => {
    const order: string[] = [];
    const result = await ensureTelephonyChat(
      { sessionKey: "agent:main:voice:call-9", agentId: "main" },
      {
        loadSessionEntry: (() => ({ entry: undefined })) as never,
        recordExternalUserActivityAsync: (async (input: { sessionKey: string; agentId: string }) => {
          order.push(`row:${input.sessionKey}:${input.agentId}`);
          return "chat-9";
        }) as never,
        ensureSessionInputTarget: (async (input: { sessionKey: string }) => {
          order.push(`target:${input.sessionKey}`);
          return { sessionKey: input.sessionKey, sessionId: "new-9" };
        }) as never,
      },
    );
    expect(result).toEqual({ created: true, sessionId: "new-9" });
    expect(order).toEqual(["row:agent:main:voice:call-9:main", "target:agent:main:voice:call-9"]);
  });
});
