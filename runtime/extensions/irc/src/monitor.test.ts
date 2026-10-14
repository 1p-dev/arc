import { describe, expect, it } from "vitest";
import { resolveIrcInboundTarget } from "./monitor.js";

describe("irc monitor inbound target", () => {
  it("keeps channel target for group messages", () => {
    expect(
      resolveIrcInboundTarget({
        target: "#player-one",
        senderNick: "alice",
      }),
    ).toEqual({
      isGroup: true,
      target: "#player-one",
      rawTarget: "#player-one",
    });
  });

  it("maps DM target to sender nick and preserves raw target", () => {
    expect(
      resolveIrcInboundTarget({
        target: "player-one-bot",
        senderNick: "alice",
      }),
    ).toEqual({
      isGroup: false,
      target: "alice",
      rawTarget: "player-one-bot",
    });
  });

  it("falls back to raw target when sender nick is empty", () => {
    expect(
      resolveIrcInboundTarget({
        target: "player-one-bot",
        senderNick: " ",
      }),
    ).toEqual({
      isGroup: false,
      target: "player-one-bot",
      rawTarget: "player-one-bot",
    });
  });
});
