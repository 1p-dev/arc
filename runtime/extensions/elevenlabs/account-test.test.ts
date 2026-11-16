import { afterEach, describe, expect, it } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../test/helpers/extensions/web-search-wire.js";
import { ELEVENLABS_ACCOUNT_TEST_METHOD, testElevenLabsAccount } from "./account-test.js";
import { buildElevenLabsSpeechProvider } from "./speech-provider.js";

const KEY = "fixture-elevenlabs-test-key"; // secret-scan-ok: inert fixture
const ctx = (baseUrl?: string) => ({
  connection: { apiKey: KEY, ...(baseUrl ? { baseUrl } : {}) },
  signal: new AbortController().signal,
  timeoutSeconds: 15,
});

describe("Test on an ElevenLabs account lists its voices", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the ElevenLabs speech provider", () => {
    expect(buildElevenLabsSpeechProvider().testAccount).toBe(testElevenLabsAccount);
  });

  it("lists the voices with the account's key and counts them", async () => {
    const calls = installWireFetch({
      voices: [
        { voice_id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel", category: "premade" },
        { voice_id: "AZnzlk1XvdvUeBnXmlld", name: "Domi", category: "premade" },
      ],
      has_more: false,
    });
    const outcome = await testElevenLabsAccount(ctx("https://api.elevenlabs.io/"));
    expect(calls[0]?.url).toBe("https://api.elevenlabs.io/v1/voices");
    expect(wireHeaders(calls[0])["xi-api-key"]).toBe(KEY);
    expect(outcome).toEqual({ ok: true, method: ELEVENLABS_ACCOUNT_TEST_METHOD, detail: "2 voices" });
  });

  it("never follows a redirect, so the key header cannot reach another host", async () => {
    const calls = installWireFetch({}, 302);
    const outcome = await testElevenLabsAccount(ctx("https://voice-proxy.example.test"));
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(outcome).toMatchObject({ ok: false, reason: "failed" });
  });

  it("reads ElevenLabs' refusal of a key in its words", async () => {
    installWireFetch({ detail: { status: "invalid_api_key", message: "Invalid API key" } }, 401);
    const outcome = await testElevenLabsAccount(ctx());
    expect(outcome).toEqual({
      ok: false,
      method: ELEVENLABS_ACCOUNT_TEST_METHOD,
      reason: "auth",
      message: "HTTP 401: Invalid API key",
    });
  });
});
