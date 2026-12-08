// T-1208: the Retry-After a chain-level failure hands its transport is the EARLIEST any candidate can be tried again.
//
// Live on host.example.com, 7 Dec 2026 21:58: "All models failed (2): anthropic/claude-haiku-5-5: API rate limit reached |
// openai-codex/gpt-6-luna: ... hit its weekly usage limit" answered 429 retryAfter=86400s. Haiku had only a short rate
// limit, but the hint came from the one account with a recorded window (the Codex weekly cap), so Fold stopped
// indexing for a day. The hint must be short, or absent, whenever any candidate is.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./auth-profiles.js";

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FailoverModule = typeof import("./failover-error.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let FailoverError: FailoverModule["FailoverError"];
let makeCfg: FixtureModule["makeModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const SHORT_MS = 45_000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const HAIKU = { provider: "anthropic", model: "claude-haiku-5-5", profileId: "anthropic:a" };
const LUNA = { provider: "openai-codex", model: "gpt-6-luna", profileId: "openai-codex:c" };

// Offsets from the moment of the call. The real clock is used: store reads prune windows against it, so a fixed past
// instant would read every window as expired.
type Windows = { haiku?: number; luna?: number };

function makeStore(windows: Windows): AuthProfileStore {
  const now = Date.now();
  const stats = (offset: number | undefined, usage: boolean) =>
    offset === undefined
      ? { errorCount: 0 }
      : usage
        ? { errorCount: 0, usageCooldownUntil: now + offset, usageCooldownReason: "weekly-limit" }
        : { errorCount: 0, cooldownUntil: now + offset };
  return {
    version: 1,
    profiles: {
      [HAIKU.profileId]: { provider: HAIKU.provider, type: "api_key", key: "test-key-a", label: "a" },
      // Codex is sign-in only: an api_key profile is not an account of it, and the candidate would have none.
      [LUNA.profileId]: {
        provider: LUNA.provider,
        type: "oauth",
        access: "access",
        refresh: "refresh",
        expires: now + WEEK_MS * 2,
      },
    },
    usageStats: {
      [HAIKU.profileId]: stats(windows.haiku, false),
      [LUNA.profileId]: stats(windows.luna, true),
    },
  } as unknown as AuthProfileStore;
}

async function terminalRetryAfterMs(windows: Windows): Promise<number | undefined> {
  const store = makeStore(windows);
  mockedEnsureAuthProfileStore.mockReturnValue(store);
  const run = vi.fn(async (provider: string, model: string) => {
    throw new FailoverError(`${provider}/${model} limited`, { reason: "rate_limit", status: 429, provider, model });
  });
  const cfg = makeCfg({
    agents: {
      defaults: {
        model: { primary: `${HAIKU.provider}/${HAIKU.model}`, fallbacks: [`${LUNA.provider}/${LUNA.model}`] },
      },
    },
  } as never);
  try {
    await runWithModelFallback({ cfg, provider: HAIKU.provider, model: HAIKU.model, run });
  } catch (err) {
    if ((err as Error).name !== "ModelFallbackFailureError") {
      throw err;
    }
    return (err as { retryAfterMs?: number }).retryAfterMs;
  }
  throw new Error("the walk was expected to fail");
}

describe("runWithModelFallback – a terminal failure's Retry-After is the earliest any candidate returns", () => {
  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const failoverModule = await import("./failover-error.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    FailoverError = failoverModule.FailoverError;
    makeCfg = fixtureModule.makeModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;
    modelFallbackModule._probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    resetFixture?.();
    vi.restoreAllMocks();
  });

  // Red at main: the weekly cap was the only window on record, so it became the whole chain's answer (86400 s).
  it("gives no day-long hint when one candidate has no window on record and the other is weekly-capped", async () => {
    const retryAfterMs = await terminalRetryAfterMs({ luna: WEEK_MS });
    expect(retryAfterMs === undefined || retryAfterMs < DAY_MS).toBe(true);
    expect(retryAfterMs).toBeUndefined();
  });

  it("answers the short window when one candidate is rate-limited short and the other is weekly-capped", async () => {
    expect(await terminalRetryAfterMs({ haiku: SHORT_MS, luna: WEEK_MS })).toBeCloseTo(SHORT_MS, -4);
  });

  it("answers the earliest window when both candidates are capped for a long time", async () => {
    expect(await terminalRetryAfterMs({ haiku: 2 * DAY_MS, luna: WEEK_MS })).toBeCloseTo(2 * DAY_MS, -4);
  });
});
