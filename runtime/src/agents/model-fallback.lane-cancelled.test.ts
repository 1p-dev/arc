import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
  isCommandLaneCancelled,
} from "../process/command-queue.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { MODEL_CONTEXT_TOKEN_CACHE } from "./context-cache.js";
import {
  createProviderAccountFailureReporter,
  isAbortLikeError,
  providerAccountFailureTesting,
} from "./cooldown/provider-account-failure.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeConnectedModelFallbackCfg, makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

// A turn whose queue slot was cleared by a newer message (an interrupt), or withdrawn by its caller, was cancelled
// before it ran. On 18 Dec 2026 such turns were read as a failure of the pinned model and run again, whole, on the
// next model in the chain. A cancel ends the walk, cools nothing and says what happened.

const LANE = "session:agent:helper:subagent:a2a-0000";

function walk(firstError: Error) {
  const seen: string[] = [];
  const run = vi.fn(async (provider: string, model: string) => {
    seen.push(`${provider}/${model}`);
    if (provider === "p1") {
      throw firstError;
    }
    return `ok-${provider}`;
  });
  const result = runWithModelFallback({
    cfg: makeModelFallbackCfg(),
    provider: "p1",
    model: "m1",
    fallbacksOverride: ["p2/m2"],
    run,
  });
  return { result, seen, run };
}

describe("a cancelled turn is never run again on another model", () => {
  it("ends the walk when the turn's queue slot was cleared: no second candidate, no use of the next model", async () => {
    const { result, seen } = walk(new CommandLaneClearedError(LANE));
    await expect(result).rejects.toBeInstanceOf(CommandLaneClearedError);
    expect(seen).toEqual(["p1/m1"]);
  });

  it("ends the walk the same way when its caller withdrew it", async () => {
    const { result, seen } = walk(new CommandLaneWithdrawnError(LANE));
    await expect(result).rejects.toBeInstanceOf(CommandLaneWithdrawnError);
    expect(seen).toEqual(["p1/m1"]);
  });

  it("ends the walk for a cancel that also carries a provider status, which the abort check alone would miss", async () => {
    // A status turns the error into a failover reason, so only the candidate runner's own cancel check stops it.
    const { result, seen } = walk(Object.assign(new CommandLaneClearedError(LANE), { status: 503 }));
    await expect(result).rejects.toBeInstanceOf(CommandLaneClearedError);
    expect(seen).toEqual(["p1/m1"]);
  });

  it("still falls back on a real provider error", async () => {
    const { result, seen } = walk(new Error("upstream 500"));
    await expect(result).resolves.toMatchObject({ result: "ok-p2" });
    expect(seen).toEqual(["p1/m1", "p2/m2"]);
  });

  it("ends the walk for a cancel wrapped in another error's cause", async () => {
    const wrapped = new Error("run failed", {
      cause: new Error("attempt failed", { cause: new CommandLaneClearedError(LANE) }),
    });
    const { result, seen } = walk(wrapped);
    await expect(result).rejects.toBe(wrapped);
    expect(seen).toEqual(["p1/m1"]);
  });

  it("follows causes safely: a cycle or a chain past the depth cap is not a cancel", () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(isCommandLaneCancelled(cyclic)).toBe(false);
    let deep: unknown = new CommandLaneClearedError(LANE);
    for (let i = 0; i < 20; i += 1) {
      deep = { cause: deep };
    }
    expect(isCommandLaneCancelled(deep)).toBe(false);
  });

  it("ends the walk when the compaction before an undersized fallback is cancelled in the session lane", async () => {
    // openai/gpt-4.1-mini is limited; anthropic/claude-haiku-3-5 and google/large-context are both too small for the
    // thread. The first compaction is cancelled in the session lane: the walk must end there, not compact for the next.
    MODEL_CONTEXT_TOKEN_CACHE.set("claude-haiku-3-5", 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("google/large-context", 8_000);
    try {
      const run = vi.fn(async (provider: string, model: string) => {
        throw new FailoverError(`rate limited ${provider}/${model}`, {
          reason: "rate_limit",
          provider,
          model,
          status: 429,
        });
      });
      const beforeUndersizedCandidate = vi.fn(async () => {
        throw new CommandLaneClearedError(LANE);
      });
      await expect(
        runWithModelFallback({
          cfg: makeConnectedModelFallbackCfg({
            agents: {
              defaults: {
                model: {
                  primary: "openai/gpt-4.1-mini",
                  fallbacks: ["anthropic/claude-haiku-3-5", "google/large-context"],
                },
              },
            },
          } as never),
          provider: "openai",
          model: "gpt-4.1-mini",
          sessionInputTokens: 180_000,
          beforeUndersizedCandidate,
          run,
        }),
      ).rejects.toBeInstanceOf(CommandLaneClearedError);
      expect(beforeUndersizedCandidate).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      MODEL_CONTEXT_TOKEN_CACHE.delete("claude-haiku-3-5");
      MODEL_CONTEXT_TOKEN_CACHE.delete("google/large-context");
    }
  });

  it("reads the marker on a copy of the error class from another module instance", () => {
    const copy = Object.assign(new Error(`Command lane "${LANE}" cleared`), {
      name: "CommandLaneClearedError",
      commandLaneCancelled: true,
    });
    expect(isCommandLaneCancelled(copy)).toBe(true);
    expect(isCommandLaneCancelled(new Error(`Command lane "${LANE}" cleared`))).toBe(false);
  });
});

describe("a cancelled turn cools no account or model", () => {
  afterEach(() => providerAccountFailureTesting.setDepsForTest(null));

  // Every write the recorder can make, spied: a cancel must reach none of them.
  function spyWrites() {
    const writes = {
      markAuthProfileFailure: vi.fn(async () => {}),
      markProfileProbeFloor: vi.fn(async () => {}),
      markProfileUsageCooldown: vi.fn(async () => {}),
      recordProfileModelCooldown: vi.fn(async () => {}),
      noteGenuineProviderRateLimitAsync: vi.fn(async () => {}),
    };
    providerAccountFailureTesting.setDepsForTest(writes as never);
    return writes;
  }

  function store(): AuthProfileStore {
    return {
      version: 1,
      profiles: { "p1:a": { type: "api_key", provider: "p1", key: "test-key" } }, // secret-scan-ok: a test fixture
    };
  }

  // A cancel carrying a limit status (as a wrapped or relayed one might) still records nothing.
  for (const error of [
    Object.assign(new CommandLaneClearedError(LANE), { status: 429 }),
    Object.assign(new CommandLaneWithdrawnError(LANE), { status: 429 }),
  ]) {
    it(`records nothing for ${error.name}, whatever it carries`, async () => {
      const writes = spyWrites();
      const s = store();
      const verdict = await createProviderAccountFailureReporter({
        provider: "p1",
        profileId: "p1:a",
        modelId: "m1",
        store: s,
      }).report(error);
      expect(verdict).toMatchObject({
        failoverReason: null,
        profileFailureReason: null,
        shouldRotate: false,
        genuineRateLimit: false,
      });
      expect(s.usageStats).toBeUndefined();
      for (const write of Object.values(writes)) {
        expect(write).not.toHaveBeenCalled();
      }
      expect(isAbortLikeError(error)).toBe(true);
    });
  }
});

describe("what the person sees", () => {
  it("says the turn was cancelled, with no provider error or paused account", () => {
    expect(CANCELLED_TURN_MESSAGE).toBe(
      "This turn was cancelled before it started: a newer message or a stop replaced it.",
    );
    expect(CANCELLED_TURN_MESSAGE).not.toMatch(/provider|paused|could not read/i);
  });
});
