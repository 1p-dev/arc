import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { resolveQueueSettings } from "./settings.js";

const emptyCfg = {} as PlayerOneConfig;

describe("resolveQueueSettings", () => {
  it("defaults webchat to steer (Claude Code-style mid-turn injection)", () => {
    const settings = resolveQueueSettings({ cfg: emptyCfg, channel: "webchat" });
    expect(settings.mode).toBe("steer");
  });

  it("defaults external DIRECT chats to steer (reply routes back to the same DM)", () => {
    for (const channel of ["whatsapp", "slack", "discord", "telegram"]) {
      expect(resolveQueueSettings({ cfg: emptyCfg, channel }).mode).toBe("steer");
    }
  });

  it("defaults external GROUP/channel chats to collect (ambiguous reply routing)", () => {
    for (const channel of ["whatsapp", "slack", "telegram"]) {
      for (const chatType of ["group", "channel"]) {
        expect(
          resolveQueueSettings({
            cfg: emptyCfg,
            channel,
            sessionEntry: { chatType } as never,
          }).mode,
        ).toBe("collect");
      }
    }
  });

  it("holds (collect) when the origin channel is unknown", () => {
    expect(resolveQueueSettings({ cfg: emptyCfg, channel: undefined }).mode).toBe("collect");
  });

  it("global messages.queue.mode overrides the webchat default", () => {
    const cfg = { messages: { queue: { mode: "collect" } } } as PlayerOneConfig;
    expect(resolveQueueSettings({ cfg, channel: "webchat" }).mode).toBe("collect");
  });

  it("per-channel byChannel overrides the channel default (both directions)", () => {
    const cfg = {
      messages: { queue: { byChannel: { telegram: "collect", slack: "steer" } } },
    } as PlayerOneConfig;
    // telegram DM would default to steer; byChannel forces it back to collect.
    expect(resolveQueueSettings({ cfg, channel: "telegram" }).mode).toBe("collect");
    // a slack group would default to collect; byChannel opts it into steer.
    expect(
      resolveQueueSettings({
        cfg,
        channel: "slack",
        sessionEntry: { chatType: "group" } as never,
      }).mode,
    ).toBe("steer");
  });

  it("session entry queueMode overrides channel config", () => {
    const cfg = {
      messages: { queue: { byChannel: { telegram: "followup" } } },
    } as PlayerOneConfig;
    const settings = resolveQueueSettings({
      cfg,
      channel: "telegram",
      sessionEntry: { queueMode: "collect" } as never,
    });
    expect(settings.mode).toBe("collect");
  });

  it("inline directive mode wins over everything", () => {
    const cfg = { messages: { queue: { mode: "collect" } } } as PlayerOneConfig;
    const settings = resolveQueueSettings({
      cfg,
      channel: "telegram",
      sessionEntry: { queueMode: "followup" } as never,
      inlineMode: "steer",
    });
    expect(settings.mode).toBe("steer");
  });
});
