import { describe, expect, it } from "vitest";

import {
  extractGatewayChannelFromSessionKey,
  isKnownGatewayChannel,
  resolveGatewayChannelForPrompt,
} from "../../plugin/src/session-key-channel.js";

describe("session-key channel routing", () => {
  it("uses the live webchat context for shared main sessions", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:main",
        channelId: "webchat",
      }),
    ).toBe("webchat");
  });

  it("uses the live external channel for shared main sessions", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:main",
        messageProvider: "telegram",
      }),
    ).toBe("telegram");
  });

  it("prefers the current channel over the provider fallback", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:main",
        channelId: "webchat",
        messageProvider: "telegram",
      }),
    ).toBe("webchat");
  });

  it("falls back to a real channel encoded in the session key", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:slack:conversation",
        channelId: "unsupported-surface",
      }),
    ).toBe("slack");
  });

  it("does not treat route prefixes as gateway channels", () => {
    expect(extractGatewayChannelFromSessionKey("agent:main:aa:conversation")).toBeUndefined();
  });
});

describe("the channel allowlist", () => {
  // The set is an allowlist, not a blacklist, because non-channel session
  // prefixes are open-ended: any new one would otherwise be read as a channel
  // and sent to a delivery surface that does not exist. Pinned in full, because
  // adding or removing a name changes where an agent's reply goes.
  const ALLOWED = [
    "webchat",
    "telegram",
    "email",
    "slack",
    "signal",
    "imessage",
    "discord",
    "whatsapp",
    "matrix",
    "googlechat",
    "msteams",
    "voice-call",
    "zalo",
    "zalouser",
  ];

  it("accepts every allowlisted channel and nothing else", () => {
    for (const name of ALLOWED) {
      expect(isKnownGatewayChannel(name)).toBe(true);
    }
    for (const name of ["aa", "cron", "fresh", "subagent", "main", "internal", "sms", ""]) {
      expect(isKnownGatewayChannel(name)).toBe(false);
    }
  });

  it("normalises case and surrounding whitespace", () => {
    expect(isKnownGatewayChannel("  TELEGRAM ")).toBe(true);
    expect(extractGatewayChannelFromSessionKey("agent:main:SLACK:c1")).toBe("slack");
    expect(extractGatewayChannelFromSessionKey("agent:main: slack :c1")).toBe("slack");
  });
});

describe("extractGatewayChannelFromSessionKey", () => {
  it("reads the channel out of a four-part agent key", () => {
    expect(extractGatewayChannelFromSessionKey("agent:main:telegram:12345")).toBe("telegram");
    expect(extractGatewayChannelFromSessionKey("agent:jake:email:thread:deeper")).toBe("email");
  });

  it("returns nothing for a key with fewer than four parts", () => {
    expect(extractGatewayChannelFromSessionKey("agent:main:telegram")).toBeUndefined();
    expect(extractGatewayChannelFromSessionKey("agent:main")).toBeUndefined();
    expect(extractGatewayChannelFromSessionKey("")).toBeUndefined();
  });

  it("returns nothing for a key that is not agent-prefixed", () => {
    // Synthetic sessions (flow healing, cron scaffolding) have no delivery
    // surface at all, and reading part three of one would invent a channel.
    expect(extractGatewayChannelFromSessionKey("flow-healing:run-1:telegram:x")).toBeUndefined();
    expect(extractGatewayChannelFromSessionKey("Agent:main:telegram:x")).toBeUndefined();
  });

  it("rejects the session prefixes that are not channels", () => {
    for (const prefix of ["aa", "cron", "fresh", "subagent"]) {
      expect(
        extractGatewayChannelFromSessionKey(`agent:main:${prefix}:whatever`),
      ).toBeUndefined();
    }
  });

  it("returns nothing when the channel slot is blank", () => {
    expect(extractGatewayChannelFromSessionKey("agent:main::x")).toBeUndefined();
    expect(extractGatewayChannelFromSessionKey("agent:main:   :x")).toBeUndefined();
  });
});

describe("resolveGatewayChannelForPrompt", () => {
  it("ignores a live context that is not a real channel", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:main",
        channelId: "aa",
        messageProvider: "cron",
      }),
    ).toBeUndefined();
  });

  it("ignores a non-string live context", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:telegram:1",
        channelId: 42,
        messageProvider: { name: "slack" },
      }),
    ).toBe("telegram");
  });

  it("falls through an unusable channelId to a usable messageProvider", () => {
    expect(
      resolveGatewayChannelForPrompt({
        sessionKey: "agent:main:main",
        channelId: "unsupported-surface",
        messageProvider: "discord",
      }),
    ).toBe("discord");
  });

  it("returns nothing when neither the context nor the key names a channel", () => {
    expect(resolveGatewayChannelForPrompt({ sessionKey: "agent:main:aa:uuid" })).toBeUndefined();
  });
});
