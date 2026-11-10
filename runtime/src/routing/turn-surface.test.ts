import { describe, expect, it } from "vitest";
import { resolveTurnSurface } from "./turn-surface.js";

const WEB_CHAT = "agent:main:aa:5d0c2c1e-3b0f-4d55-9a4e-2f1c0a7e9b11";
const TELEGRAM_CHAT = "agent:main:telegram:direct:123456789";
const TEAMMATE_HELPER = "agent:coder:subagent:a2a-0f2b6c1d-8e4a-4f7b-9c3d-5a6e7b8c9d0e";
const JOB_WORKER = "agent:general:subagent:job-9d6100cf-a1b2-c3d4";

describe("the surface a turn is read on", () => {
  it("is the web chat for a web chat's own turns", () => {
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT, messageProvider: "webchat" })).toEqual({
      promptSource: "webchat",
      gatewayChannel: "webchat",
    });
    // A timer or a notice names no channel; the chat's key decides.
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT }).promptSource).toBe("webchat");
  });

  it("follows each turn of a Telegram chat continued in the web: web turns read as web chat, Telegram turns as Telegram", () => {
    expect(
      resolveTurnSurface({
        sessionKey: TELEGRAM_CHAT,
        messageProvider: "webchat",
        inputProvenanceKind: "external_user",
      }),
    ).toEqual({ promptSource: "webchat", gatewayChannel: "webchat" });
    expect(
      resolveTurnSurface({ sessionKey: TELEGRAM_CHAT, channelId: "telegram", inputProvenanceKind: "external_user" }),
    ).toEqual({ promptSource: "channel", gatewayChannel: "telegram" });
  });

  it("gives a helper's relayed turn no channel, though the relay carries the sender's web chat", () => {
    // Measured on mai, 2026-11-10: teammate- and job-started sessions read as
    // web chat because the sender's channel rode along with the relay.
    for (const [sessionKey, kind] of [
      [TEAMMATE_HELPER, "inter_session"],
      [JOB_WORKER, "inter_session"],
      [TEAMMATE_HELPER, "internal_system"],
      [JOB_WORKER, undefined],
    ] as const) {
      expect(
        resolveTurnSurface({ sessionKey, channelId: "webchat", messageProvider: "webchat", inputProvenanceKind: kind }),
        `${sessionKey} ${kind}`,
      ).toEqual({ promptSource: "subagent" });
    }
  });

  it("reads a person typing into a helper's chat from the web as a web chat turn", () => {
    expect(
      resolveTurnSurface({
        sessionKey: TEAMMATE_HELPER,
        messageProvider: "webchat",
        inputProvenanceKind: "external_user",
      }),
    ).toEqual({ promptSource: "webchat", gatewayChannel: "webchat" });
  });

  it("reads a live call's turn as voice", () => {
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT, messageProvider: "voice-call" }).promptSource).toBe("voice");
  });
});
