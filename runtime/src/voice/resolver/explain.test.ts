/**
 * What an agent will use for each voice function, and the level that decided
 * each (the voice resolver's explain: the Voice Models tabs, the agent's voice
 * page and the `models` tool's `voice` read). Frank, 2026-11-16: the agent
 * `main` had its own ElevenLabs voice, which outranked Microsoft first on
 * Speech for calls and replies alike, and nothing said so.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import type { RecordingTranscriberDeps } from "../../media-understanding/recording-transcriber.js";
import type { SpeechProviderPlugin } from "../../plugins/types.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";
import type { SpeechOrder } from "./speech.js";

vi.mock("../live-voice-kind.js", () => ({
  liveVoiceKindOrder: () => ({ candidates: [], passedOver: [] }),
  chooseLiveVoiceProvider: () => "openai",
  liveVoiceRowAllowed: () => false,
  liveVoiceOfferedOnly: () => false,
  liveVoiceTurnedOff: () => false,
}));

const { explainAgentVoice } = await import("./explain.js");
const { HOUSE_SPEECH_VOICES } = await import("../../canon/voice-speech-models.js");

const emptyOrder: KindOrder = {
  routable: [],
  notRoutable: [],
  off: [],
  customised: false,
  candidates: [],
  passedOver: [],
};

function speaker(id: string, telephony: boolean): SpeechProviderPlugin {
  return {
    id,
    label: id,
    ...(id === "microsoft" ? {} : { connection: id }),
    ...(telephony ? { synthesizeTelephony: async () => ({}) } : {}),
  } as unknown as SpeechProviderPlugin;
}

/** The Spoken replies list: Microsoft first, as Frank placed it, then ElevenLabs and OpenAI. */
const speechOrder = (): SpeechOrder => ({
  order: emptyOrder,
  providers: [speaker("microsoft", false), speaker("elevenlabs", true), speaker("openai", true)],
  candidates: ["microsoft", "elevenlabs", "openai"],
});

const noTranscribers: RecordingTranscriberDeps = {
  mediaProviders: () => [],
  managedProviders: () => [],
  blockOf: () => undefined,
  providerOrder: () => [],
  stored: () => ({ routable: [], notRoutable: [] }),
  ignored: () => new Set(),
  authStore: { version: 1, profiles: {} },
};

const deps = {
  cfg: {},
  connected: ["elevenlabs", "openai"],
  status: (provider: string) => ({ provider, connected: true as const, liveCalls: true as const }),
  speechOrder,
  supports: () => false,
  transcriberDeps: noTranscribers,
};

beforeEach(async () => {
  await placeKindRows({});
});

