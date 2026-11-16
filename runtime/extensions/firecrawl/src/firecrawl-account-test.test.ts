import { afterEach, describe, expect, it, vi } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../../test/helpers/extensions/web-search-wire.js";
import { FIRECRAWL_ACCOUNT_TEST_METHOD, testFirecrawlAccount } from "./firecrawl-account-test.js";
import { createFirecrawlWebSearchProvider } from "./firecrawl-search-provider.js";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return { ...actual, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
});

const KEY = "fixture-firecrawl-test-key"; // secret-scan-ok: inert fixture
const ctx = () => ({ connection: { apiKey: KEY }, signal: new AbortController().signal, timeoutSeconds: 15 });

describe("Test on a Firecrawl account checks the key with Firecrawl's free credit usage", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the Firecrawl search provider", () => {
    expect(createFirecrawlWebSearchProvider().testAccount).toBe(testFirecrawlAccount);
  });

  it("reads the credits the team has left", async () => {
    // Recorded shape of Firecrawl's GET /v2/team/credit-usage.
    const calls = installWireFetch({
      success: true,
      data: {
        remainingCredits: 1000,
        planCredits: 500000,
        billingPeriodStart: "2026-11-01T00:00:00Z",
        billingPeriodEnd: "2026-12-01T00:00:00Z",
      },
    });
    const outcome = await testFirecrawlAccount(ctx());
    expect(calls[0]?.url).toBe("https://api.firecrawl.dev/v2/team/credit-usage");
    expect(wireHeaders(calls[0]).authorization).toBe(`Bearer ${KEY}`);
    expect(outcome).toEqual({ ok: true, method: FIRECRAWL_ACCOUNT_TEST_METHOD, detail: "1,000 credits left" });
  });

  it("reads Firecrawl's refusal of a key in Firecrawl's words", async () => {
    installWireFetch({ success: false, error: "Unauthorized: Invalid token" }, 401);
    const outcome = await testFirecrawlAccount(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Unauthorized: Invalid token" });
  });
});
