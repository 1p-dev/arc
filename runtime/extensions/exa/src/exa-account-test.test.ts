import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installWireFetch,
  restoreWireFetch,
  wireBody,
  wireHeaders,
} from "../../../test/helpers/extensions/web-search-wire.js";
import { EXA_ACCOUNT_TEST_METHOD, testExaAccount } from "./exa-account-test.js";
import { createExaWebSearchProvider } from "./exa-web-search-provider.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

const KEY = "fixture-exa-test-key"; // secret-scan-ok: inert fixture
const ctx = () => ({ connection: { apiKey: KEY }, signal: new AbortController().signal, timeoutSeconds: 15 });

describe("Test on an Exa account runs a 1-result Exa search", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the Exa search provider", () => {
    expect(createExaWebSearchProvider().testAccount).toBe(testExaAccount);
  });

  it("asks Exa for one result with no contents, with the account's key", async () => {
    const calls = installWireFetch({
      requestId: "b5947044c4b78efa9552a7c89b306d95",
      results: [{ id: "https://exa.ai/", title: "Exa", url: "https://exa.ai/" }],
    });
    const outcome = await testExaAccount(ctx());
    expect(calls[0]?.url).toBe("https://api.exa.ai/search");
    expect(wireHeaders(calls[0])["x-api-key"]).toBe(KEY);
    expect(wireBody(calls[0])).toMatchObject({ numResults: 1 });
    expect(wireBody(calls[0]).contents).toBeUndefined();
    expect(outcome).toEqual({ ok: true, method: EXA_ACCOUNT_TEST_METHOD, detail: "1 result" });
  });

  it("reads Exa's refusal of a key in Exa's words", async () => {
    installWireFetch({ requestId: "x", error: "Invalid API key" }, 401);
    const outcome = await testExaAccount(ctx());
    expect(outcome).toEqual({
      ok: false,
      method: EXA_ACCOUNT_TEST_METHOD,
      reason: "auth",
      message: "HTTP 401: Invalid API key",
    });
  });
});
