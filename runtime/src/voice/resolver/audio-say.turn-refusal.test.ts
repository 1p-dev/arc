/**
 * audio_say in a turn its voice accounts are refused for (T-1207, Done Gate row 3): its own code, never
 * `provider_not_connected`, and a sentence that gives the reason without naming an account, provider or key, since
 * the reader may be the outsider. The accounts go to the operator's log only (`operatorNote`).
 */

import { describe, expect, it } from "vitest";
import type { VoiceConnectionStatus } from "../connection.js";
import { type AudioSayDeps, audioSayConnectionRefusal, resolveAudioSay } from "./audio-say.js";

const refusedFor =
  (reason: "not-for-others" | "not-for-unattended") =>
  (provider: string): VoiceConnectionStatus => ({
    provider,
    connected: false,
    reason,
    message: `${provider} (main) is not used for ${reason === "not-for-others" ? "other people's" : "unattended"} work. Turn it on in its account window.`,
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

const NAMES = /elevenlabs|openai|\(main\)|account window|key/i;

describe("audio_say refused for the turn", () => {
  it("tells an outside turn the real reason, naming no account, and keeps the accounts for the operator's log", () => {
    const route = resolveAudioSay({ agentId: "main", request: {} }, deps(refusedFor("not-for-others")));
    expect("refusal" in route).toBe(true);
    if (!("refusal" in route)) {
      return;
    }
    expect(route.refusal.code).toBe("provider_refused_for_turn");
    expect(route.refusal.message).toContain("not used for other people's chats");
    expect(route.refusal.message).not.toMatch(NAMES);
    expect(JSON.stringify(route.refusal.details ?? {})).not.toMatch(NAMES);
    expect(JSON.stringify(route.answer.refusal)).not.toMatch(NAMES);
    expect(route.refusal.operatorNote).toContain("elevenlabs (main)");
    expect(route.refusal.operatorNote).toContain("openai (main)");
  });

  it("refuses a provider the call names the same way", () => {
    const route = resolveAudioSay(
      { agentId: "main", request: { provider: "openai" } },
      deps(refusedFor("not-for-others")),
    );
    expect(route).toMatchObject({ refusal: { code: "provider_refused_for_turn" } });
    expect("refusal" in route ? route.refusal.message : "").not.toMatch(NAMES);
  });

  it("says unattended work for an unattended run", () => {
    const route = resolveAudioSay({ agentId: "main", request: {} }, deps(refusedFor("not-for-unattended")));
    expect("refusal" in route ? route.refusal.message : "").toContain("not used for unattended work");
  });

  it("keeps not connected for a voice that is not connected", () => {
    const route = resolveAudioSay(
      { agentId: "main", request: {} },
      deps((provider) => ({ provider, connected: false, reason: "not-connected", message: `${provider} is not connected` })),
    );
    expect(route).toMatchObject({ refusal: { code: "provider_not_connected" } });
    expect(audioSayConnectionRefusal("not-connected", "x is not connected")).toEqual({
      code: "provider_not_connected",
      message: "x is not connected",
      forTurn: false,
    });
  });
});