describe("an agent's voice explained", () => {
  it("names the agent's own voice as deciding its calls and its spoken replies", () => {
    const route = explainAgentVoice("main", {
      ...deps,
      agentVoice: { ttsProvider: "elevenlabs", ttsVoiceId: "h8eW5xfRUGVJrZhAFxqK", sttProvider: "elevenlabs" },
    });
    expect(route.ownVoice).toBe(true);
    expect(route.call).toMatchObject({
      decidedBy: "agent",
      speaksWith: { provider: "elevenlabs", voice: "h8eW5xfRUGVJrZhAFxqK", decidedBy: "agent" },
      listensWith: { provider: "elevenlabs", decidedBy: "agent" },
    });
    expect(route.call.speaksWith.model).toBeTruthy();
    expect(route.call.listensWith.model).toBeTruthy();
    expect(route.call.realtime).toBeUndefined();
    // A spoken reply speaks on the agent's provider in its own voice (Frank, 2026-11-16: an agent's voice is its own
    // identity), as its calls and audio_say do.
    expect(route.speech).toMatchObject({ decidedBy: "agent", provider: "elevenlabs", voice: "h8eW5xfRUGVJrZhAFxqK" });
    // audio_say renders on the agent's provider in its own voice.
    expect(route.answers["audio-say"].steps[0]).toMatchObject({
      provider: "elevenlabs",
      voice: "h8eW5xfRUGVJrZhAFxqK",
      decidedBy: "agent",
      fixed: true,
    });
  });

  // mai, roll 92: a voice whose provider has no speech here was named as the voice replies speak with.
  it("says a spoken reply cannot speak when the agent's voice is on a provider with no speech here", () => {
    const route = explainAgentVoice("pip", {
      ...deps,
      agentVoice: { ttsProvider: "acme", ttsVoiceId: "v1" },
      cannotSpeak: (provider) => (provider === "acme" ? "Acme has no speech on this instance." : undefined),
    });
    expect(route.answers["spoken-reply"]).toMatchObject({
      refusal: { code: "provider_cannot_speak", message: "Acme has no speech on this instance." },
      steps: [{ provider: "acme", decidedBy: "agent" }],
    });
  });

  it("names the lists for an agent that follows them: Live calls for calls, Speech for replies", () => {
    const route = explainAgentVoice("general", { ...deps, agentVoice: { ttsSpeed: 1.1 } });
    expect(route.ownVoice).toBe(false);
    expect(route.call).toMatchObject({
      decidedBy: "list",
      speaksWith: { provider: "openai", decidedBy: "list" },
      listensWith: { provider: "openai", decidedBy: "list" },
    });
    // With no voice named, a call speaks with its provider's default voice, and the answer names it (mai roll 95).
    expect(route.call.speaksWith.voice).toBe(HOUSE_SPEECH_VOICES.openai);
    expect(route.speech).toMatchObject({ decidedBy: "list", provider: "microsoft" });
    // The list's own answer fails over; a call's is fixed when it starts.
    expect(route.answers["spoken-reply"].steps[0]).toMatchObject({ fixed: false });
    expect(route.answers["spoken-reply"].steps[0]?.candidates.map((entry) => entry.provider)).toEqual([
      "microsoft",
      "elevenlabs",
      "openai",
    ]);
    expect(route.answers.call.steps.every((step) => step.fixed)).toBe(true);
  });

  it("says audio_say and the phone plugin pass Microsoft by, and why", () => {
    const route = explainAgentVoice("general", { ...deps, agentVoice: null });
    const clip = route.answers["audio-say"].steps[0];
    expect(clip).toMatchObject({ provider: "elevenlabs", decidedBy: "list" });
    expect(clip?.passedBy).toContainEqual({ key: "microsoft", why: "audio_say renders on OpenAI or ElevenLabs only" });
    const phone = route.answers["phone-speech"].steps[0];
    expect(phone).toMatchObject({ provider: "elevenlabs", decidedBy: "list" });
    expect(phone?.passedBy).toContainEqual({ key: "microsoft", why: "it cannot speak in a telephone format" });
    expect(route.answers.narration.fn).toBe("narration");
  });

  it("names Fast voice as deciding the call while OpenAI is connected, and leaves spoken replies to their own level", () => {
    const route = explainAgentVoice("general", {
      ...deps,
      agentVoice: { realtimeMode: true, ttsProvider: "openai", ttsVoiceId: "marin" },
    });
    expect(route.call).toMatchObject({
      decidedBy: "call-mode",
      speaksWith: { provider: "openai", decidedBy: "call-mode" },
      realtime: { provider: "openai" },
    });
    expect(route.call.realtime?.voice).toBeTruthy();
    // Both directions are the one speech-to-speech model, as the Calls tab shows it (dev host roll 99).
    expect(route.call.listensWith).toMatchObject({
      provider: "openai",
      model: route.call.realtime?.model,
      decidedBy: "call-mode",
    });
    expect(route.call.speaksWith.model).toBe(route.call.realtime?.model);
    expect(route.answers.call.mode).toBe("realtime");
    expect(route.answers.call.steps[0]).toMatchObject({ step: "conversing", decidedBy: "call-mode" });
    expect(route.speech).toMatchObject({ decidedBy: "agent", provider: "openai" });

    const offline = explainAgentVoice("general", {
      ...deps,
      connected: ["elevenlabs"],
      agentVoice: { realtimeMode: true },
    });
    expect(offline.call.decidedBy).toBe("list");
    expect(offline.call.realtime).toBeUndefined();
    expect(offline.answers.call.mode).toBe("chained");
  });

  it("names the agent's Realtime with as deciding a realtime call, and says when the provider it names cannot serve", () => {
    const named = explainAgentVoice("general", {
      ...deps,
      agentVoice: { callMode: "realtime", realtimeProvider: "openai", realtimeVoice: "cedar" },
    });
    expect(named.call).toMatchObject({ decidedBy: "agent", realtime: { provider: "openai", voice: "cedar" } });
    expect(named.answers.call.steps[0]).toMatchObject({ step: "conversing", decidedBy: "agent", passedBy: [] });

    // A voice service that does not announce xAI's realtime calls cannot run them: Default decides, and says why.
    const passed = explainAgentVoice("general", {
      ...deps,
      agentVoice: { callMode: "realtime", realtimeProvider: "xai" },
    });
    expect(passed.call).toMatchObject({ decidedBy: "call-mode", realtime: { provider: "openai" } });
    expect(passed.answers.call.steps[0]?.passedBy).toEqual([
      { key: "xai", why: "the voice service does not run its realtime calls" },
    ]);
  });

  it("answers voice notes from the Transcription list alone, whatever the machine has", () => {
    const listed = explainAgentVoice("general", { ...deps, agentVoice: null });
    expect(listed.answers.transcription.steps[0]?.decidedBy).toBe("list");
    expect(listed.answers.transcription.refusal?.code).toBe("no_transcriber");
  });

  it("still names an agent whose own speech provider is turned off as deciding, with the refusal", async () => {
    const { setModelSwitch } = await import("../../agents/routing/store.js");
    setModelSwitch("spoken-replies", "elevenlabs", "off");
    const route = explainAgentVoice("main", { ...deps, agentVoice: { ttsProvider: "elevenlabs" } });
    expect(route.speech).toMatchObject({ decidedBy: "agent", provider: "elevenlabs" });
    expect(route.answers["spoken-reply"].refusal?.code).toBe("provider_turned_off");
  });
});
