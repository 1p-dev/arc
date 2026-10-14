import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import { resolveChannelTypingPulse, type ChannelTypingRuntime } from "./typing-pulse.js";

const cfg = {} as PlayerOneConfig;

function channelRuntime() {
  const telegram = vi.fn(async () => ({ ok: true }));
  const discord = vi.fn(async () => ({ ok: true }));
  const runtime: ChannelTypingRuntime = {
    telegram: { typing: { pulse: telegram } },
    discord: { typing: { pulse: discord } },
  };
  return { runtime, telegram, discord };
}

describe("resolveChannelTypingPulse", () => {
  it("sends Telegram's typing chat action to the chat, in its topic", async () => {
    const { runtime, telegram } = channelRuntime();

    await resolveChannelTypingPulse({
      runtime,
      cfg,
      channel: "telegram",
      accountId: "work",
      to: "-1001234",
      threadId: "42",
    })?.();

    expect(telegram).toHaveBeenCalledWith("-1001234", { accountId: "work", cfg, messageThreadId: 42 });
  });

  it("types in a Discord channel given bare or as a channel target", async () => {
    const { runtime, discord } = channelRuntime();

    await resolveChannelTypingPulse({ runtime, cfg, channel: "discord", to: "1122334455" })?.();
    await resolveChannelTypingPulse({ runtime, cfg, channel: "discord", to: "channel:5566778899" })?.();

    expect(discord.mock.calls).toEqual([
      ["1122334455", { cfg }],
      ["5566778899", { cfg }],
    ]);
  });

  it("has nothing for a Discord user target, which names no channel to type in", () => {
    const { runtime } = channelRuntime();

    expect(resolveChannelTypingPulse({ runtime, cfg, channel: "discord", to: "user:1122334455" })).toBeUndefined();
  });

  it("has nothing for Slack: a bot types there only as an assistant thread's status", () => {
    const { runtime, telegram, discord } = channelRuntime();

    expect(resolveChannelTypingPulse({ runtime, cfg, channel: "slack", to: "C0123456" })).toBeUndefined();
    expect(telegram).not.toHaveBeenCalled();
    expect(discord).not.toHaveBeenCalled();
  });
});
