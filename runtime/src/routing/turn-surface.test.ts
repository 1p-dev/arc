import { describe, expect, it } from "vitest";
import { resolveTurnSurface } from "./turn-surface.js";

const WEB_CHAT = "agent:main:aa:5d0c2c1e-3b0f-4d55-9a4e-2f1c0a7e9b11";
const TELEGRAM_CHAT = "agent:main:telegram:direct:123456789";
const TEAMMATE_HELPER = "agent:coder:subagent:a2a-0f2b6c1d-8e4a-4f7b-9c3d-5a6e7b8c9d0e";
const JOB_WORKER = "agent:general:subagent:job-9d6100cf-a1b2-c3d4";

const WEB_SURFACE = { promptSource: "webchat", chatSource: "webchat" } as const;

describe("the surface a turn is read on", () => {
  it("is the web chat for a web chat's own turns", () => {
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT, messageProvider: "webchat" })).toEqual({
      promptSource: "webchat",
      gatewayChannel: "webchat",
      chatSource: "webchat",
    });
    // A timer or a notice names no channel; the chat's own surface decides.
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT })).toEqual(WEB_SURFACE);
  });

  it("follows each turn of a Telegram chat continued in the web: web turns read as web chat, Telegram turns as Telegram", () => {
    expect(
      resolveTurnSurface({
        sessionKey: TELEGRAM_CHAT,
        messageProvider: "webchat",
        inputProvenanceKind: "external_user",
      }),
    ).toEqual({ promptSource: "webchat", gatewayChannel: "webchat", chatSource: "channel" });
    expect(
      resolveTurnSurface({ sessionKey: TELEGRAM_CHAT, channelId: "telegram", inputProvenanceKind: "external_user" }),
    ).toEqual({ promptSource: "channel", gatewayChannel: "telegram", chatSource: "channel" });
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
        resolveTurnSurface({
          sessionKey,
          channelId: "webchat",
          messageProvider: "webchat",
          inputProvenanceKind: kind,
          personHasWritten: () => false,
        }),
        `${sessionKey} ${kind}`,
      ).toEqual({ promptSource: "subagent", chatSource: "subagent" });
    }
  });

  it("reads a person typing into a helper's chat from the web as a web chat turn", () => {
    expect(
      resolveTurnSurface({
        sessionKey: TEAMMATE_HELPER,
        messageProvider: "webchat",
        inputProvenanceKind: "external_user",
        personHasWritten: () => false,
      }),
    ).toEqual(WEB_SURFACE);
  });

  // Review of 2026-11-11: a helper's chat a person talks in read as web chat on
  // their turns and as nobody's on the relayed and system turns between them,
  // so its cached final block changed back and forth on every turn.
  it("keeps a helper's chat on the web chat once a person has written in it, whatever each later turn carries", () => {
    const asked: string[] = [];
    const personHasWritten = (sessionKey: string) => {
      asked.push(sessionKey);
      return true;
    };
    for (const [kind, channel] of [
      ["external_user", "webchat"],
      ["inter_session", "webchat"],
      ["internal_system", undefined],
      // A relay from a session a Telegram turn started carries Telegram along.
      ["inter_session", "telegram"],
    ] as const) {
      expect(
        resolveTurnSurface({
          sessionKey: TEAMMATE_HELPER,
          channelId: channel,
          inputProvenanceKind: kind,
          personHasWritten,
        }),
        `${kind} ${channel}`,
      ).toEqual(WEB_SURFACE);
    }
    // A person's own turn needs no lookup; the others ask once each.
    expect(asked).toEqual([TEAMMATE_HELPER, TEAMMATE_HELPER, TEAMMATE_HELPER]);
  });

  it("reads a main chat turn that names no channel as the web chat, and a turn on a real channel as that channel", () => {
    for (const sessionKey of ["agent:main:main", "agent:assistant:main"]) {
      const turn = (extra: { channelId?: string; messageProvider?: string }) =>
        resolveTurnSurface({ sessionKey, defaultAgentId: "assistant", ...extra });
      // A timer, a notice or a relayed result names no channel.
      expect(turn({}), sessionKey).toEqual(WEB_SURFACE);
      expect(turn({ messageProvider: "webchat" }), sessionKey).toEqual({ ...WEB_SURFACE, gatewayChannel: "webchat" });
      expect(turn({ channelId: "telegram" }), sessionKey).toEqual({
        promptSource: "channel",
        gatewayChannel: "telegram",
        chatSource: "webchat",
      });
      expect(turn({ messageProvider: "voice-call" }), sessionKey).toEqual({
        promptSource: "voice",
        gatewayChannel: "voice-call",
        chatSource: "webchat",
      });
    }
    // Another agent's main chat is not the main chat.
    expect(resolveTurnSurface({ sessionKey: "agent:coder:main", defaultAgentId: "assistant" }).promptSource).toBe(
      "channel",
    );
    // The configured main key names it.
    expect(resolveTurnSurface({ sessionKey: "agent:main:primary", mainKey: "primary" })).toEqual(WEB_SURFACE);
  });

  it("reads a live call's turn as voice", () => {
    expect(resolveTurnSurface({ sessionKey: WEB_CHAT, messageProvider: "voice-call" }).promptSource).toBe("voice");
  });
});
