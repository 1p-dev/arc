import { describe, expect, it } from "vitest";

import {
  extractGatewayChannelFromSessionKey,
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
