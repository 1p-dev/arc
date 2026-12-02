import { beforeEach, describe, expect, it } from "vitest";
import type { GatewayClient } from "./client";
import {
  allAccountsOperatorDisabled,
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

  it("tracks EVERY stored profile (including unnamed and disabled API keys) and usageKinds in profiles/usageKinds", async () => {
    const now = Date.UTC(2026, 10, 30, 22, 0, 0);
    const gw = fakeGw([
      {
        id: "player-one-provider:default",
        provider: "player-one-provider",
        source: "profile",
        type: "api_key",
        preview: "Vault key",
        usageKind: "cpa-key-billing",
        usageLabel: "Player One",
      },
      {
        id: "player-one-provider:work",
        provider: "player-one-provider",
        source: "profile",
        type: "api_key",
        customName: "Work key",
        disabled: { until: null, setAt: now - 1000 },
        preview: "Vault key",
        usageKind: "cpa-key-billing",
        usageLabel: "Player One",
      },
      {
        id: "kimi:default",
        provider: "kimi",
        source: "profile",
        type: "api_key",
        preview: "Vault key",
      },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });

    expect(Object.keys(data!.profiles ?? {}).sort()).toEqual([
      "kimi:default",
      "player-one-provider:default",
      "player-one-provider:work",
    ]);
    // Unnamed keys stay out of byProfile (unchanged contract), but are present in profiles.
    expect(data!.byProfile["player-one-provider:default"]).toBeUndefined();
    expect(data!.byProfile["player-one-provider:work"]?.customName).toBe("Work key");
    expect(data!.usageKinds?.["player-one-provider"]).toEqual({
      usageKind: "cpa-key-billing",
      displayName: "Player One",
    });
    // Because profiles includes the live unnamed key, disabling only the named sibling is NOT all-disabled.
    expect(
      allAccountsOperatorDisabled(data, (provider) => provider === "player-one-provider", now),
    ).toBe(false);
  });

  it("keeps routerUpstreams for enabled linked routers and strips them when switched off", async () => {
    const gw = fakeGw([
      {
        id: "cliproxy:default",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        usageKind: "router-accounts",
        usageLabel: "CLIProxyAPI",
        routerUpstreams: [
          { id: "claude-code", company: "anthropic", kind: "subscription", label: "Claude Code" },
          { id: "codex", company: "openai", kind: "subscription", label: "Codex", plan: "plus" },
        ],
      },
      {
        id: "off-router:default",
        provider: "off-router",
        source: "profile",
        type: "api_key",
        providerSwitchedOff: true,
        usageKind: "router-accounts",
        usageLabel: "Off Router",
        routerUpstreams: [{ id: "grok", company: "xai", kind: "subscription", label: "Grok" }],
      },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });
    expect(data!.routerUpstreams?.cliproxy).toEqual([
      { id: "claude-code", company: "anthropic", kind: "subscription", label: "Claude Code" },
      { id: "codex", company: "openai", kind: "subscription", label: "Codex", plan: "plus" },
    ]);
    expect(data!.routerUpstreams?.["off-router"]).toBeUndefined();
    expect(data!.usageKinds?.["off-router"]).toBeUndefined();
  });

  it("parses S6 routerAccount onto both profiles and byProfile, dropping malformed entries without a prefix", async () => {
    const gw = fakeGw([
      {
        id: "cliproxy:default",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        usageKind: "router-accounts",
        usageLabel: "CLIProxyAPI",
      },
      {
        id: "cliproxy:d2",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: {
          prefix: "d2",
          type: "claude",
          label: "d2@example.com",
          plan: "max",
          from: "cliproxy:default",
        },
      },
      {
        id: "cliproxy:off",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: {
          prefix: "off",
          type: "codex",
          plan: "plus",
          disabledInRouter: true,
          from: "cliproxy:default",
        },
      },
      {
        id: "cliproxy:idle",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: {
          prefix: "idle",
          ref: "ca70a1b2c3d4e5f6",
          type: "antigravity",
          notServing: true,
          from: "cliproxy:default",
        },
      },
      {
        id: "cliproxy:bad",
        provider: "cliproxy",
        source: "profile",
        type: "api_key",
        routerAccount: { type: "claude", label: "missing-prefix" },
      },
    ]);

    const data = await loadProviderAccounts(gw, { force: true });
    expect(data!.profiles?.["cliproxy:d2"]?.routerAccount).toEqual({
      prefix: "d2",
      type: "claude",
      label: "d2@example.com",
      plan: "max",
      from: "cliproxy:default",
    });
    // Even without `account` or `customName`, a derived profile enters byProfile with its routerAccount facts.
    expect(data!.byProfile["cliproxy:d2"]?.routerAccount).toEqual({
      prefix: "d2",
      type: "claude",
      label: "d2@example.com",
      plan: "max",
      from: "cliproxy:default",
    });
    expect(data!.profiles?.["cliproxy:off"]?.routerAccount?.disabledInRouter).toBe(true);
    expect(data!.byProfile["cliproxy:off"]?.routerAccount?.disabledInRouter).toBe(true);
    expect(data!.profiles?.["cliproxy:idle"]?.routerAccount?.notServing).toBe(true);
    expect(data!.byProfile["cliproxy:idle"]?.routerAccount?.notServing).toBe(true);
    // Malformed routerAccount (no prefix) is ignored and stays out of byProfile.
    expect(data!.profiles?.["cliproxy:bad"]?.routerAccount).toBeUndefined();
    expect(data!.byProfile["cliproxy:bad"]).toBeUndefined();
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
