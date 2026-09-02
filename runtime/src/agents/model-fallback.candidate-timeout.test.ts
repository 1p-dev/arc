import { afterEach, describe, expect, it, vi } from "vitest";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

// #43: non-primary fallback candidates get a wall-clock bound so a hanging
// provider can't burn the full inner timeout and stack into 10+ minute latency.
// The primary candidate is never bounded here.

const ENV = "OPENCLAW_FALLBACK_CANDIDATE_TIMEOUT_MS";

afterEach(() => {
  delete process.env[ENV];
  vi.restoreAllMocks();
});

/** A run that never resolves on its own; rejects (AbortError) only when its signal aborts. */
function hangingRun(opts?: { signal?: AbortSignal }): Promise<string> {
  return new Promise<string>((_resolve, reject) => {
    opts?.signal?.addEventListener("abort", () => {
      const e = new Error("request aborted");
      e.name = "AbortError";
      reject(e);
    });
  });
}

describe("model fallback per-candidate timeout (#43)", () => {
  it("bounds a hanging NON-primary candidate and moves to the next", async () => {
    process.env[ENV] = "20"; // 20ms bound for the test
    const seen: string[] = [];
    const run = vi.fn(
      async (provider: string, model: string, options?: { signal?: AbortSignal }) => {
        seen.push(`${provider}/${model}`);
        if (provider === "p1") throw new Error("primary down"); // generic -> continue
        if (provider === "p2") return hangingRun(options); // hangs -> bounded -> abort
        if (provider === "p3") return "ok-p3";
        throw new Error(`unexpected ${provider}/${model}`);
      },
    );

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "p1",
      model: "m1",
      fallbacksOverride: ["p2/m2", "p3/m3"],
      run,
    });

    expect(result.result).toBe("ok-p3");
    expect(seen).toEqual(["p1/m1", "p2/m2", "p3/m3"]);
  });

  it("moves on when an aborted candidate resolves with a timeout result", async () => {
    process.env[ENV] = "20";
    const seen: string[] = [];
    const run = vi.fn(
      async (provider: string, model: string, options?: { signal?: AbortSignal }) => {
        seen.push(`${provider}/${model}`);
        if (provider === "p1") throw new Error("primary down");
        if (provider === "p2") {
          return await new Promise<{ model: string; stopReason?: string }>((resolve) => {
            options?.signal?.addEventListener("abort", () => {
              resolve({ model: "timed-out-p2", stopReason: "timeout" });
            });
          });
        }
        return { model: "answered-p3" };
      },
    );

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "p1",
      model: "m1",
      fallbacksOverride: ["p2/m2", "p3/m3"],
      run,
    });

    expect(result.result).toEqual({ model: "answered-p3" });
    expect(seen).toEqual(["p1/m1", "p2/m2", "p3/m3"]);
  });

  it("does NOT pass a candidate-timeout signal to the primary candidate", async () => {
    process.env[ENV] = "20";
    let primaryGotSignal: boolean | undefined;
    const run = vi.fn(
      async (provider: string, _model: string, options?: { signal?: AbortSignal }) => {
        if (provider === "p1") {
          primaryGotSignal = Boolean(options?.signal);
          return "ok-primary";
        }
        throw new Error(`unexpected ${provider}`);
      },
    );

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "p1",
      model: "m1",
      fallbacksOverride: ["p2/m2"],
      run,
    });

    expect(result.result).toBe("ok-primary");
    expect(primaryGotSignal).toBe(false); // primary is never bounded
  });

  it("still stops on a real user AbortError (not treated as a candidate timeout)", async () => {
    process.env[ENV] = "5000"; // long bound so our timer never fires
    const run = vi.fn(async (provider: string) => {
      if (provider === "p1") {
        const e = new Error("user aborted");
        e.name = "AbortError";
        throw e; // simulates user abort surfacing from the run fn
      }
      return "should-not-reach";
    });

    await expect(
      runWithModelFallback({
        cfg: makeModelFallbackCfg(),
        provider: "p1",
        model: "m1",
        fallbacksOverride: ["p2/m2"],
        run,
      }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1); // fallback NOT attempted
  });

  it("disables the bound when set to 0", async () => {
    process.env[ENV] = "0";
    let secondGotSignal: boolean | undefined;
    const run = vi.fn(
      async (provider: string, _model: string, options?: { signal?: AbortSignal }) => {
        if (provider === "p1") throw new Error("primary down");
        secondGotSignal = Boolean(options?.signal);
        return "ok-p2";
      },
    );

    const result = await runWithModelFallback({
      cfg: makeModelFallbackCfg(),
      provider: "p1",
      model: "m1",
      fallbacksOverride: ["p2/m2"],
      run,
    });

    expect(result.result).toBe("ok-p2");
    expect(secondGotSignal).toBe(false); // no bound -> no candidate signal
  });
});
