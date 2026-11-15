import { afterEach, describe, expect, it } from "vitest";
import { installWireFetch, restoreWireFetch, wireHeaders } from "../../test/helpers/extensions/web-search-wire.js";
import { FAL_ACCOUNT_TEST_METHOD, testFalAccount } from "./account-test.js";
import { buildFalImageGenerationProvider } from "./image-generation-provider.js";

const KEY = "fixture-fal-test-key"; // secret-scan-ok: inert fixture
const ctx = (baseUrl?: string) => ({
  connection: { apiKey: KEY, ...(baseUrl ? { baseUrl } : {}) },
  signal: new AbortController().signal,
  timeoutSeconds: 15,
});

describe("Test on a fal account checks the key with fal's account endpoint", () => {
  afterEach(() => restoreWireFetch());

  it("is offered by the fal image provider", () => {
    expect(buildFalImageGenerationProvider().testAccount).toBe(testFalAccount);
  });

  it("reads the balance for a key that may read billing", async () => {
    const calls = installWireFetch({ username: "my-team", credits: { current_balance: 24.5, currency: "USD" } });
    const outcome = await testFalAccount(ctx("https://fal.run"));
    expect(calls[0]?.url).toBe("https://api.fal.ai/v1/account/billing?expand=credits");
    expect(wireHeaders(calls[0]).authorization).toBe(`Key ${KEY}`);
    expect(outcome).toEqual({ ok: true, method: FAL_ACCOUNT_TEST_METHOD, detail: "Balance 24.50 USD" });
  });

  it("passes a key fal knows that may not read billing (403)", async () => {
    installWireFetch({ error: { type: "authorization_error", message: "Access denied" } }, 403);
    const outcome = await testFalAccount(ctx());
    expect(outcome).toEqual({
      ok: true,
      method: FAL_ACCOUNT_TEST_METHOD,
      detail: "fal recognised the key; it may not read billing",
    });
  });

  it("fails a 403 that is not fal's own answer (a proxy or a firewall)", async () => {
    installWireFetch({ message: "Forbidden" }, 403);
    const outcome = await testFalAccount(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth" });
  });

  it("reads a key fal does not know (401) as refused, in fal's words", async () => {
    installWireFetch({ error: { type: "authorization_error", message: "Authentication required" } }, 401);
    const outcome = await testFalAccount(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Authentication required" });
  });

  it("never sends the key of a connection on another address to fal's platform API", async () => {
    const calls = installWireFetch({});
    expect(await testFalAccount(ctx("https://fal-proxy.example.test"))).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});
