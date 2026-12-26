import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { isChannelOwnerSender, resolveChannelEventOrigin } from "./channel-event-origin.js";

const cfg: PlayerOneConfig = {
  commands: { ownerAllowFrom: ["discord:owner-1"] },
  channels: { discord: { dmPolicy: "open" } },
};
const DIRECT_KEY = "agent:main:discord:default:direct:owner-1";
const owner = { cfg, channel: "discord", accountId: "default", senderId: "owner-1" };

describe("resolveChannelEventOrigin", () => {
  it("is the operator's only for their own id, in a direct chat", () => {
    expect(resolveChannelEventOrigin({ ...owner, chatType: "direct", sessionKey: DIRECT_KEY })).toBe("operator");
    expect(
      resolveChannelEventOrigin({ ...owner, senderId: "someone", chatType: "direct", sessionKey: DIRECT_KEY }),
    ).toBe("direct");
    for (const chatType of ["group", "channel"] as const) {
      expect(resolveChannelEventOrigin({ ...owner, chatType, sessionKey: DIRECT_KEY })).toBe("group");
    }
  });

  it("is never the operator's when the kind of chat is not known", () => {
    expect(resolveChannelEventOrigin({ ...owner, sessionKey: DIRECT_KEY })).toBe("contact");
    expect(resolveChannelEventOrigin({ ...owner, sessionKey: "agent:main:discord:channel:c1" })).toBe("group");
  });

  it("is a contact's in a direct chat whose key does not say so", () => {
    expect(
      resolveChannelEventOrigin({ ...owner, senderId: "someone", chatType: "direct", sessionKey: "agent:main:main" }),
    ).toBe("contact");
  });

  it("takes an id on one channel for nobody on another, and no id for nobody", () => {
    expect(isChannelOwnerSender(owner)).toBe(true);
    expect(isChannelOwnerSender({ ...owner, channel: "slack" })).toBe(false);
    expect(isChannelOwnerSender({ ...owner, senderId: " " })).toBe(false);
    expect(isChannelOwnerSender({ ...owner, cfg: undefined })).toBe(false);
  });
});
