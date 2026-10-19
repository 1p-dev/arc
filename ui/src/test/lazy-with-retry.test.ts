/**
 * The reload guard in `loadWithRetry` bounds recovery from a broken lazy
 * chunk. It got that bound wrong in two ways that only show up on a tab that
 * has already survived one failure, which is why the operator saw the raw
 * "Failed to fetch dynamically imported module" reach the error boundary
 * rather than the reload it was supposed to trigger (2026-08-23).
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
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

/**
 * A component loaded with plain `React.lazy` has no recovery at all: after a
 * deploy its chunk is gone, the import rejects, and the error unmounts the
 * app. In a browser tab that is a reload away; in an installed PWA there is no
 * reload button, so the operator has to restart the app. The project page's
 * panels and the file viewer's media viewers were loaded that way. Every lazy
 * component goes through `lazyWithRetry`, and this keeps it so.
 */
describe("lazy components", () => {
  // Read from the package root rather than import.meta.url: this suite runs
  // under jsdom, where import.meta.url is not a file: URL.
  const srcRoot = path.join(process.cwd(), "src");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "test" ? [] : sourceFiles(full);
      if (!/\.tsx?$/.test(entry.name) || /\.(test|spec)\.tsx?$/.test(entry.name)) return [];
      return [full];
    });
  }

  it("is scanning the source it means to", () => {
    const files = sourceFiles(srcRoot).map((file) => path.relative(srcRoot, file));
    expect(files).toContain(path.join("lib", "lazyWithRetry.ts"));
    expect(files).toContain("App.tsx");
  });

  it("all load through lazyWithRetry, never plain React.lazy", () => {
    // Over a thousand files and a quarter of a million lines. Splitting every
    // file and building a record per line took 0.8 s here and 18 s on a loaded
    // battery runner, past vitest's 5 s (ui lane, v4.0.9). A file with no
    // `lazy(` anywhere cannot hold an offending line, so only files with one
    // are split.
    const offenders = sourceFiles(srcRoot).flatMap((file) => {
      const relative = path.relative(srcRoot, file);
      if (relative === path.join("lib", "lazyWithRetry.ts")) return [];
      const text = readFileSync(file, "utf8");
      if (!/lazy\s*\(/.test(text)) return [];
      return text
        .split("\n")
        .flatMap((line, index) =>
          /(^|[^\w.])(React\.)?lazy\s*\(/.test(line) && !/^\s*(\/\/|\*)/.test(line) ? [`${relative}:${index + 1}`] : [],
        );
    });
    expect(offenders).toEqual([]);
  });
});
