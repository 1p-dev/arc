/**
 * The level that chooses a live call's providers, in the order the call reads
 * them: Fast voice, the request, the agent's own voice, the started call (a
 * reconnect), then the inferred provider (the agent's own voice the catalogue
 * can place, or the Live calls list). The call's log line and the `voice` read
 * say these levels, so they are pinned here.
 */
import { describe, expect, it } from "vitest";
import { chooseCallProviders, inferVoiceProvider, type InferredVoiceProvider } from "./call-voice-route.js";

const fromList: InferredVoiceProvider = { provider: "openai", automatic: true, decidedBy: "list" };

describe("a call's providers and the level that chose them", () => {
  it("runs both directions on OpenAI for Fast voice, whatever else names one", () => {
    expect(
      chooseCallProviders({
        fastVoice: true,
        request: { ttsProvider: "elevenlabs" },
        agentVoice: { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" },
        inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
      }),
    ).toEqual({
      tts: { provider: "openai", decidedBy: "fast-voice" },
      stt: { provider: "openai", decidedBy: "fast-voice" },
    });
  });

  it("takes the request's provider over the agent's own voice", () => {
    const { tts, stt } = chooseCallProviders({
      fastVoice: false,
      request: { ttsProvider: "OpenAI" },
      agentVoice: { ttsProvider: "elevenlabs" },
      inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
    });
    expect(tts).toEqual({ provider: "openai", decidedBy: "request" });
    // Listening names nothing of its own, so it follows the speaking provider and its level.
    expect(stt).toEqual({ provider: "openai", decidedBy: "request" });
  });

  it("takes the agent's own voice over the list, which is how Isla outranked Microsoft first on Speech", () => {
    const { tts, stt } = chooseCallProviders({
      fastVoice: false,
      request: {},
      agentVoice: { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" },
      inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
    });
    expect(tts).toEqual({ provider: "elevenlabs", decidedBy: "agent" });
    expect(stt).toEqual({ provider: "elevenlabs", decidedBy: "agent" });
  });

  it("keeps a reconnect on the providers its call started on", () => {
    expect(
      chooseCallProviders({
        fastVoice: false,
        request: {},
        agentVoice: null,
        call: { ttsProvider: "elevenlabs", sttProvider: "openai" },
        inferred: fromList,
      }),
    ).toEqual({
      tts: { provider: "elevenlabs", decidedBy: "call" },
      stt: { provider: "openai", decidedBy: "call" },
    });
  });

  it("says the list chose it for an agent with no voice of its own, and names nothing when nothing can", () => {
    expect(chooseCallProviders({ fastVoice: false, request: {}, agentVoice: {}, inferred: fromList })).toEqual({
      tts: { provider: "openai", decidedBy: "list" },
      stt: { provider: "openai", decidedBy: "list" },
    });
    const none = chooseCallProviders({
      fastVoice: false,
      request: {},
      agentVoice: {},
      inferred: { provider: undefined, automatic: false, decidedBy: "list" },
    });
    expect(none.tts.provider).toBe("");
    expect(none.stt.provider).toBe("");
  });

  it("infers the agent's own voice from a stored provider before any list is read", () => {
    expect(inferVoiceProvider({ ttsProvider: " ElevenLabs " }, ["openai"])).toEqual({
      provider: "elevenlabs",
      automatic: false,
      decidedBy: "agent",
    });
    // A pin the catalogue cannot place is still the agent's own: it is never moved onto the list.
    expect(inferVoiceProvider({ sttModel: "a-model-no-one-lists" }, ["openai"])).toEqual({
      provider: "openai",
      automatic: false,
      decidedBy: "agent",
    });
  });
});
