/**
 * A live call's choices (voice-routing plan, section 03): the level that chose
 * each direction, and the account use it runs on. Frank, 2026-11-16: an
 * agent's stored voice and its Fast voice switch are the operator's own choice
 * under the billing consent guard, so they run on their account as named; a
 * provider a list chose by itself (Speech's order for speaking, Listening on
 * calls for listening) runs only on an account allowed for live calls. A
 * refused start still says what it chose.
 */
import { describe, expect, it, vi } from "vitest";

const list = vi.hoisted(() => ({
  provider: "openai" as string | undefined,
  allowed: false,
  off: [] as string[],
  listening: { provider: "openai", model: "", allowed: false } as
    | { provider: string; model: string; allowed: boolean }
    | undefined,
}));
const passedOver = vi.hoisted(() => [
  { row: { key: "elevenlabs", provider: "elevenlabs" }, drop: "provider_unavailable", detail: "not-connected" },
]);

vi.mock("../call-speaking-order.js", () => ({
  callSpeakingKindOrder: () => ({ candidates: [], passedOver }),
}));
vi.mock("../call-listening-kind.js", () => ({
  callListeningKindOrder: () => ({ candidates: [], passedOver: [] }),
  chooseCallListening: () => list.listening,
}));
vi.mock("../live-voice-kind.js", () => ({
  chooseLiveVoiceProvider: () => list.provider,
  liveVoiceRowAllowed: () => list.allowed,
  liveVoiceOfferedOnly: () => false,
  liveVoiceTurnedOff: (provider: string) => list.off.includes(provider),
}));

const speechModels = vi.hoisted(() => ({ none: false }));
vi.mock("../voice-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../voice-models.js")>();
  return {
    ...actual,
    liveCallSpeechModel: (...args: Parameters<typeof actual.liveCallSpeechModel>) =>
      speechModels.none ? {} : actual.liveCallSpeechModel(...args),
  };
});

const { inferredOwnSpeechProvider, resolveCallRoute } = await import("./call.js");
const { HOUSE_SPEECH_VOICES } = await import("../../canon/voice-speech-models.js");
const { installFixtureCatalogue, realCatalogue } = await import("../../../test/helpers/models.js");
const { explainView } = await import("../tool/explain-view.js");

const deps = { cfg: {}, supports: () => false };
const ask = (question: Partial<Parameters<typeof resolveCallRoute>[0]> = {}) =>
  resolveCallRoute(
    { agentId: "main", request: {}, agentVoice: null, connected: ["openai", "elevenlabs"], ...question },
    deps,
  );

