import { beforeEach, describe, expect, it, vi } from "vitest";
import { installPwToolsCoreTestHooks, setPwToolsCoreCurrentPage } from "./pw-tools-core.test-harness.js";

installPwToolsCoreTestHooks();
let mod: typeof import("./pw-tools-core.quiet.js");

const OPTS = { cdpUrl: "http://127.0.0.1:1", targetId: "T1" };

describe("quietViaPlaywright", () => {
  beforeEach(async () => {
    vi.resetModules();
    mod = await import("./pw-tools-core.quiet.js");
  });

  it("sends the probe to the page with the clamped numbers and returns its answer", async () => {
    const evaluate = vi.fn(async () => ({ quiet: true, waitedMs: 412 }));
    setPwToolsCoreCurrentPage({ evaluate });
    expect(await mod.quietViaPlaywright({ ...OPTS, quietMs: 10, maxMs: 99_999 })).toEqual({
      quiet: true,
      waitedMs: 412,
    });
    expect(evaluate).toHaveBeenCalledWith(expect.any(Function), { quietMs: 50, maxMs: 5000 });
  });

  it("takes a page that navigated away while waiting as an answer, not an error", async () => {
    setPwToolsCoreCurrentPage({
      evaluate: async () => {
        throw new Error("Execution context was destroyed, most likely because of a navigation");
      },
    });
    expect(await mod.quietViaPlaywright(OPTS)).toMatchObject({ quiet: false });
  });

  it("gives up shortly past the cap when the page never answers", async () => {
    vi.useFakeTimers();
    try {
      setPwToolsCoreCurrentPage({ evaluate: () => new Promise(() => {}) });
      const done = mod.quietViaPlaywright({ ...OPTS, maxMs: 2000 });
      await vi.advanceTimersByTimeAsync(3000);
      expect(await done).toMatchObject({ quiet: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
