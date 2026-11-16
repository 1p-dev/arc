/**
 * Who speaks a spoken reply (voice-routing plan, section 03): the request, then
 * the agent's own voice, then the Spoken replies list, after the gates. The
 * request's and the agent's choices are fixed and named on purpose; the list's
 * fail over, a row the operator allowed going on the "allowed" use. A provider
 * an agent names in its own reply is refused while its row waits for the
 * operator's OK; the same provider named by the operator (Talk) is not.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import type { KindOrder } from "../../agents/routing/kind-resolver.js";
import type { ResolvedTtsConfig } from "../../tts/tts.js";
import {
  ownVoiceProvider,
  replyVoiceOn,
  resolveSpeaking,
  type SpeakingDeps,
  type SpeechOrder,
  withReplyVoice,
} from "./speech.js";

const order = (allowed: string[] = [], passedOver: KindOrder["passedOver"] = []): KindOrder => ({
  routable: allowed.map((key) => ({ row: { key, provider: key }, placed: true, decidedBy: "allowed" as const })),
  notRoutable: [],
  off: [],
  customised: allowed.length > 0,
  candidates: [],
  passedOver,
});

function deps(overrides: Partial<SpeakingDeps> & { allowed?: string[] } = {}): SpeakingDeps {
  const list: SpeechOrder = {
    order: order(overrides.allowed, [
      { row: { key: "openai", provider: "openai" }, drop: "provider_unavailable", detail: "not-connected" },
    ]),
    providers: [],
    candidates: ["microsoft", "elevenlabs"],
  };
  return {
    ownProvider: () => undefined,
    speechOrder: () => list,
    turnedOff: () => false,
    turnedOffMessage: (provider) => `${provider} is turned off for spoken replies.`,
    ...overrides,
  };
}

describe("who speaks a spoken reply", () => {
  it("takes the provider the request names, fixed and on purpose", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "main", named: "openai" }, deps());
    expect(route).toMatchObject({ providers: ["openai"], bound: { why: "named", provider: "openai" } });
    expect(route.answer.steps[0]).toMatchObject({
      provider: "openai",
      decidedBy: "request",
      fixed: true,
      candidates: [{ provider: "openai", access: "named" }],
    });
  });

  it("takes the agent's own voice over the list, fixed and on purpose: the operator's own choice", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "main" }, deps({ ownProvider: () => "elevenlabs" }));
    expect(route).toMatchObject({ providers: ["elevenlabs"], bound: { why: "agent-voice" } });
    expect(route.answer.steps[0]).toMatchObject({ decidedBy: "agent", fixed: true });
    expect(route.answer.steps[0]?.candidates[0]?.access).toBe("named");
  });

  it("follows the list for an agent with no voice of its own, failing over, and names what it passed by", () => {
    const route = resolveSpeaking({ fn: "spoken-reply", agentId: "general" }, deps({ allowed: ["elevenlabs"] }));
    expect("providers" in route && route.providers).toEqual(["microsoft", "elevenlabs"]);
    const step = route.answer.steps[0];
    expect(step).toMatchObject({ provider: "microsoft", decidedBy: "list", fixed: false });
    expect(step?.candidates).toEqual([
      { provider: "microsoft", access: "automatic" },
      { provider: "elevenlabs", access: "allowed" },
    ]);
    expect(step?.passedBy).toEqual([{ key: "openai", why: "not connected" }]);

    const first = resolveSpeaking({ fn: "spoken-reply", firstOnly: true }, deps());
    expect("providers" in first && first.providers).toEqual(["microsoft"]);
  });

  it("refuses a provider turned off for spoken replies, named or the agent's own", () => {
    const off = deps({ turnedOff: (provider) => provider === "elevenlabs", ownProvider: () => "elevenlabs" });
    for (const route of [
      resolveSpeaking({ fn: "spoken-reply", named: "elevenlabs" }, off),
      resolveSpeaking({ fn: "spoken-reply", agentId: "main" }, off),
    ]) {
      expect(route).toMatchObject({ refusal: { code: "provider_turned_off", provider: "elevenlabs" } });
      expect(route.answer.refusal?.message).toBe("elevenlabs is turned off for spoken replies.");
    }
  });

  it("refuses a provider the agent names while its row waits for the operator's OK, and not one the operator names", () => {
    const held = deps({
      heldRefusal: (provider) => (provider === "openai" ? "openai waits for the operator's OK" : undefined),
    });
    const byAgent = resolveSpeaking({ fn: "spoken-reply", named: "openai", namedByAgent: true }, held);
    expect(byAgent).toMatchObject({ refusal: { code: "needs_ok", message: "openai waits for the operator's OK" } });
    const byOperator = resolveSpeaking({ fn: "spoken-reply", named: "openai" }, held);
    expect(byOperator).toMatchObject({ providers: ["openai"], bound: { why: "named" } });
  });
});

// mai, roll 92: a voice whose provider has no speech here said it spoke; the answer now says it cannot.
describe("a reply bound to a provider with no speech on this instance", () => {
  it("is refused with the reason, at the level that bound it, so no page names a voice that stays silent", () => {
    const route = resolveSpeaking(
      { fn: "spoken-reply", agentId: "pip" },
      deps({
        ownProvider: () => "acme",
        cannotSpeak: (provider) => (provider === "acme" ? "Acme has no speech here." : undefined),
      }),
    );
    expect(route).toMatchObject({
      refusal: { code: "provider_cannot_speak", message: "Acme has no speech here.", provider: "acme" },
      answer: { steps: [{ provider: "acme", decidedBy: "agent" }] },
    });
    // A provider with speech is bound as before.
    expect(
      resolveSpeaking(
        { fn: "spoken-reply", agentId: "pip" },
        deps({ ownProvider: () => "openai", cannotSpeak: () => undefined }),
      ),
    ).toMatchObject({
      providers: ["openai"],
    });
  });
});

// Frank, 2026-11-16: an agent's voice is its own identity, so its spoken replies speak with it, as its calls do.
describe("what a spoken reply speaks with", () => {
  const elevenModel = realCatalogue.kindDefault("speech", "elevenlabs", "speech").id;
  const openaiRows = realCatalogue.kindRows("speech", "openai");
  const openaiWithVoices = openaiRows.find((row) => (row.row.voices?.length ?? 0) > 0);

  it("takes the agent's voice, model, speed and style on its own voice's provider", () => {
    const agent = {
      ttsProvider: "elevenlabs",
      ttsVoiceId: "isla",
      ttsVoiceName: "Isla",
      ttsModel: elevenModel,
      ttsSpeed: 1.1,
    };
    expect(replyVoiceOn("elevenlabs", agent, {})).toEqual({
      voice: "isla",
      voiceName: "Isla",
      model: elevenModel,
      speed: 1.1,
    });
    // On another provider (the list's, for a reply named on it) none of it applies.
    expect(replyVoiceOn("openai", agent, {})).toEqual({});
  });

  it("is the stored provider alone, the one that binds the agent's replies", () => {
    expect(ownVoiceProvider({ ttsProvider: "OpenAI" })).toBe("openai");
    // A model with no provider stored binds no reply, so it is laid over none.
    expect(ownVoiceProvider({ ttsModel: elevenModel })).toBeUndefined();
    expect(replyVoiceOn("elevenlabs", { ttsModel: elevenModel, ttsVoiceId: "isla" }, {})).toEqual({});
    expect(ownVoiceProvider(null)).toBeUndefined();
  });

  it("falls to the Speech row's model pick, then leaves the speech settings", () => {
    const picked = openaiRows.at(-1)?.id as string;
    const cfg = { agents: { defaults: { voiceModels: { speech: { openai: picked } } } } };
    expect(replyVoiceOn("openai", null, cfg)).toEqual({ model: picked });
    expect(replyVoiceOn("openai", null, {})).toEqual({});
  });

  it("lays over an OpenAI voice and model only where the render's voice is one of its model's", () => {
    expect(openaiWithVoices).toBeDefined();
    const full = openaiWithVoices?.id as string;
    const listed = openaiWithVoices?.row.voices ?? [];
    const narrow = openaiRows.find((row) => row.row.voices && listed.some((voice) => !row.row.voices?.includes(voice)));
    const onlyFull = listed.find((voice) => !narrow?.row.voices?.includes(voice)) as string;
    const shared = listed.find((voice) => narrow?.row.voices?.includes(voice)) as string;
    expect(narrow && onlyFull && shared).toBeTruthy();
    const settings = (model: string) =>
      ({ openai: { model, voice: shared }, elevenlabs: { voiceSettings: {} } }) as unknown as ResolvedTtsConfig;
    // The agent's voice on a model that takes it: laid over.
    expect(withReplyVoice(settings(full), "openai", { voice: onlyFull }).openai).toMatchObject({ voice: onlyFull });
    // The settings' model does not take it: the settings' voice speaks, and the reply does not fail.
    expect(withReplyVoice(settings(narrow?.id as string), "openai", { voice: onlyFull }).openai).toMatchObject({
      model: narrow?.id,
      voice: shared,
    });
    // A voice no model lists: the model is laid over alone.
    expect(withReplyVoice(settings(full), "openai", { voice: "not-a-voice", model: full }).openai).toMatchObject({
      model: full,
      voice: shared,
    });
    // A directive's voice the picked model does not take keeps the settings' model, which the directive's voice fits.
    expect(
      withReplyVoice(settings(full), "openai", { model: narrow?.id }, { openai: { voice: onlyFull } }).openai,
    ).toMatchObject({ model: full });
  });

  it("lays the reply's voice over the speech settings for the provider that speaks", () => {
    const config = {
      elevenlabs: {
        voiceId: "house",
        modelId: "m0",
        voiceSettings: { stability: 0.5, similarityBoost: 0.7, style: 0, useSpeakerBoost: true, speed: 1 },
      },
      openai: { model: "o0", voice: "alloy" },
    } as unknown as ResolvedTtsConfig;
    const eleven = withReplyVoice(config, "elevenlabs", { voice: "isla", model: "m1", speed: 1.1 });
    expect(eleven.elevenlabs).toMatchObject({
      voiceId: "isla",
      modelId: "m1",
      voiceSettings: { speed: 1.1, stability: 0.5 },
    });
    expect(eleven.openai).toBe(config.openai);
    const openai = withReplyVoice(config, "openai", { voice: "cedar", instructions: "warmly" });
    expect(openai.openai).toEqual({ model: "o0", voice: "cedar", instructions: "warmly" });
    expect(withReplyVoice(config, "microsoft", { voice: "x" })).toBe(config);
    // xAI's speech takes the agent's voice and nothing else (extensions/xai/speech-provider.ts).
    expect(withReplyVoice(config, "xai", { voice: "eve", model: "grok-tts", speed: 1.1 }).xai).toEqual({
      voiceId: "eve",
    });
    expect(replyVoiceOn("xai", { ttsProvider: "xai", ttsVoiceId: "eve" }, {})).toMatchObject({ voice: "eve" });
  });
});
