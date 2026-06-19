import { beforeEach, describe, expect, it } from "vitest";
import type { GatewayClient } from "./client";
import { invalidateProviderAccounts, loadProviderAccounts } from "./providerAccounts";

function fakeGw(providers: unknown[]): GatewayClient {
  return {
    status: "connected",
    request: async (method: string) =>
      method === "onboard.status"
        ? { ok: true, payload: { providers } }
        : { ok: false },
  } as unknown as GatewayClient;
}

const account = (email: string, planLabel: string) => ({
  provider: "anthropic",
  profileSource: "oauth" as const,
  email,
  planLabel,
  fetchedAt: 0,
});

describe("loadProviderAccounts per-profile de-collapse", () => {
  beforeEach(() => invalidateProviderAccounts());

  it("keeps EVERY connected account in byProfile (two Anthropic accounts survive)", async () => {
    const gw = fakeGw([
      { id: "anthropic:default", provider: "anthropic", account: account("primary@example.com", "Claude Max 20x") },
      { id: "anthropic:work", provider: "anthropic", account: account("work@acme.io", "Claude Pro") },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });

    expect(data).toBeTruthy();
    expect(Object.keys(data!.byProfile).sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(data!.byProfile["anthropic:default"]?.email).toBe("primary@example.com");
    expect(data!.byProfile["anthropic:work"]?.email).toBe("work@acme.io");
    // The account is tagged with its profile id so a chip can match it back.
    expect(data!.byProfile["anthropic:work"]?.profileId).toBe("anthropic:work");
    // byProvider stays the single-account compat view (last wins).
    expect(Object.keys(data!.byProvider)).toEqual(["anthropic"]);
  });
});
