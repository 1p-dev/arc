import { resolveAgentRoute } from "player-one/plugin-sdk/routing";
import { describe, expect, it } from "vitest";
import { isGoogleChatGroupSpace, isSenderAllowed, resolveGoogleChatRoutePeer } from "./monitor.js";

describe("isSenderAllowed", () => {
  it("matches raw email entries only when dangerous name matching is enabled", () => {
    expect(isSenderAllowed("users/123", "Jane@Example.com", ["jane@example.com"])).toBe(false);
    expect(isSenderAllowed("users/123", "Jane@Example.com", ["jane@example.com"], true)).toBe(true);
  });

  it("does not treat users/<email> entries as email allowlist (deprecated form)", () => {
    expect(isSenderAllowed("users/123", "Jane@Example.com", ["users/jane@example.com"])).toBe(false);
  });

  it("still matches user id entries", () => {
    expect(isSenderAllowed("users/abc", "jane@example.com", ["users/abc"])).toBe(true);
  });

  it("rejects non-matching raw email entries", () => {
    expect(isSenderAllowed("users/123", "jane@example.com", ["other@example.com"], true)).toBe(false);
  });
});

describe("resolveGoogleChatRoutePeer", () => {
  const resolveRoute = (params: { spaceId: string; senderId?: string }) =>
    resolveAgentRoute({
      cfg: {},
      channel: "googlechat",
      accountId: "default",
      peer: resolveGoogleChatRoutePeer({
        isGroup: false,
        spaceId: params.spaceId,
        senderId: params.senderId,
      }),
    });

  it("uses the provider user resource rather than the DM space", () => {
    const first = resolveRoute({ spaceId: "spaces/one", senderId: "users/alice" });
    const movedSpace = resolveRoute({ spaceId: "spaces/two", senderId: "users/alice" });
    const second = resolveRoute({ spaceId: "spaces/one", senderId: "users/bob" });

    expect(first.sessionKey).toBe("agent:main:googlechat:default:direct:users/alice");
    expect(movedSpace.sessionKey).toBe(first.sessionKey);
    expect(second.sessionKey).toBe("agent:main:googlechat:default:direct:users/bob");
  });

  it("uses a fresh unidentified peer whenever Google Chat omits the sender", () => {
    const first = resolveRoute({ spaceId: "spaces/one" });
    const second = resolveRoute({ spaceId: "spaces/one" });

    expect(first.sessionKey).toMatch(/^agent:main:googlechat:default:direct:unidentified-[0-9a-f-]{36}$/);
    expect(second.sessionKey).not.toBe(first.sessionKey);
  });

  it("preserves group routing by space", () => {
    expect(
      resolveGoogleChatRoutePeer({
        isGroup: true,
        spaceId: "spaces/group",
        senderId: "users/alice",
      }),
    ).toEqual({ kind: "group", id: "spaces/group" });
  });
});

describe("isGoogleChatGroupSpace", () => {
  it("classifies unnamed multi-person chats as groups and 1:1 DMs as direct", () => {
    expect(
      isGoogleChatGroupSpace({ name: "spaces/AAA", type: "DM", spaceType: "GROUP_CHAT", singleUserBotDm: false }),
    ).toBe(true);
    expect(isGoogleChatGroupSpace({ name: "spaces/AAA", type: "DM", spaceType: "GROUP_CHAT" })).toBe(true);
    expect(isGoogleChatGroupSpace({ name: "spaces/AAA", type: "DM", singleUserBotDm: false })).toBe(true);
    expect(isGoogleChatGroupSpace({ name: "spaces/AAA", type: "ROOM" })).toBe(true);
    expect(
      isGoogleChatGroupSpace({ name: "spaces/BBB", type: "DM", spaceType: "DIRECT_MESSAGE", singleUserBotDm: true }),
    ).toBe(false);
    expect(isGoogleChatGroupSpace({ name: "spaces/BBB", type: "DM" })).toBe(false);
  });
});
