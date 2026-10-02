import { afterEach, describe, expect, it, vi } from "vitest";
/**
 * The ElevenLabs reads voice_setup offers (a voice's verified models and stored
 * settings, the account's plan and usage) and how a failed response is read.
 * Shapes are ElevenLabs' documented ones: errors are `{ detail: { type, code,
 * message, status } }` with `status` the legacy name for `code`.
 */
import {
  classifyElevenLabsFailure,
  readElevenLabsAccount,
  readElevenLabsFailure,
  readElevenLabsVoice,
} from "./elevenlabs-api.js";

function respond(body: unknown, status = 200) {
  const fetchMock = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reading a failure", () => {
  it("takes the code, else the legacy status, and the message", async () => {
    expect(
      await readElevenLabsFailure(
        new Response(JSON.stringify({ detail: { code: "subscription_required", status: "old", message: "Pay." } }), {
          status: 403,
        }),
      ),
    ).toEqual({ status: 403, code: "subscription_required", message: "Pay." });
    expect(
      await readElevenLabsFailure(
        new Response(JSON.stringify({ detail: { status: "invalid_api_key" } }), { status: 401 }),
      ),
    ).toEqual({ status: 401, code: "invalid_api_key", message: undefined });
    expect(await readElevenLabsFailure(new Response("<html>", { status: 502 }))).toEqual({ status: 502 });
  });

  it("tells a plan limit and an empty account from any other refusal", () => {
    expect(classifyElevenLabsFailure({ status: 403, code: "subscription_required" })).toBe("plan_limit");
    expect(classifyElevenLabsFailure({ status: 403, code: "feature_not_available" })).toBe("plan_limit");
    expect(classifyElevenLabsFailure({ status: 402 })).toBe("out_of_credits");
    expect(classifyElevenLabsFailure({ status: 400, code: "insufficient_credits" })).toBe("out_of_credits");
    // The older name for the same refusal, which came with a 400 or a 401.
    expect(classifyElevenLabsFailure({ status: 401, code: "quota_exceeded" })).toBe("out_of_credits");
    expect(classifyElevenLabsFailure({ status: 400, code: "quota_exceeded" })).toBe("out_of_credits");
    expect(classifyElevenLabsFailure({ status: 403, code: "voice_access_denied" })).toBe("other");
    expect(classifyElevenLabsFailure({ status: 401, code: "invalid_api_key" })).toBe("other");
  });

  it("reads a 402 by its code: a library voice on the free plan is not an empty account", async () => {
    // The body ElevenLabs sent ai.host.example.com on 2026-10-02 for a Voice Library
    // voice on a free account. Read by its status alone it said "out of
    // credits", and the operator would have topped up an account with credits.
    const failure = await readElevenLabsFailure(
      new Response(
        JSON.stringify({
          detail: {
            type: "payment_required",
            code: "paid_plan_required",
            message:
              "Free users cannot use library voices via the API. Please upgrade your subscription to use this voice.",
            status: "payment_required",
          },
        }),
        { status: 402 },
      ),
    );
    expect(failure.code).toBe("paid_plan_required");
    expect(classifyElevenLabsFailure(failure)).toBe("voice_needs_paid_plan");
    // Out of credits stays for the codes that say so, and a bare 402.
    expect(classifyElevenLabsFailure({ status: 402, code: "insufficient_credits" })).toBe("out_of_credits");
    expect(classifyElevenLabsFailure({ status: 402 })).toBe("out_of_credits");
    // A 402 naming a code nobody has documented keeps ElevenLabs' own words.
    expect(classifyElevenLabsFailure({ status: 402, code: "some_new_reason" })).toBe("other");
  });
});

describe("readElevenLabsVoice", () => {
  it("returns the models and accents the voice is verified on, and its stored settings", async () => {
    const fetchMock = respond({
      voice_id: "v-1",
      name: "Narrator",
      category: "professional",
      verified_languages: [
        { language: "en", model_id: "eleven_multilingual_v2", accent: "scottish", locale: "en-GB" },
        { language: "en", model_id: "eleven_flash_v2_5", accent: "scottish" },
        { language: "en" },
      ],
      high_quality_base_model_ids: ["eleven_multilingual_v2", "eleven_flash_v2_5"],
      settings: { stability: 0.4, similarity_boost: 0.8, style: 0.22, speed: 0.97, use_speaker_boost: true },
    });
    const voice = await readElevenLabsVoice({ apiKey: "k", voiceId: "v-1" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.elevenlabs.io/v1/voices/v-1");
    expect((fetchMock.mock.calls[0][1]!.headers as Record<string, string>)["xi-api-key"]).toBe("k");
    expect(voice).toEqual({
      voiceId: "v-1",
      name: "Narrator",
      category: "professional",
      verifiedLanguages: [
        { language: "en", modelId: "eleven_multilingual_v2", accent: "scottish", locale: "en-GB" },
        { language: "en", modelId: "eleven_flash_v2_5", accent: "scottish", locale: undefined },
      ],
      highQualityBaseModelIds: ["eleven_multilingual_v2", "eleven_flash_v2_5"],
      // In audio_say's parameter names, so an agent can pass them straight back.
      storedSettings: { stability: 0.4, similarityBoost: 0.8, style: 0.22, speed: 0.97 },
    });
  });

  it("says plainly when the voice is not on the account", async () => {
    respond({ detail: { code: "voice_not_found", message: "nope" } }, 404);
    await expect(readElevenLabsVoice({ apiKey: "k", voiceId: "gone" })).rejects.toThrow(/no voice 'gone'/);
  });
});

describe("readElevenLabsAccount", () => {
  it("reports plan, usage and the next reset", async () => {
    const fetchMock = respond({
      tier: "creator",
      status: "active",
      character_count: 12_000,
      character_limit: 100_000,
      next_character_count_reset_unix: 1_790_000_000,
    });
    expect(await readElevenLabsAccount({ apiKey: "k", baseUrl: "https://proxy.example/" })).toEqual({
      ok: true,
      account: {
        tier: "creator",
        status: "active",
        characterCount: 12_000,
        characterLimit: 100_000,
        charactersLeft: 88_000,
        nextResetAt: new Date(1_790_000_000 * 1000).toISOString(),
      },
    });
    expect(fetchMock.mock.calls[0][0]).toBe("https://proxy.example/v1/user/subscription");
  });

  it("says the key cannot read the account, rather than failing, when it lacks the permission", async () => {
    // A key scoped to speech gets 401 here; it still speaks.
    respond({ detail: { status: "missing_permissions", message: "missing user_read" } }, 401);
    const read = await readElevenLabsAccount({ apiKey: "k" });
    expect(read).toMatchObject({ ok: false, reason: "missing_permission" });
    expect(read.ok ? "" : read.message).toContain("user_read");
  });

  it("tells a rejected key apart", async () => {
    respond({ detail: { code: "invalid_api_key", message: "Invalid API key" } }, 401);
    expect(await readElevenLabsAccount({ apiKey: "k" })).toMatchObject({ ok: false, reason: "invalid_key" });
  });
});
