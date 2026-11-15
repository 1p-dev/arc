import { afterEach, describe, expect, it } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../test/helpers/extensions/web-search-wire.js";
import { DEEPGRAM_ACCOUNT_TEST_METHOD, testDeepgramAccount } from "./account-test.js";
import { deepgramMediaUnderstandingProvider } from "./media-understanding-provider.js";

const KEY = "fixture-deepgram-test-key"; // secret-scan-ok: inert fixture
const ctx = (baseUrl?: string) => ({
  connection: { apiKey: KEY, ...(baseUrl ? { baseUrl } : {}) },
  signal: new AbortController().signal,
  timeoutSeconds: 15,
});

describe("Test on a Deepgram account checks the key with its projects", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the Deepgram transcription provider", () => {
    expect(deepgramMediaUnderstandingProvider.testAccount).toBe(testDeepgramAccount);
  });

  it("lists the key's projects on the connection's regional endpoint, with the Token header", async () => {
    const calls = installWireFetch({ projects: [{ project_id: "3f1c0f4e", name: "Player One" }] });
    const outcome = await testDeepgramAccount(ctx("https://api.eu.deepgram.com/v1"));
    expect(calls[0]?.url).toBe("https://api.eu.deepgram.com/v1/projects");
    expect(wireHeaders(calls[0]).authorization).toBe(`Token ${KEY}`);
    expect(outcome).toEqual({ ok: true, method: DEEPGRAM_ACCOUNT_TEST_METHOD, detail: "1 project" });
  });

  it("reads Deepgram's refusal of a key in its words", async () => {
    installWireFetch(
      {
        err_code: "INVALID_AUTH",
        err_msg: "Invalid credentials.",
        request_id: "a1b2c3",
        message: "Invalid credentials.",
      },
      401,
    );
    const outcome = await testDeepgramAccount(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Invalid credentials." });
  });
});
