import { resolveAgentRoute } from "player-one/plugin-sdk/routing";
import { describe, expect, it } from "vitest";
import { __testing } from "./monitor.js";

describe("zalo group policy access", () => {
  it("blocks all group messages when policy is disabled", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "disabled",
      defaultGroupPolicy: "open",
      groupAllowFrom: ["zalo:123"],
      senderId: "123",
    });
    expect(decision).toMatchObject({
      allowed: false,
      groupPolicy: "disabled",
      reason: "disabled",
    });
  });

  it("blocks group messages on allowlist policy with empty allowlist", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "allowlist",
      defaultGroupPolicy: "open",
      groupAllowFrom: [],
      senderId: "attacker",
    });
    expect(decision).toMatchObject({
      allowed: false,
      groupPolicy: "allowlist",
      reason: "empty_allowlist",
    });
  });

  it("blocks sender not in group allowlist", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "allowlist",
      defaultGroupPolicy: "open",
      groupAllowFrom: ["zalo:victim-user-001"],
      senderId: "attacker-user-999",
    });
    expect(decision).toMatchObject({
      allowed: false,
      groupPolicy: "allowlist",
      reason: "sender_not_allowlisted",
    });
  });

  it("allows sender in group allowlist", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "allowlist",
      defaultGroupPolicy: "open",
      groupAllowFrom: ["zl:12345"],
      senderId: "12345",
    });
    expect(decision).toMatchObject({
      allowed: true,
      groupPolicy: "allowlist",
      reason: "allowed",
    });
  });

  it("allows any sender with wildcard allowlist", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "allowlist",
      defaultGroupPolicy: "open",
      groupAllowFrom: ["*"],
      senderId: "random-user",
    });
    expect(decision).toMatchObject({
      allowed: true,
      groupPolicy: "allowlist",
      reason: "allowed",
    });
  });

  it("allows all group senders on open policy", () => {
    const decision = __testing.evaluateZaloGroupAccess({
      providerConfigPresent: true,
      configuredGroupPolicy: "open",
      defaultGroupPolicy: "allowlist",
      groupAllowFrom: [],
      senderId: "attacker-user-999",
    });
    expect(decision).toMatchObject({
      allowed: true,
      groupPolicy: "open",
      reason: "allowed",
    });
  });
});

describe("zalo direct sender authority", () => {
  const resolveRoute = (params: { chatId: string; senderId?: string }) =>
    resolveAgentRoute({
      cfg: {},
      channel: "zalo",
      accountId: "default",
      peer: __testing.resolveZaloRoutePeer({
        isGroup: false,
        chatId: params.chatId,
        senderId: params.senderId,
      }),
    });

  it("uses the provider sender id rather than the direct chat id", () => {
    const first = resolveRoute({ chatId: "chat-one", senderId: "user-a" });
    const movedChat = resolveRoute({ chatId: "chat-two", senderId: "user-a" });
    const second = resolveRoute({ chatId: "chat-one", senderId: "user-b" });

    expect(first.sessionKey).toBe("agent:main:zalo:default:direct:user-a");
    expect(movedChat.sessionKey).toBe(first.sessionKey);
    expect(second.sessionKey).toBe("agent:main:zalo:default:direct:user-b");
  });

  it("uses a fresh unidentified peer whenever Zalo omits the sender", () => {
    const first = resolveRoute({ chatId: "chat-one" });
    const second = resolveRoute({ chatId: "chat-one" });

    expect(first.sessionKey).toMatch(/^agent:main:zalo:default:direct:unidentified-[0-9a-f-]{36}$/);
    expect(second.sessionKey).not.toBe(first.sessionKey);
  });

  it("preserves group routing by chat id", () => {
    expect(
      __testing.resolveZaloRoutePeer({
        isGroup: true,
        chatId: "group-one",
        senderId: "user-a",
      }),
    ).toEqual({ kind: "group", id: "group-one" });
  });
});
