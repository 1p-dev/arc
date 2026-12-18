import { describe, expect, it, vi } from "vitest";
import { ensureTelephonyChat } from "./chat.js";

/** A caller's chat is born the way an external sender's is: the catalogue row, then the entry bound to it. */
describe("ensureTelephonyChat", () => {
  it("leaves an existing chat exactly as it is", async () => {
    const recordExternalUserActivity = vi.fn();
    const ensureSessionInputTarget = vi.fn();
    const result = await ensureTelephonyChat(
      { sessionKey: "agent:main:main", agentId: "main" },
      {
        loadSessionEntry: (() => ({ entry: { sessionId: "existing-1" } })) as never,
        recordExternalUserActivity: recordExternalUserActivity as never,
        ensureSessionInputTarget: ensureSessionInputTarget as never,
      },
    );
    expect(result).toEqual({ created: false, sessionId: "existing-1" });
    expect(recordExternalUserActivity).not.toHaveBeenCalled();
    expect(ensureSessionInputTarget).not.toHaveBeenCalled();
  });

  it("bears a new chat: the catalogue row first, then the entry and transcript bound to it, then stamps phone origin", async () => {
    const order: string[] = [];
    const result = await ensureTelephonyChat(
      { sessionKey: "agent:main:voice:call-9", agentId: "main" },
      {
        loadSessionEntry: (() => ({ entry: undefined })) as never,
        recordExternalUserActivity: (async (input: { sessionKey: string; agentId: string }) => {
          order.push(`row:${input.sessionKey}:${input.agentId}`);
          return "chat-9";
        }) as never,
        ensureSessionInputTarget: (async (input: { sessionKey: string }) => {
          order.push(`target:${input.sessionKey}`);
          return { sessionKey: input.sessionKey, sessionId: "new-9" };
        }) as never,
        stampTelephonyOrigin: async (sessionKey: string) => {
          order.push(`origin:${sessionKey}`);
        },
      },
    );
    expect(result).toEqual({ created: true, sessionId: "new-9" });
    expect(order).toEqual([
      "row:agent:main:voice:call-9:main",
      "target:agent:main:voice:call-9",
      "origin:agent:main:voice:call-9",
    ]);
  });

  it("never stamps telephony origin onto an existing chat", async () => {
    const stampTelephonyOrigin = vi.fn();
    const result = await ensureTelephonyChat(
      { sessionKey: "agent:main:main", agentId: "main" },
      {
        loadSessionEntry: (() => ({ entry: { sessionId: "existing-1" } })) as never,
        recordExternalUserActivity: vi.fn() as never,
        ensureSessionInputTarget: vi.fn() as never,
        stampTelephonyOrigin,
      },
    );
    expect(result).toEqual({ created: false, sessionId: "existing-1" });
    expect(stampTelephonyOrigin).not.toHaveBeenCalled();
  });

  it("leaves a newly created agent:main:main or bound dashboard chat unstamped so it never turns into phone", async () => {
    for (const sessionKey of ["agent:main:main", "agent:main:aa:bound-chat-1"]) {
      const stampTelephonyOrigin = vi.fn();
      const result = await ensureTelephonyChat(
        { sessionKey, agentId: "main" },
        {
          loadSessionEntry: (() => ({ entry: undefined })) as never,
          recordExternalUserActivity: vi.fn(async () => "chat-main") as never,
          ensureSessionInputTarget: vi.fn(async (input: { sessionKey: string }) => ({
            sessionKey: input.sessionKey,
            sessionId: "new-main",
          })) as never,
          stampTelephonyOrigin,
        },
      );
      expect(result).toEqual({ created: true, sessionId: "new-main" });
      expect(stampTelephonyOrigin, `${sessionKey} must stay unstamped`).not.toHaveBeenCalled();
    }
  });
});
