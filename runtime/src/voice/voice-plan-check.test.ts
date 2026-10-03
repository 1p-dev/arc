import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * Whether an ElevenLabs plan lets a voice speak through the API, read from the
 * plan's tier and the voice's category. The shapes are the ones ElevenLabs
 * answered ai.host.example.com's free account with on 2026-10-03: the agent's voice
 * "Nina" (a Voice Library voice) reads as category `professional`, Alice as
 * `premade`, and the subscription as tier `free`.
 */
import { HOUSE_SPEECH_VOICES } from "../canon/voice-speech-models.js";
import { elevenLabsPlanRefusesVoice } from "./elevenlabs-api.js";
import { __resetVoicePlanChecksForTests, checkElevenLabsVoicePlan } from "./voice-plan-check.js";

const NINA = "wjZJDZGwI2sD6seofPVe";
const ALICE = HOUSE_SPEECH_VOICES.elevenlabs;

type Answers = { tier?: string; tierStatus?: number; categories?: Record<string, string>; hang?: boolean };

function stubElevenLabs(answers: Answers) {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    if (answers.hang) {
      return await new Promise<Response>(() => {});
    }
    if (url.endsWith("/v1/user/subscription")) {
      return answers.tierStatus && answers.tierStatus !== 200
        ? new Response(JSON.stringify({ detail: { status: "missing_permissions" } }), { status: answers.tierStatus })
        : new Response(JSON.stringify({ tier: answers.tier ?? "free", character_count: 0, character_limit: 10000 }));
    }
    const voiceId = decodeURIComponent(url.slice(url.lastIndexOf("/") + 1));
    const category = answers.categories?.[voiceId];
    return category
      ? new Response(JSON.stringify({ voice_id: voiceId, name: "Voice", category }))
      : new Response(JSON.stringify({ detail: { status: "voice_not_found" } }), { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  __resetVoicePlanChecksForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the plan rule", () => {
  it("calls a Voice Library voice on the free plan refused, and nothing else", () => {
    expect(elevenLabsPlanRefusesVoice({ tier: "free", category: "professional" })).toBe(true);
    expect(elevenLabsPlanRefusesVoice({ tier: "free", category: "shared" })).toBe(true);
    expect(elevenLabsPlanRefusesVoice({ tier: "free", category: "premade" })).toBe(false);
    expect(elevenLabsPlanRefusesVoice({ tier: "free", category: "cloned" })).toBe(false);
    expect(elevenLabsPlanRefusesVoice({ tier: "creator", category: "professional" })).toBe(false);
    expect(elevenLabsPlanRefusesVoice({ tier: undefined, category: "professional" })).toBe(false);
  });
});

describe("checking an agent's voice against the plan", () => {
  it("refuses a Voice Library voice on the free plan and offers the house voice, a premade one", async () => {
    stubElevenLabs({ tier: "free", categories: { [NINA]: "professional" } });

    const verdict = await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, voiceName: "Nina" });

    expect(verdict).toMatchObject({ refused: true, voiceId: NINA, tier: "free", fallbackVoiceId: ALICE });
    const message = verdict.refused ? verdict.message : "";
    expect(message).toContain(`Your ElevenLabs plan can't use the voice "Nina"`);
    expect(message).toContain("premade");
    expect(message).toContain("upgrade the ElevenLabs plan");
    expect(message).not.toContain("el-key");
  });

  it("lets a premade voice, a paid plan and an unreadable plan through", async () => {
    stubElevenLabs({ tier: "free", categories: { [ALICE]: "premade" } });
    expect(await checkElevenLabsVoicePlan({ apiKey: "k1", voiceId: ALICE })).toEqual({ refused: false });

    stubElevenLabs({ tier: "creator", categories: { [NINA]: "professional" } });
    expect(await checkElevenLabsVoicePlan({ apiKey: "k2", voiceId: NINA })).toEqual({ refused: false });

    // A key without the User read permission cannot say its tier: no verdict.
    stubElevenLabs({ tierStatus: 401, categories: { [NINA]: "professional" } });
    expect(await checkElevenLabsVoicePlan({ apiKey: "k3", voiceId: NINA })).toEqual({ refused: false });

    stubElevenLabs({ tier: "free", categories: {} });
    expect(await checkElevenLabsVoicePlan({ apiKey: "k4", voiceId: "no-such-voice" })).toEqual({ refused: false });
  });

  it("offers no fallback when the refused voice is the house voice itself", async () => {
    stubElevenLabs({ tier: "free", categories: { [ALICE]: "professional" } });

    const verdict = await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: ALICE });

    expect(verdict.refused).toBe(true);
    expect(verdict).not.toHaveProperty("fallbackVoiceId");
    expect(verdict.refused ? verdict.message : "").toContain("Calls cannot speak until the voice changes.");
  });

  it("keeps a verdict for ten minutes per key and voice", async () => {
    const fetchMock = stubElevenLabs({ tier: "free", categories: { [NINA]: "professional" } });
    let clock = 1_000_000;
    const now = () => clock;

    await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, now });
    await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, now });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await checkElevenLabsVoicePlan({ apiKey: "another-key", voiceId: NINA, now });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    clock += 10 * 60_000;
    await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, now });
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("goes ahead with the voice when ElevenLabs does not answer in time, and asks again next time", async () => {
    const fetchMock = stubElevenLabs({ hang: true });

    expect(await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, budgetMs: 20 })).toEqual({
      refused: false,
    });
    await checkElevenLabsVoicePlan({ apiKey: "el-key", voiceId: NINA, budgetMs: 20 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
