/**
 * The reload guard in `loadWithRetry` bounds recovery from a broken lazy
 * chunk. It got that bound wrong in two ways that only show up on a tab that
 * has already survived one failure, which is why the operator saw the raw
 * "Failed to fetch dynamically imported module" reach the error boundary
 * rather than the reload it was supposed to trigger (2026-08-23).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadWithRetry, type LoadWithRetryDeps } from "@/lib/lazyWithRetry";

// Two distinct factories: the guard is keyed on the factory source, so these
// must not share an allowance.
const routeA = () => Promise.reject(new Error("Failed to fetch dynamically imported module: A"));
const routeB = () => Promise.reject(new Error("Failed to fetch dynamically imported module: B"));

function harness(startAt = 1_000_000): {
  deps: LoadWithRetryDeps;
  reload: ReturnType<typeof vi.fn>;
  advance: (ms: number) => void;
} {
  let clock = startAt;
  const reload = vi.fn();
  return {
    reload,
    advance: (ms: number) => {
      clock += ms;
    },
    deps: {
      reload,
      now: () => clock,
      // No real waiting: the 400ms retry delay is not what these test.
      delay: async () => undefined,
    },
  };
}

/** `loadWithRetry` never resolves once it decides to reload. */
async function settled<T>(promise: Promise<T>): Promise<"pending" | { error: unknown }> {
  return await Promise.race([
    promise.then(() => "pending" as const).catch((error: unknown) => ({ error })),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 20)),
  ]);
}

beforeEach(() => {
  window.sessionStorage.clear();
});

describe("loadWithRetry reload guard", () => {
  it("reloads once for a failing module, then surfaces the real error", async () => {
    const { deps, reload } = harness();

    expect(await settled(loadWithRetry(routeA, deps))).toBe("pending");
    expect(reload).toHaveBeenCalledTimes(1);

    // Second attempt inside the window: no second reload, and the error the
    // import actually threw, not a substituted one.
    const outcome = await settled(loadWithRetry(routeA, deps));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      error: expect.objectContaining({ message: expect.stringContaining("module: A") }),
    });
  });

  it("does not let one module's exhausted reload block another's", async () => {
    // The guard used to be a single global key, so the first route to spend
    // its reload denied one to every other route for the rest of the session.
    const { deps, reload } = harness();

    await settled(loadWithRetry(routeA, deps));
    await settled(loadWithRetry(routeA, deps)); // A is now latched
    expect(reload).toHaveBeenCalledTimes(1);

    expect(await settled(loadWithRetry(routeB, deps))).toBe("pending");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("gives the same module a fresh attempt once the window has passed", async () => {
    // Without an expiry the flag was permanent for the session unless some
    // later lazy load happened to succeed and clear it, so a failure now
    // silently consumed the allowance for an unrelated failure later.
    const { deps, reload, advance } = harness();

    await settled(loadWithRetry(routeA, deps));
    expect(reload).toHaveBeenCalledTimes(1);
    await settled(loadWithRetry(routeA, deps));
    expect(reload).toHaveBeenCalledTimes(1);

    advance(60_001);
    expect(await settled(loadWithRetry(routeA, deps))).toBe("pending");
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("clears the guard when the module eventually loads", async () => {
    const { deps, reload } = harness();
    let broken = true;
    const flaky = () =>
      broken
        ? Promise.reject(new Error("Failed to fetch dynamically imported module: flaky"))
        : Promise.resolve({ default: "ok" });

    // Fails twice, so it spends its reload and writes its guard.
    expect(await settled(loadWithRetry(flaky, deps))).toBe("pending");
    expect(reload).toHaveBeenCalledTimes(1);
    const key = window.sessionStorage.key(0);
    expect(key).toMatch(/^lazyWithRetry:reloaded:/);

    // The chunk comes back; the guard must not outlive the failure.
    broken = false;
    await expect(loadWithRetry(flaky, deps)).resolves.toEqual({ default: "ok" });
    expect(window.sessionStorage.getItem(key!)).toBeNull();
  });

  it("still loads when session storage is unavailable", async () => {
    // Private windows and disabled site data throw on access. Bookkeeping must
    // never convert a successful import into a failure.
    const original = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    Object.defineProperty(window, "sessionStorage", {
      configurable: true,
      get() {
        throw new Error("site data disabled");
      },
    });
    try {
      const { deps } = harness();
      await expect(loadWithRetry(() => Promise.resolve({ default: "ok" }), deps)).resolves.toEqual({
        default: "ok",
      });
    } finally {
      if (original) Object.defineProperty(window, "sessionStorage", original);
    }
  });
});
