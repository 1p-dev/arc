import { describe, expect, it, vi } from "vitest";
import {
  CANCELLED_TURN_MESSAGE,
  CommandLaneClearedError,
  CommandLaneWithdrawnError,
  isCommandLaneCancelled,
} from "../process/command-queue.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { createProviderAccountFailureReporter, isAbortLikeError } from "./cooldown/provider-account-failure.js";
import { runWithModelFallback } from "./model-fallback.js";
import { makeModelFallbackCfg } from "./test-helpers/model-fallback-config-fixture.js";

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

  it("still falls back on a real provider error", async () => {
    const { result, seen } = walk(new Error("upstream 500"));
    await expect(result).resolves.toMatchObject({ result: "ok-p2" });
    expect(seen).toEqual(["p1/m1", "p2/m2"]);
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
  function store(): AuthProfileStore {
    return {
      version: 1,
      profiles: { "p1:a": { type: "api_key", provider: "p1", key: "test-key" } }, // secret-scan-ok: a test fixture
    };
  }

  for (const error of [new CommandLaneClearedError(LANE), new CommandLaneWithdrawnError(LANE)]) {
    it(`records nothing for ${error.name}`, async () => {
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
