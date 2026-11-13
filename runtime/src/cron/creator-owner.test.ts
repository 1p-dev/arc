import { describe, expect, it } from "vitest";
import { installDiscordRegistryHooks } from "../auto-reply/test-helpers/command-auth-registry-fixture.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isCronCreatorChannelOwner } from "./creator-owner.js";

// A job's channel creator is the owner exactly when a live message from them
// would be: the same owner list, read by the same check
// (`auto-reply/command-auth.ts`, `resolveCommandAuthorization`).

installDiscordRegistryHooks();

describe("a job's channel creator against the channel's owner list", () => {
  const cfg = { channels: { discord: {} }, commands: { ownerAllowFrom: ["456"] } } as PlayerOneConfig;

  it("is the owner when the owner list names the sender", () => {
    expect(isCronCreatorChannelOwner(cfg, { provider: "discord", senderId: "456" })).toBe(true);
  });

  it("is not for a sender the list does not name, nor for any sender with no owner list", () => {
    expect(isCronCreatorChannelOwner(cfg, { provider: "discord", senderId: "123" })).toBe(false);
    expect(
      isCronCreatorChannelOwner({ channels: { discord: {} } } as PlayerOneConfig, {
        provider: "discord",
        senderId: "456",
      }),
    ).toBe(false);
  });
});
