import { beforeEach, describe, expect, it } from "vitest";
import type { GatewayClient } from "./client";
import {
  getCachedProviderAccounts,
  invalidateProviderAccounts,
  loadProviderAccounts,
  type ProviderAccountsMap,
} from "./providerAccounts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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
      {
        id: "anthropic:default",
        provider: "anthropic",
        customName: "D2",
        account: account("primary@example.com", "Claude Max 20x"),
      },
      { id: "anthropic:work", provider: "anthropic", account: account("work@acme.io", "Claude Pro") },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });

    expect(data).toBeTruthy();
    expect(Object.keys(data!.byProfile).sort()).toEqual(["anthropic:default", "anthropic:work"]);
    expect(data!.byProfile["anthropic:default"]?.email).toBe("primary@example.com");
    expect(data!.byProfile["anthropic:default"]?.customName).toBe("D2");
    expect(data!.byProfile["anthropic:work"]?.email).toBe("work@acme.io");
    // The account is tagged with its profile id so a chip can match it back.
    expect(data!.byProfile["anthropic:work"]?.profileId).toBe("anthropic:work");
    // byProvider stays the single-account compat view (last wins).
    expect(Object.keys(data!.byProvider)).toEqual(["anthropic"]);
  });

  it("keeps a named API-key profile available without an OAuth account", async () => {
    const gw = fakeGw([
      {
        id: "openrouter:work",
        provider: "openrouter",
        type: "api_key",
        customName: "Work router",
      },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });

    expect(data!.byProfile["openrouter:work"]).toMatchObject({
      provider: "openrouter",
      profileSource: "api_key",
      customName: "Work router",
    });
  });

  it("captures EVERY configured provider id (incl. keyless/account-less) in providerIds", async () => {
    const gw = fakeGw([
      { id: "anthropic:default", provider: "anthropic", account: account("solo@example.com", "Pro") },
      // Keyless / account-less providers: still configured, must be recorded.
      { id: "cloud-ollama:config", provider: "cloud-ollama", type: "api_key" },
      { id: "xai:default", provider: "xai", type: "oauth" },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });

    expect(data!.providerIds.sort()).toEqual(["anthropic", "cloud-ollama", "xai"]);
    // ...even though only the account-bearing one is in byProfile/byProvider.
    expect(Object.keys(data!.byProvider)).toEqual(["anthropic"]);
  });

  it("does not let an invalidated in-flight account read replace the fresh result", async () => {
    const stale = deferred<{ ok: true; payload: { providers: unknown[] } }>();
    const fresh = deferred<{ ok: true; payload: { providers: unknown[] } }>();
    const request = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const staleLoad = loadProviderAccounts(gw, { force: true });

    invalidateProviderAccounts();
    const freshLoad = loadProviderAccounts(gw, { force: true });

    expect(request).toHaveBeenCalledTimes(2);
    fresh.resolve({
      ok: true,
      payload: {
        providers: [
          {
            id: "openai-codex:default",
            provider: "openai-codex",
            account: {
              provider: "openai-codex",
              profileSource: "oauth",
              planLabel: "ChatGPT Pro",
              fetchedAt: 2,
            },
          },
        ],
      },
    });
    const freshData = await freshLoad;
    expect(freshData?.byProfile["openai-codex:default"]?.fetchedAt).toBe(2);

    stale.resolve({ ok: true, payload: { providers: [] } });
    await expect(staleLoad).resolves.toBeNull();
    expect(getCachedProviderAccounts()).toBe(freshData as ProviderAccountsMap);
  });
});
