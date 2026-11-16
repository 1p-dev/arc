/**
 * The level that chooses a live call's providers, in the order the call reads
 * them: the call mode, the request, the agent's own setting, the started call
 * (a reconnect), then the inferred provider for each direction (the agent's
 * own voice the catalogue can place, else Speech's order, for speaking; the
 * agent's "listens with", else Listening on calls, for listening). The call's
 * log line and the `voice` read say these levels, so they are pinned here.
 */
import { describe, expect, it } from "vitest";
import {
  chooseCallProviders,
  inferVoiceProvider,
  inferVoiceProviderBy,
  type InferredVoiceProvider,
} from "./call-providers.js";

const fromList: InferredVoiceProvider = { provider: "openai", automatic: true, decidedBy: "list" };
const listensFromList = { provider: "elevenlabs", decidedBy: "list" } as const;
const listensWithNothing = { provider: undefined, decidedBy: "list" } as const;

describe("a call's providers and the level that chose them", () => {
  it("runs both directions on OpenAI for Fast voice, whatever else names one", () => {
    expect(
      chooseCallProviders({
        realtime: "fast-voice",
        request: { ttsProvider: "elevenlabs" },
        agentVoice: { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" },
        inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
        listening: listensFromList,
      }),
    ).toEqual({
      tts: { provider: "openai", decidedBy: "fast-voice" },
      stt: { provider: "openai", decidedBy: "fast-voice" },
    });
  });

  it("runs both directions on the realtime row's provider when it is another's", () => {
    expect(
      chooseCallProviders({
        realtime: "fast-voice",
        realtimeProvider: "xai",
        request: {},
        agentVoice: { ttsProvider: "xai" },
        inferred: { provider: "xai", automatic: false, decidedBy: "agent" },
        listening: listensFromList,
      }),
    ).toEqual({
      tts: { provider: "xai", decidedBy: "fast-voice" },
      stt: { provider: "xai", decidedBy: "fast-voice" },
    });
  });

  it("takes the request's provider over the agent's own voice", () => {
    const { tts, stt } = chooseCallProviders({
      request: { ttsProvider: "OpenAI" },
      agentVoice: { ttsProvider: "elevenlabs" },
      inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
      listening: listensFromList,
    });
    expect(tts).toEqual({ provider: "openai", decidedBy: "request" });
    // Listening no longer follows speaking: with nothing of its own named, Listening on calls decides it.
    expect(stt).toEqual({ provider: "elevenlabs", decidedBy: "list" });
  });

  it("takes the agent's own voice over the list, which is how Isla outranked Microsoft first on Speech", () => {
    const { tts, stt } = chooseCallProviders({
      request: {},
      agentVoice: { ttsProvider: "elevenlabs", sttProvider: "elevenlabs" },
      inferred: { provider: "elevenlabs", automatic: false, decidedBy: "agent" },
      listening: { provider: "elevenlabs", decidedBy: "agent" },
    });
    expect(tts).toEqual({ provider: "elevenlabs", decidedBy: "agent" });
    expect(stt).toEqual({ provider: "elevenlabs", decidedBy: "agent" });
  });

  it("keeps a reconnect on the providers its call started on", () => {
    expect(
      chooseCallProviders({
        request: {},
        agentVoice: null,
        call: { ttsProvider: "elevenlabs", sttProvider: "openai" },
        inferred: fromList,
        listening: listensFromList,
      }),
    ).toEqual({
      tts: { provider: "elevenlabs", decidedBy: "call" },
      stt: { provider: "openai", decidedBy: "call" },
    });
  });

  it("says the list chose it for an agent with no voice of its own, and names nothing when nothing can", () => {
    expect(
      chooseCallProviders({ request: {}, agentVoice: {}, inferred: fromList, listening: listensFromList }),
    ).toEqual({
      tts: { provider: "openai", decidedBy: "list" },
      stt: { provider: "elevenlabs", decidedBy: "list" },
    });
    const none = chooseCallProviders({
      request: {},
      agentVoice: {},
      inferred: { provider: undefined, automatic: false, decidedBy: "list" },
      listening: listensWithNothing,
    });
    expect(none.tts.provider).toBe("");
    expect(none.stt.provider).toBe("");
  });

  // mai roll 95: a list row the call cannot speak on with no voice named is passed by for the next that can.
  it("passes by a row it cannot speak on with no voice named, and keeps the first when none can", () => {
    const order = {
      candidates: [
        { key: "elevenlabs", provider: "elevenlabs", tier: 0 },
        { key: "openai", provider: "openai", tier: 0 },
      ],
      routable: [],
      notRoutable: [],
      passedOver: [],
    } as never;
    const read = { ownVoice: () => false, order: () => order };
    expect(
      inferVoiceProviderBy(null, ["elevenlabs", "openai"], {
        ...read,
        canSpeak: (provider) => provider !== "elevenlabs",
      }).provider,
    ).toBe("openai");
    expect(inferVoiceProviderBy(null, ["elevenlabs", "openai"], { ...read, canSpeak: () => false }).provider).toBe(
      "elevenlabs",
    );
  });

  it("infers the agent's own voice from a stored provider before any list is read", () => {
    expect(inferVoiceProvider({ ttsProvider: " ElevenLabs " }, ["openai"])).toEqual({
      provider: "elevenlabs",
      automatic: false,
      decidedBy: "agent",
    });
    // A speech pin the catalogue cannot place is still the agent's own: it is never moved onto the list.
    expect(inferVoiceProvider({ ttsModel: "a-model-no-one-lists" }, ["openai"])).toEqual({
      provider: "openai",
      automatic: false,
      decidedBy: "agent",
    });
  });
});
