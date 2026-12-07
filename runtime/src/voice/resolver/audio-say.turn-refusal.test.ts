/**
 * audio_say in a turn its voice accounts are refused for (T-1207, Done Gate row 3): its own code, never
 * `provider_not_connected`, and the seam's sentence worded for the turn, which tells an outsider the reason only. The
 * providers refused go to the operator's log only (`operatorNote`).
 */

import { describe, expect, it } from "vitest";
import { accountUseRefusalSentence } from "../../canon/account-use.js";
import type { VoiceConnectionStatus } from "../connection.js";
import { type AudioSayDeps, audioSayConnectionRefusalCode, resolveAudioSay } from "./audio-say.js";

const refusedFor =
  (reason: "not-for-others" | "not-for-unattended") =>
  (provider: string): VoiceConnectionStatus => ({
    provider,
    connected: false,
    reason,
    message: accountUseRefusalSentence(
      reason === "not-for-others" ? "not_for_others" : "not_for_unattended",
      `${provider} (main)`,
      { outside: true },
    ),
  });

const deps = (status: AudioSayDeps["status"]): AudioSayDeps => ({
  agentVoice: undefined,
  connected: [],
  status,
  speechOrder: () => {
    throw new Error("no list is read when no voice can serve");
  },
  turnedOff: () => false,
  turnedOffMessage: (provider) => `${provider} is turned off`,
});

const NAMES = /elevenlabs|openai|\(main\)|turn it on|account window|key/i;

describe("audio_say refused for the turn", () => {
  it("tells an outside turn the seam's reason, naming no account, and keeps the providers for the operator's log", () => {
    const route = resolveAudioSay({ agentId: "main", request: {} }, deps(refusedFor("not-for-others")));
    expect("refusal" in route).toBe(true);
    if (!("refusal" in route)) {
      return;
    }
    expect(route.refusal.code).toBe("provider_refused_for_turn");
    expect(route.refusal.message).toBe("This isn't used for other people's chats.");
    expect(JSON.stringify(route.refusal.details ?? {})).not.toMatch(NAMES);
    expect(JSON.stringify(route.answer.refusal)).not.toMatch(NAMES);
    expect(route.refusal.operatorNote).toBe("elevenlabs: not-for-others, openai: not-for-others");
  });

  it("refuses a provider the call names the same way", () => {
    const route = resolveAudioSay(
      { agentId: "main", request: { provider: "openai" } },
      deps(refusedFor("not-for-others")),
    );
    expect(route).toMatchObject({ refusal: { code: "provider_refused_for_turn" } });
    expect("refusal" in route ? JSON.stringify(route.refusal.details ?? {}) + route.refusal.message : "").not.toMatch(
      NAMES,
    );
  });

  it("gives the unattended reason for an unattended run", () => {
    const route = resolveAudioSay({ agentId: "main", request: {} }, deps(refusedFor("not-for-unattended")));
    expect("refusal" in route ? route.refusal.message : "").toBe("This isn't used for unattended work.");
  });

  it("keeps not connected for a voice that is not connected", () => {
    const route = resolveAudioSay(
      { agentId: "main", request: {} },
      deps((provider) => ({
        provider,
        connected: false,
        reason: "not-connected",
        message: `${provider} is not connected`,
      })),
    );
    expect(route).toMatchObject({ refusal: { code: "provider_not_connected" } });
    expect(audioSayConnectionRefusalCode("not-connected")).toBe("provider_not_connected");
    expect(audioSayConnectionRefusalCode("not-for-others")).toBe("provider_refused_for_turn");
  });
});
