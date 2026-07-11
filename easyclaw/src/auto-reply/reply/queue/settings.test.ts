import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../../config/config.js";
import { resolveQueueSettings } from "./settings.js";

const emptyCfg = {} as OpenClawConfig;

describe("resolveQueueSettings", () => {
  it("defaults webchat to steer (Claude Code-style mid-turn injection)", () => {
    const settings = resolveQueueSettings({ cfg: emptyCfg, channel: "webchat" });
    expect(settings.mode).toBe("steer");
  });

  it("defaults external channels to collect (steer stays opt-in there)", () => {
    for (const channel of ["whatsapp", "slack", "discord", "telegram", undefined]) {
      expect(resolveQueueSettings({ cfg: emptyCfg, channel }).mode).toBe("collect");
    }
  });

  it("global messages.queue.mode overrides the webchat default", () => {
    const cfg = { messages: { queue: { mode: "collect" } } } as OpenClawConfig;
    expect(resolveQueueSettings({ cfg, channel: "webchat" }).mode).toBe("collect");
  });

  it("per-channel byChannel opts an external channel into steer", () => {
    const cfg = {
      messages: { queue: { byChannel: { telegram: "steer" } } },
    } as OpenClawConfig;
    expect(resolveQueueSettings({ cfg, channel: "telegram" }).mode).toBe("steer");
    expect(resolveQueueSettings({ cfg, channel: "slack" }).mode).toBe("collect");
  });

  it("session entry queueMode overrides channel config", () => {
    const cfg = {
      messages: { queue: { byChannel: { telegram: "followup" } } },
    } as OpenClawConfig;
    const settings = resolveQueueSettings({
      cfg,
      channel: "telegram",
      sessionEntry: { queueMode: "collect" } as never,
    });
    expect(settings.mode).toBe("collect");
  });

  it("inline directive mode wins over everything", () => {
    const cfg = { messages: { queue: { mode: "collect" } } } as OpenClawConfig;
    const settings = resolveQueueSettings({
      cfg,
      channel: "telegram",
      sessionEntry: { queueMode: "followup" } as never,
      inlineMode: "steer",
    });
    expect(settings.mode).toBe("steer");
  });
});
