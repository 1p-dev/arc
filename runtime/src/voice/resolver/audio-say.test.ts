import { describe, expect, it } from "vitest";
import { type AudioSayDeps, resolveAudioSay } from "./audio-say.js";

// The one-call gate's answer reaches audio_say through the resolver's heldRefusal seam, as it reaches spoken replies
// (speech.ts): only for a provider the call names, after the resolver's own connection, support and turned-off
// checks (agents/one-call-model.ts; Frank, 2026-11-16).

const deps = (overrides: Partial<AudioSayDeps> = {}): AudioSayDeps => ({
  agentVoice: undefined,
  connected: ["openai", "elevenlabs"],
  status: (provider) => ({ provider, connected: true, liveCalls: true }),
  speechOrder: () => {
    throw new Error("a named provider never reads the list");
  },
  turnedOff: () => false,
  turnedOffMessage: (provider) => `${provider} is turned off`,
  ...overrides,
});

describe("audio_say and the one-call gate's seam", () => {
  it("refuses a provider the call names with the gate's words, and speaks on it when the gate lets it go", () => {
    const refused = resolveAudioSay(
      { agentId: "main", request: { provider: "ElevenLabs" } },
      deps({
        heldRefusal: (provider) => (provider === "elevenlabs" ? "elevenlabs waits for the operator's OK" : undefined),
      }),
    );
    expect(refused).toMatchObject({
      refusal: {
        code: "needs_ok",
        message: "elevenlabs waits for the operator's OK",
        details: { provider: "elevenlabs" },
      },
    });
    const goes = resolveAudioSay(
      { agentId: "main", request: { provider: "openai" } },
      deps({ heldRefusal: () => undefined }),
    );
    expect(goes).toMatchObject({ candidates: ["openai"] });
  });

  it("keeps the resolver's own refusals first: a provider turned off is refused as turned off", () => {
    const off = resolveAudioSay(
      { agentId: "main", request: { provider: "openai" } },
      deps({ turnedOff: () => true, heldRefusal: () => "never asked" }),
    );
    expect(off).toMatchObject({ refusal: { code: "provider_turned_off" } });
  });
});
