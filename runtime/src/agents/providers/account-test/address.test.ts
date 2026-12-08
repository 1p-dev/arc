import { describe, expect, it, vi } from "vitest";
import { ADDRESS_CHECK_METHOD, checkProviderAddress, NO_ADDRESS_METHOD } from "./address.js";

describe("the address check, for a provider with no test of its own", () => {
  it("counts any HTTP answer as the address answering, and sends no key", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    const outcome = await checkProviderAddress("https://api.example.test/v1", {
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(outcome).toEqual({ ok: true, method: ADDRESS_CHECK_METHOD, detail: "It answered with HTTP 401" });
    const init = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toBeUndefined();
  });

  it("says so when the address cannot be reached", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
    }) as unknown as typeof fetch;
    const outcome = await checkProviderAddress("http://127.0.0.1:11434", {
      signal: new AbortController().signal,
      fetchFn,
    });
    expect(outcome).toMatchObject({ ok: false, reason: "unreachable" });
    expect(outcome.ok === false && outcome.message).toContain("ECONNREFUSED");
  });

  it("says there is nothing to check when the provider has no address", async () => {
    const outcome = await checkProviderAddress(undefined, { signal: new AbortController().signal });
    expect(outcome).toMatchObject({ ok: false, reason: "unavailable", method: NO_ADDRESS_METHOD });
  });
});