describe("a call's choices", () => {
  it("runs the list's choice on an account chosen for live calls, and names what the list passed by", () => {
    list.provider = "openai";
    list.allowed = false;
    const route = ask();
    expect(route.ttsUse).toMatchObject({ kind: "live-voice", automatic: true, onPurpose: false });
    expect(route.sttUse).toMatchObject({ kind: "live-voice", automatic: true, onPurpose: false });
    expect(route.answer).toMatchObject({ fn: "call", mode: "chained" });
    const [listening, speaking] = route.answer.steps;
    expect(listening).toMatchObject({ step: "listening", provider: "openai", decidedBy: "list", fixed: true });
    expect(speaking).toMatchObject({ step: "speaking", provider: "openai", decidedBy: "list", fixed: true });
    expect(speaking?.candidates[0]?.access).toBe("automatic");
    expect(speaking?.passedBy).toEqual([{ key: "elevenlabs", why: "not connected" }]);
    expect(speaking?.model).toBeTruthy();
    expect(listening?.model).toBeTruthy();
    expect(listening?.passedBy).toEqual([]);

    list.allowed = true;
    const allowed = ask();
    expect(allowed.ttsUse).toMatchObject({ automatic: true, allowed: true });
    expect(allowed.answer.steps[1]?.candidates[0]?.access).toBe("allowed");
    // Each direction carries its own list's allow: listening's row was not allowed.
    expect(allowed.sttUse.allowed).toBeUndefined();
    list.allowed = false;
  });

  it("listens from Listening on calls, not on the speaking provider, for an agent whose voice names no listening", () => {
    list.listening = { provider: "elevenlabs", model: "", allowed: false };
    const route = ask({ agentVoice: { ttsProvider: "openai", ttsVoiceId: "marin" } });
    list.listening = { provider: "openai", model: "", allowed: false };
    const [listening, speaking] = route.answer.steps;
    expect(speaking).toMatchObject({ provider: "openai", decidedBy: "agent" });
    expect(listening).toMatchObject({ provider: "elevenlabs", decidedBy: "list" });
    expect(route.ttsUse).toMatchObject({ automatic: false, onPurpose: true });
    expect(route.sttUse).toMatchObject({ kind: "live-voice", automatic: true, onPurpose: false });
  });

  it("keeps the agent's own listening, and a reconnect's, without reading the list", () => {
    list.listening = undefined;
    const own = ask({ agentVoice: { sttProvider: "elevenlabs" } });
    const reconnect = ask({ call: { ttsProvider: "openai", sttProvider: "elevenlabs" } });
    list.listening = { provider: "openai", model: "", allowed: false };
    expect(own.answer.steps[0]).toMatchObject({ provider: "elevenlabs", decidedBy: "agent" });
    // A listening choice alone is no speaking voice: speaking still follows the list.
    expect(own.answer.steps[1]).toMatchObject({ provider: "openai", decidedBy: "list" });
    expect(reconnect.answer.steps[0]).toMatchObject({ provider: "elevenlabs", decidedBy: "call" });
  });

  // mai roll 95: Speech's first call row was ElevenLabs, and a call for an agent with no voice took it with none.
  it("speaks a list's ElevenLabs row with its house voice, and says so in the answer", () => {
    list.provider = "elevenlabs";
    const route = ask({ connected: ["elevenlabs"] });
    list.provider = "openai";
    expect(route.refusal).toBeUndefined();
    expect(route.ttsVoiceId).toBe(HOUSE_SPEECH_VOICES.elevenlabs);
    expect(route.answer.steps[1]).toMatchObject({ provider: "elevenlabs", voice: HOUSE_SPEECH_VOICES.elevenlabs });
  });

  it("runs an agent's stored voice on its account as named: the operator's own choice", () => {
    const route = ask({
      agentVoice: { ttsProvider: "elevenlabs", ttsVoiceId: "voice-isla", sttProvider: "elevenlabs" },
    });
    expect(route.ttsUse).toMatchObject({ automatic: false, onPurpose: true });
    expect(route.sttUse).toMatchObject({ automatic: false, onPurpose: true });
    expect(route.answer.steps[1]).toMatchObject({ provider: "elevenlabs", voice: "voice-isla", decidedBy: "agent" });
    expect(route.answer.steps[1]?.candidates[0]?.access).toBe("named");
    expect(route.answer.steps[1]?.passedBy).toEqual([]);
  });

  it("runs Fast voice on OpenAI as named, conversing on the realtime model in the realtime voice", () => {
    const route = ask({
      agentVoice: { realtimeMode: true, ttsProvider: "elevenlabs" },
      realtime: { model: "gpt-realtime", voice: "marin" },
      request: { ttsCredentialId: "elevenlabs:default" },
    });
    expect(route.answer.mode).toBe("realtime");
    expect(route.answer.steps.map((step) => step.step)).toEqual(["conversing", "listening", "speaking"]);
    expect(route.answer.steps[0]).toMatchObject({ provider: "openai", model: "gpt-realtime", decidedBy: "call-mode" });
    expect(route.ttsVoiceId).toBe("marin");
    expect(route.realtimeModel).toBe("gpt-realtime");
    expect(route.ttsUse).toMatchObject({ onPurpose: true });
    // A fast-voice call runs on the OpenAI connection's own choice of account, whatever the request named.
    expect(route.ttsCredentialId).toBeUndefined();
  });

  it("starts a realtime call on a provider with no speech model left, and refuses a chained one", () => {
    speechModels.none = true;
    const realtime = ask({ realtime: { model: "gpt-realtime", voice: "marin" } });
    const chained = ask({ agentVoice: { ttsProvider: "openai" } });
    speechModels.none = false;
    expect(realtime.refusal).toBeUndefined();
    expect(realtime.ttsVoiceId).toBe("marin");
    expect(chained.refusal?.code).toBe("voice_no_speaking_model");
  });

  it("runs a realtime call on the provider its Realtime with named, as named, and carries what it passed by", () => {
    const route = ask({
      agentVoice: { callMode: "realtime", realtimeProvider: "xai" },
      realtime: { provider: "xai", model: "grok-voice-think-fast-2.0", voice: "rex", decidedBy: "agent" },
    });
    expect(route.answer.steps[0]).toMatchObject({ step: "conversing", provider: "xai", decidedBy: "agent" });
    expect(route.answer.steps[0]?.candidates[0]?.access).toBe("named");
    expect(route.chosen).toEqual({
      tts: { provider: "xai", decidedBy: "agent" },
      stt: { provider: "xai", decidedBy: "agent" },
    });
    expect(route.ttsUse).toMatchObject({ onPurpose: true });

    const passed = { key: "xai", why: "its connection cannot serve voice now" };
    const fallback = ask({
      agentVoice: { callMode: "realtime", realtimeProvider: "xai" },
      realtime: { provider: "openai", model: "gpt-realtime", voice: "marin", decidedBy: "call-mode", passedBy: passed },
    });
    expect(fallback.answer.steps[0]).toMatchObject({ provider: "openai", decidedBy: "call-mode", passedBy: [passed] });
  });

  it("refuses a provider turned off for live calls, saying what it chose", () => {
    list.provider = "openai";
    list.off = ["openai"];
    const route = ask();
    list.off = [];
    expect(route.refusal).toMatchObject({
      code: "voice_provider_turned_off",
      message:
        'OpenAI is turned off for live calls. It can be turned back on under "Turned off" in Admin → Voice → Services → Services allowed on calls → Change.',
      agentMessage: expect.stringContaining("The operator turns it back on"),
    });
    expect(route.answer.refusal?.provider).toBe("openai");
    expect(route.answer.steps.map((step) => [step.step, step.provider, step.decidedBy])).toEqual([
      ["listening", "openai", "list"],
      ["speaking", "openai", "list"],
    ]);
  });

  it("tells the person to ask the agent when a provider has no model for calls, and the agent which action changes it", () => {
    const restore = installFixtureCatalogue();
    try {
      const route = ask({ request: { sttProvider: "elevenlabs", ttsProvider: "elevenlabs" } });
      expect(route.refusal).toMatchObject({
        code: "voice_no_listening_model",
        message:
          "Arc has no ElevenLabs model that can listen on a live call. Ask the agent to choose another voice provider.",
        agentMessage: expect.stringContaining("set_voice"),
      });
      const view = explainView({
        agentId: "main",
        ownVoice: true,
        answers: { call: route.answer },
      } as unknown as Parameters<typeof explainView>[0]);
      expect(view.functions.call).toMatchObject({ refused: route.refusal?.agentMessage });
    } finally {
      restore();
    }
  });

  it("refuses a call nothing can serve, as an incomplete setup", () => {
    list.provider = undefined;
    const saved = list.listening;
    list.listening = undefined;
    const route = ask({ connected: [] });
    list.provider = "openai";
    list.listening = saved;
    expect(route.refusal?.code).toBe("voice_provider_incomplete");
    expect(route.answer.steps.every((step) => step.provider === undefined)).toBe(true);
  });
});

describe("the provider a voice stored with none is on", () => {
  it("is the catalogue's for its model, and none for a voice that names its provider or an agent with no voice", () => {
    const connected = vi.fn(() => ["openai"]);
    const elevenModel = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
    expect(inferredOwnSpeechProvider({ ttsModel: elevenModel }, connected)).toBe("elevenlabs");
    expect(connected).toHaveBeenCalledTimes(1);
    // The connected providers are read only when the stored voice needs placing.
    expect(inferredOwnSpeechProvider({ ttsProvider: "openai", ttsModel: elevenModel }, connected)).toBeUndefined();
    expect(inferredOwnSpeechProvider({ ttsSpeed: 1.1 }, connected)).toBeUndefined();
    expect(inferredOwnSpeechProvider(null, connected)).toBeUndefined();
    expect(connected).toHaveBeenCalledTimes(1);
  });
});
