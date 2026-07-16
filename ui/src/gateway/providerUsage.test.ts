import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "./client";
import {
  getCachedProviderHealth,
  getCachedProviderUsage,
  invalidateProviderUsage,
  loadProviderHealth,
  loadProviderUsage,
  type ProviderHealthSummary,
  type ProviderUsageSummary,
} from "./providerUsage";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function gateway(summary: ProviderHealthSummary) {
  return {
    status: "connected",
    request: vi.fn(async () => ({ ok: true, payload: summary })),
  } as unknown as GatewayClient & { request: ReturnType<typeof vi.fn> };
}

beforeEach(() => invalidateProviderUsage());

describe("provider health cache", () => {
  it("deduplicates dashboard and Settings reads within the cache window", async () => {
    const summary: ProviderHealthSummary = { updatedAt: Date.now(), issues: [] };
    const gw = gateway(summary);

    await expect(loadProviderHealth(gw)).resolves.toBe(summary);
    await expect(loadProviderHealth(gw)).resolves.toBe(summary);

    expect(gw.request).toHaveBeenCalledTimes(1);
    expect(gw.request).toHaveBeenCalledWith("providers.health", {});
  });

  it("does not let an invalidated in-flight health read replace the fresh result", async () => {
    const stale = deferred<{ ok: true; payload: ProviderHealthSummary }>();
    const fresh = deferred<{ ok: true; payload: ProviderHealthSummary }>();
    const request = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const staleSummary: ProviderHealthSummary = {
      updatedAt: 1,
      issues: [],
    };
    const freshSummary: ProviderHealthSummary = {
      updatedAt: 2,
      issues: [],
    };

    const staleLoad = loadProviderHealth(gw, { force: true });
    invalidateProviderUsage();
    const freshLoad = loadProviderHealth(gw, { force: true });

    expect(request).toHaveBeenCalledTimes(2);
    fresh.resolve({ ok: true, payload: freshSummary });
    await expect(freshLoad).resolves.toBe(freshSummary);
    stale.resolve({ ok: true, payload: staleSummary });
    await expect(staleLoad).resolves.toBeNull();
    expect(getCachedProviderHealth()).toBe(freshSummary);
  });
});

describe("provider usage cache", () => {
  it("supersedes an in-flight read when credentials change", async () => {
    const stale = deferred<{ ok: true; payload: ProviderUsageSummary }>();
    const fresh = deferred<{ ok: true; payload: ProviderUsageSummary }>();
    const request = vi.fn().mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise);
    const gw = { status: "connected", request } as unknown as GatewayClient;
    const staleSummary: ProviderUsageSummary = {
      updatedAt: 1,
      providers: [{ provider: "openai-codex", displayName: "ChatGPT", windows: [], error: "Signed out" }],
    };
    const freshSummary: ProviderUsageSummary = {
      updatedAt: 2,
      providers: [{ provider: "openai-codex", displayName: "ChatGPT", windows: [] }],
    };

    const staleLoad = loadProviderUsage(gw, { force: true });
    invalidateProviderUsage();
    const freshLoad = loadProviderUsage(gw, { force: true });

    expect(request).toHaveBeenCalledTimes(2);
    fresh.resolve({ ok: true, payload: freshSummary });
    await expect(freshLoad).resolves.toBe(freshSummary);
    stale.resolve({ ok: true, payload: staleSummary });
    await expect(staleLoad).resolves.toBeNull();
    expect(getCachedProviderUsage()).toBe(freshSummary);
  });
});
