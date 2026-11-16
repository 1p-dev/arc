import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { TAVILY_ACCOUNT_TEST_METHOD, testTavilyAccount } from "./tavily-account-test.js";
import { createTavilyWebSearchProvider } from "./tavily-search-provider.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

const KEY = "fixture-tavily-test-key"; // secret-scan-ok: inert fixture
const ctx = () => ({ connection: { apiKey: KEY }, signal: new AbortController().signal, timeoutSeconds: 15 });

describe("Test on a Tavily account checks the key with Tavily's free /usage", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the Tavily search provider", () => {
    expect(createTavilyWebSearchProvider().testAccount).toBe(testTavilyAccount);
  });

  it("reads the plan and the key's usage", async () => {
    // Recorded shape of Tavily's GET /usage.
    const calls = installWireFetch({
      key: {
        usage: 150,
        limit: 1000,
        search_usage: 100,
        extract_usage: 25,
        crawl_usage: 15,
        map_usage: 7,
        research_usage: 3,
      },
      account: { current_plan: "Bootstrap", plan_usage: 500, plan_limit: 15000, paygo_usage: 25, paygo_limit: 100 },
    });
    const outcome = await testTavilyAccount(ctx());
    expect(calls[0]?.url).toBe("https://api.tavily.com/usage");
    expect(calls[0]?.init.method).toBe("GET");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${KEY}`);
    expect(outcome).toEqual({
      ok: true,
      method: TAVILY_ACCOUNT_TEST_METHOD,
      detail: "Plan Bootstrap, 150 credits used",
    });
  });

  it("reads Tavily's refusal of a key in Tavily's words", async () => {
    installWireFetch({ detail: { error: "Unauthorized: missing or invalid API key." } }, 401);
    const outcome = await testTavilyAccount(ctx());
    expect(outcome).toEqual({
      ok: false,
      method: TAVILY_ACCOUNT_TEST_METHOD,
      reason: "auth",
      message: "HTTP 401: Unauthorized: missing or invalid API key.",
    });
  });
});
