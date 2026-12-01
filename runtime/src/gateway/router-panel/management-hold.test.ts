import { afterEach, describe, expect, it, vi } from "vitest";
import {
  guardRouterManagementFetch,
  resetRouterManagementHoldsForTests,
  ROUTER_REJECTED_KEY_HOLD_MS,
  ROUTER_REJECTED_KEY_MIN_BACKOFF_MS,
  routerManagementHeldUntil,
  routerManagementHoldMs,
} from "./management-hold.js";

const MANAGEMENT_KEY = "test-management-key"; // secret-scan-ok: inert fixture
const OTHER_KEY = "test-management-key-2"; // secret-scan-ok: inert fixture
const NOW = Date.parse("2026-11-30T17:00:00Z");
const URL_ = "https://router.example.test/v8/management/credentials";

function answering(status: number, body: string) {
  return vi.fn(async () => new Response(JSON.stringify({ error: body }), { status }));
}

afterEach(() => {
  resetRouterManagementHoldsForTests();
});

describe("how long a refusal holds the management key", () => {
  it("holds a wrong key (401) and a plain 403 for a day", () => {
    expect(routerManagementHoldMs(401, "invalid management key")).toBe(ROUTER_REJECTED_KEY_HOLD_MS);
    expect(routerManagementHoldMs(403, "remote management disabled")).toBe(ROUTER_REJECTED_KEY_HOLD_MS);
    expect(ROUTER_REJECTED_KEY_HOLD_MS).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000);
  });

  it("waits out the router's lock-out, never less than 30 minutes", () => {
    expect(routerManagementHoldMs(403, "IP banned due to too many failed attempts. Try again in 29m12s")).toBe(
      (29 * 60 + 12) * 1000 + 60_000,
    );
    expect(routerManagementHoldMs(403, "IP banned due to too many failed attempts. Try again in 4m0s")).toBe(
      ROUTER_REJECTED_KEY_MIN_BACKOFF_MS,
    );
    expect(routerManagementHoldMs(403, "IP banned due to too many failed attempts. Try again in 1h2m3s")).toBe(
      (3600 + 120 + 3) * 1000 + 60_000,
    );
    expect(ROUTER_REJECTED_KEY_MIN_BACKOFF_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });

  it("holds nothing for any other answer", () => {
    for (const status of [200, 404, 429, 500, 501]) {
      expect(routerManagementHoldMs(status, "x")).toBeUndefined();
    }
  });
});

describe("the guarded management fetch", () => {
  it("sends the key once after a refusal, then answers the refusal itself until the hold ends", async () => {
    const fetchFn = answering(401, "invalid management key");
    let now = NOW;
    const guard = guardRouterManagementFetch({
      provider: "cliproxy",
      managementKey: MANAGEMENT_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => now,
    });
    expect((await guard.fetchFn(URL_)).status).toBe(401);
    expect(guard.heldUntil()).toBe(NOW + ROUTER_REJECTED_KEY_HOLD_MS);
    for (let i = 0; i < 10; i++) {
      now += 60_000;
      const held = await guard.fetchFn(URL_);
      expect(held.status).toBe(401);
      expect(await held.text()).toMatch(/invalid management key/u);
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
    now = NOW + ROUTER_REJECTED_KEY_HOLD_MS;
    expect(guard.heldUntil()).toBeUndefined();
    await guard.fetchFn(URL_);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("keeps the router's lock-out answer while it waits", async () => {
    const fetchFn = answering(403, "IP banned due to too many failed attempts. Try again in 29m12s");
    const guard = guardRouterManagementFetch({
      provider: "cliproxy",
      managementKey: MANAGEMENT_KEY,
      fetchFn: fetchFn as unknown as typeof fetch,
      now: () => NOW,
    });
    await guard.fetchFn(URL_);
    const held = await guard.fetchFn(URL_);
    expect(held.status).toBe(403);
    expect(await held.text()).toMatch(/banned/u);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("is shared by every read of the same router and key, and a new key reads at once", async () => {
    const refused = answering(401, "invalid management key");
    const first = guardRouterManagementFetch({
      provider: "cliproxy",
      managementKey: MANAGEMENT_KEY,
      fetchFn: refused as unknown as typeof fetch,
      now: () => NOW,
    });
    await first.fetchFn(URL_);
    const ok = vi.fn(async () => new Response("{}", { status: 200 }));
    const sameKey = guardRouterManagementFetch({
      provider: "CLIProxy",
      managementKey: MANAGEMENT_KEY,
      fetchFn: ok as unknown as typeof fetch,
      now: () => NOW,
    });
    expect((await sameKey.fetchFn(URL_)).status).toBe(401);
    expect(ok).not.toHaveBeenCalled();
    const newKey = guardRouterManagementFetch({
      provider: "cliproxy",
      managementKey: OTHER_KEY,
      fetchFn: ok as unknown as typeof fetch,
      now: () => NOW,
    });
    expect((await newKey.fetchFn(URL_)).status).toBe(200);
    const otherRouter = guardRouterManagementFetch({
      provider: "cliproxy-2",
      managementKey: MANAGEMENT_KEY,
      fetchFn: ok as unknown as typeof fetch,
      now: () => NOW,
    });
    expect((await otherRouter.fetchFn(URL_)).status).toBe(200);
    expect(ok).toHaveBeenCalledTimes(2);
  });

  it("holds nothing on a success or another failure", async () => {
    for (const status of [200, 500, 501, 404]) {
      const fetchFn = answering(status, "x");
      const guard = guardRouterManagementFetch({
        provider: "cliproxy",
        managementKey: MANAGEMENT_KEY,
        fetchFn: fetchFn as unknown as typeof fetch,
        now: () => NOW,
      });
      await guard.fetchFn(URL_);
      await guard.fetchFn(URL_);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(routerManagementHeldUntil("cliproxy", MANAGEMENT_KEY, NOW)).toBeUndefined();
    }
  });
});
