import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { BRAVE_ACCOUNT_TEST_METHOD, testBraveAccount } from "./brave-account-test.js";
import { createBraveWebSearchProvider } from "./brave-web-search-provider.js";

// The fetch guard resolves a host before it fetches: every host is public here.
vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

// An inert fixture value, never a real key.
const KEY = "fixture-brave-test-key"; // secret-scan-ok: inert fixture

function ctx(baseUrl?: string) {
  return {
    connection: { apiKey: KEY, ...(baseUrl ? { baseUrl } : {}) },
    signal: new AbortController().signal,
    timeoutSeconds: 15,
  };
}

describe("Test on a Brave Search account runs a 1-result Brave search", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the Brave search provider", () => {
    expect(createBraveWebSearchProvider().testAccount).toBe(testBraveAccount);
  });

  it("asks Brave for one result with the account's key, and says so", async () => {
    // Recorded from Brave's web search: one result, trimmed to the fields read.
    const calls = installWireFetch({
      type: "search",
      query: { original: "brave search" },
      web: { type: "search", results: [{ title: "Brave Search", url: "https://search.brave.com/" }] },
    });
    const outcome = await testBraveAccount(ctx());
    const url = new URL(calls[0]?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe("https://api.search.brave.com/res/v1/web/search");
    expect(url.searchParams.get("count")).toBe("1");
    expect(wireHeaders(calls[0])["x-subscription-token"]).toBe(KEY);
    expect(outcome).toEqual({ ok: true, method: BRAVE_ACCOUNT_TEST_METHOD, detail: "1 result" });
  });

  it("goes to the connection's own endpoint", async () => {
    const calls = installWireFetch({ web: { results: [] } });
    await testBraveAccount(ctx("https://brave-proxy.example.test/res/v1/"));
    expect(new URL(calls[0]?.url ?? "").host).toBe("brave-proxy.example.test");
  });

  it("reads Brave's refusal of a key (422 with its code) as the key refused, in Brave's words", async () => {
    // Recorded shape of Brave's answer to a bad subscription token.
    installWireFetch(
      {
        type: "ErrorResponse",
        error: {
          id: "f1e2d3c4",
          status: 422,
          code: "SUBSCRIPTION_TOKEN_INVALID",
          detail: "The provided subscription token is invalid.",
          meta: { component: "authentication" },
        },
        time: 1763200000,
      },
      422,
    );
    const outcome = await testBraveAccount(ctx());
    expect(outcome).toEqual({
      ok: false,
      method: BRAVE_ACCOUNT_TEST_METHOD,
      reason: "auth",
      message: "HTTP 422: The provided subscription token is invalid.",
    });
  });

  it("reads Brave's rate limit as a rate limit", async () => {
    installWireFetch(
      {
        type: "ErrorResponse",
        error: { status: 429, code: "RATE_LIMITED", detail: "Request rate limit exceeded for plan." },
      },
      429,
    );
    const outcome = await testBraveAccount(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "rate_limit" });
  });
});
