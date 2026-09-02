import { describe, expect, it } from "vitest";
import { normalizeExplicitDiscordSessionKey } from "./explicit-session-key-normalization.discord.js";

describe("normalizeExplicitDiscordSessionKey", () => {
  it("rewrites bare discord:dm keys for direct chats", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:dm:123456", {
        ChatType: "direct",
        From: "discord:123456",
        SenderId: "123456",
      }),
    ).toBe("discord:direct:123456");
  });

  it("rewrites legacy discord:dm keys for direct chats", () => {
    expect(
      normalizeExplicitDiscordSessionKey("agent:fina:discord:dm:123456", {
        ChatType: "direct",
        From: "discord:123456",
        SenderId: "123456",
      }),
    ).toBe("agent:fina:discord:direct:123456");
  });

  it("rewrites phantom discord:channel keys when sender matches", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "discord:123456",
        SenderId: "123456",
      }),
    ).toBe("discord:direct:123456");
  });

  it("leaves non-direct channel keys unchanged", () => {
    expect(
      normalizeExplicitDiscordSessionKey("agent:fina:discord:channel:123456", {
        ChatType: "channel",
        From: "discord:channel:123456",
        SenderId: "789",
      }),
    ).toBe("agent:fina:discord:channel:123456");
  });

  it("rewrites agent-scoped phantom channel keys when sender matches", () => {
    expect(
      normalizeExplicitDiscordSessionKey("agent:fina:discord:channel:123456", {
        ChatType: "direct",
        From: "discord:123456",
        SenderId: "123456",
      }),
    ).toBe("agent:fina:discord:direct:123456");
  });

  it("treats the dm chat type as direct and lowercases the key", () => {
    expect(
      normalizeExplicitDiscordSessionKey("Agent:Fina:DISCORD:DM:123456", {
        ChatType: "DM",
        SenderId: "123456",
      }),
    ).toBe("agent:fina:discord:direct:123456");
  });

  it("only lowercases when the chat type is missing or a group", () => {
    expect(normalizeExplicitDiscordSessionKey("Discord:DM:123456", {})).toBe("discord:dm:123456");
    expect(
      normalizeExplicitDiscordSessionKey("discord:dm:123456", {
        ChatType: "group",
        From: "discord:123456",
        SenderId: "123456",
      }),
    ).toBe("discord:dm:123456");
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "something-else",
        SenderId: "123456",
      }),
    ).toBe("discord:channel:123456");
  });

  it("derives the sender id from a bare discord From when SenderId is absent", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "Discord:123456",
      }),
    ).toBe("discord:direct:123456");
  });

  it("does not derive a sender id from a channel or group From", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "discord:channel:123456",
      }),
    ).toBe("discord:channel:123456");
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "discord:group:123456",
      }),
    ).toBe("discord:channel:123456");
  });

  it("keeps a phantom channel key whose id is not the sender", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "discord:999",
        SenderId: "999",
      }),
    ).toBe("discord:channel:123456");
  });

  it("prefers SenderId over From when both are present", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:channel:123456", {
        ChatType: "direct",
        From: "discord:123456",
        SenderId: "999",
      }),
    ).toBe("discord:channel:123456");
  });

  it("leaves keys that are neither dm nor channel shaped alone in direct chats", () => {
    expect(
      normalizeExplicitDiscordSessionKey("discord:direct:123456", {
        ChatType: "direct",
        SenderId: "123456",
      }),
    ).toBe("discord:direct:123456");
    expect(
      normalizeExplicitDiscordSessionKey("agent:fina:main", {
        ChatType: "direct",
        SenderId: "123456",
      }),
    ).toBe("agent:fina:main");
  });
});
