import { afterEach, describe, expect, it } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../test/helpers/extensions/web-search-wire.js";
import { GROQ_ACCOUNT_TEST_METHOD } from "./account-test.js";
import { groqMediaUnderstandingProvider } from "./media-understanding-provider.js";

const KEY = "fixture-groq-test-key"; // secret-scan-ok: inert fixture
const ctx = () => ({ connection: { apiKey: KEY }, signal: new AbortController().signal, timeoutSeconds: 15 });

describe("Test on a Groq account with no chat models listed checks the key with /models", () => {
  afterEach(() => restoreWireFetch());

  it("lists the models with the account's key", async () => {
    const calls = installWireFetch({
      object: "list",
      data: [{ id: "whisper-large-v3" }, { id: "llama-3.1-8b-instant" }],
    });
    const outcome = await groqMediaUnderstandingProvider.testAccount?.(ctx());
    expect(calls[0]?.url).toBe("https://api.groq.com/openai/v1/models");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${KEY}`);
    expect(outcome).toEqual({ ok: true, method: GROQ_ACCOUNT_TEST_METHOD, detail: "2 models" });
  });

  it("reads Groq's refusal of a key in its words", async () => {
    installWireFetch(
      { error: { message: "Invalid API Key", type: "invalid_request_error", code: "invalid_api_key" } },
      401,
    );
    const outcome = await groqMediaUnderstandingProvider.testAccount?.(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Invalid API Key" });
  });
});
