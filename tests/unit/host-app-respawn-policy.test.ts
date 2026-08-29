import { describe, expect, it } from "vitest";

import { decideRespawn, type RespawnInput } from "../../easyclaw/src/agents/tools/host-app/respawn-policy.js";
import { DEFAULT_RESPAWN_POLICY } from "../../easyclaw/src/agents/tools/host-app/types.js";

// A rapid crash (ran 5s) at the start of a fresh window, no jitter.
const base: RespawnInput = {
  exitCode: 1,
  exitSignal: null,
  intentionalStop: false,
  startedAtMs: 0,
  nowMs: 5_000,
  restartsInWindow: 0,
  windowStartedAtMs: 0,
  policy: DEFAULT_RESPAWN_POLICY,
  jitterRoll: 0.5,
};

describe("decideRespawn", () => {
  it("never respawns an intentional stop", () => {
    const d = decideRespawn({ ...base, intentionalStop: true, restartsInWindow: 2 });
    expect(d.action).toBe("stopped");
    expect(d.restartsInWindow).toBe(2); // counter untouched
  });

  it("respawns the first rapid crash with the initial backoff", () => {
    const d = decideRespawn(base);
    expect(d.action).toBe("respawn");
    expect(d.delayMs).toBe(1_000);
    expect(d.restartsInWindow).toBe(1);
  });

  it("follows an exponential backoff curve across rapid crashes", () => {
    const expected = [1_000, 2_000, 4_000, 8_000, 16_000];
    for (let prior = 0; prior < expected.length; prior++) {
      const d = decideRespawn({ ...base, restartsInWindow: prior });
      expect(d.action).toBe("respawn");
      expect(d.delayMs).toBe(expected[prior]);
      expect(d.restartsInWindow).toBe(prior + 1);
    }
  });

  it("gives up once rapid crashes exceed the cap", () => {
    const d = decideRespawn({ ...base, restartsInWindow: DEFAULT_RESPAWN_POLICY.maxRetries });
    expect(d.action).toBe("give-up");
  });

  it("resets the counter when the process earned its keep (ran past the fast-exit threshold)", () => {
    // 4 prior rapid crashes, but this run lasted 5 minutes -> reset, fresh respawn.
    const d = decideRespawn({ ...base, startedAtMs: 0, nowMs: 5 * 60_000, restartsInWindow: 4 });
    expect(d.action).toBe("respawn");
    expect(d.restartsInWindow).toBe(1);
    expect(d.delayMs).toBe(1_000);
  });

  it("rolls the window over once it has elapsed", () => {
    const nowMs = DEFAULT_RESPAWN_POLICY.windowMs + 10_000;
    const d = decideRespawn({
      ...base,
      startedAtMs: nowMs - 5_000, // still a rapid crash
      nowMs,
      restartsInWindow: 4,
      windowStartedAtMs: 0,
    });
    expect(d.action).toBe("respawn");
    expect(d.restartsInWindow).toBe(1);
    expect(d.windowStartedAtMs).toBe(nowMs);
  });

  it("applies bounded jitter to the backoff", () => {
    const low = decideRespawn({ ...base, jitterRoll: 0 });
    const high = decideRespawn({ ...base, jitterRoll: 0.999 });
    expect(low.delayMs).toBe(800); // 1000 * (1 - 0.2)
    expect(high.delayMs).toBeGreaterThan(1_190);
    expect(high.delayMs).toBeLessThanOrEqual(1_200);
  });
});
