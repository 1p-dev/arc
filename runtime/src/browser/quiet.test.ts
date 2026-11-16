/**
 * The page's DOM quiet: the settle after typing waits for a live search's re-render to end,
 * and never past its cap. The page's `MutationObserver` and clock are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clampQuiet, QUIET_MAX_MS, QUIET_MS, quietProbeInPage } from "./quiet.js";

let mutate: () => void = () => {};
let observed: unknown[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  observed = [];
  class FakeObserver {
    constructor(callback: () => void) {
      mutate = callback;
    }
    observe(...args: unknown[]) {
      observed.push(args);
    }
    disconnect() {
      mutate = () => {};
    }
  }
  vi.stubGlobal("MutationObserver", FakeObserver);
  vi.stubGlobal("document", { id: "document" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("quietProbeInPage", () => {
  const options = { quietMs: QUIET_MS, maxMs: QUIET_MAX_MS };

  it("watches the whole document for every kind of change", async () => {
    const done = quietProbeInPage(options);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await done;
    expect(observed).toEqual([
      [{ id: "document" }, { subtree: true, childList: true, attributes: true, characterData: true }],
    ]);
  });

  it("is quiet after 300 ms with nothing changing", async () => {
    const done = quietProbeInPage(options);
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    expect(await done).toEqual({ quiet: true, waitedMs: QUIET_MS });
  });

  it("waits out a re-render that ends within the cap: each change starts the quiet again", async () => {
    let result: unknown;
    void quietProbeInPage(options).then((value) => {
      result = value;
    });
    // The live search re-renders at 200, 450 and 700 ms: never 300 ms apart.
    for (const at of [200, 250, 250]) {
      await vi.advanceTimersByTimeAsync(at);
      mutate();
    }
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ quiet: true, waitedMs: 700 + QUIET_MS });
  });

  it("gives up at the cap on a page that never stops changing", async () => {
    let result: unknown;
    void quietProbeInPage(options).then((value) => {
      result = value;
    });
    for (let elapsed = 0; elapsed < QUIET_MAX_MS; elapsed += 100) {
      await vi.advanceTimersByTimeAsync(100);
      mutate();
    }
    expect(result).toEqual({ quiet: false, waitedMs: QUIET_MAX_MS });
  });
});

describe("clampQuiet", () => {
  it("defaults to 300 ms of quiet and a 2 s cap", () => {
    expect(clampQuiet({})).toEqual({ quietMs: 300, maxMs: 2000 });
  });

  it("keeps a caller's numbers inside what a settle may wait", () => {
    expect(clampQuiet({ quietMs: 1, maxMs: 1 })).toEqual({ quietMs: 50, maxMs: 50 });
    expect(clampQuiet({ quietMs: 99_999, maxMs: 99_999 })).toEqual({ quietMs: 2000, maxMs: 5000 });
    expect(clampQuiet({ quietMs: "x", maxMs: Number.NaN })).toEqual({ quietMs: 300, maxMs: 2000 });
  });
});
