import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isGatewayReadinessPublished, waitForPublishedBootWindowToClear } from "./boot-window.js";

/**
 * The boot window keyed on PUBLISHED readiness.
 *
 * Since #878 the gateway writes its readiness only once the boot steps have
 * closed, while `__gatewayReady` flips at the catalogue load, half way through
 * the boot. Work that must not compete with the boot steps at all (the first
 * walk of a file watcher's tree) waits for the published state instead.
 */

const saved = new Map<string, unknown>();

beforeEach(() => {
  vi.useFakeTimers();
  const g = globalThis as Record<string, unknown>;
  for (const key of ["__gatewayWarmupState", "__gatewayReady"]) {
    saved.set(key, g[key]);
    delete g[key];
  }
});

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  for (const [key, value] of saved) {
    if (value === undefined) {
      delete g[key];
    } else {
      g[key] = value;
    }
  }
  saved.clear();
  vi.useRealTimers();
});

describe("isGatewayReadinessPublished", () => {
  it("reads the published warm-up state, not the catalogue flag", () => {
    const g = globalThis as Record<string, unknown>;
    g.__gatewayReady = true;
    expect(isGatewayReadinessPublished()).toBe(false);
    g.__gatewayWarmupState = { status: "starting" };
    expect(isGatewayReadinessPublished()).toBe(false);
    g.__gatewayWarmupState = { status: "ready" };
    expect(isGatewayReadinessPublished()).toBe(true);
  });
});

describe("waitForPublishedBootWindowToClear", () => {
  it("holds past the catalogue flag and resolves once readiness is published and the loop is quiet", async () => {
    const g = globalThis as Record<string, unknown>;
    g.__gatewayReady = true;
    let result: { waitedMs: number; reason: string } | undefined;
    void waitForPublishedBootWindowToClear({ readyPollMs: 100, lagProbeMs: 10 }).then((wait) => (result = wait));

    await vi.advanceTimersByTimeAsync(5_000);
    expect(result).toBeUndefined();

    g.__gatewayWarmupState = { status: "ready" };
    await vi.advanceTimersByTimeAsync(500);
    expect(result?.reason).toBe("ready");
    expect(result?.waitedMs).toBeGreaterThanOrEqual(5_000);
  });

  it("is capped: an unpublished readiness releases the wait at the cap", async () => {
    let result: { waitedMs: number; reason: string } | undefined;
    void waitForPublishedBootWindowToClear({ readyPollMs: 100, readyCapMs: 2_000, lagProbeMs: 10 }).then(
      (wait) => (result = wait),
    );

    await vi.advanceTimersByTimeAsync(1_900);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(result?.reason).toBe("ready-cap");
  });
});
