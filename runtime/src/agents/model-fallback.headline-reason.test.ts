import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import type { ModelFallbackRunOptions } from "./model-fallback.js";

/**
 * The fallback card's HEADLINE reason, pinned at the WIRING level.
 *
 * Operator, 2026-08-31, verbatim: "I always see 'model context too small' as the
 * error, but it's really just a failover". Live evidence (mai, main session
 * 073803f1, runId 297f57f3): the routing-notice payload carried
 *
 *   reason: "Selected model context too small"
 *   trace:  [{ ref: "openai-codex/gpt-5.6-terra", outcome: "skipped",
 *              reason: "rate_limit", until: 1790226009000 },
 *            { ref: "xai/grok-4.6", outcome: "served" }]
 *   why:    "Why: openai-codex/gpt-5.6-terra: rate-limited, about 23 days to go. ..."
 *
 * -- the headline and its own Why naming different causes. The mechanism is a
 * FALLTHROUGH, not a race: the transition's reason branched on
 * `lastDispatchedCandidate === undefined` and read "nothing was dispatched" as
 * "the primary was deferred on context fit". That was true while the fit queue
 * was the only pre-dispatch skip; it stopped being true when the cooldown,
 * capability and compile skips joined it, and every one of those then announced
 * a context-size problem.
 *
 * These cases drive the real `runWithModelFallback` and read the transition off
 * the real run options, so nothing between the walk and the card is doubled.
 * The auth-profile store is the outermost boundary and the only double.
 */

vi.mock("./auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.js")>()),
  ensureAuthProfileStore: vi.fn(),
  everyProfileInsideProbeFloor: vi.fn(() => false),
  everyProfileUnderProviderStatedUsageWindow: vi.fn(() => false),
  formatUsageCooldownMessage: vi.fn(() => null),
  getSoonestCooldownExpiry: vi.fn(),
  getSoonestProbeFloor: vi.fn(() => null),
  isProfileInCooldown: vi.fn(),
  listActiveUsageCooldowns: vi.fn(() => []),
  listReconnectNeededAccounts: vi.fn(() => []),
  resolveProfilesUnavailableReason: vi.fn(),
  resolveAuthProfileOrder: vi.fn(),
}));

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

const NOW = 1_700_000_000_000;
/** The live card's clock: 23 days of rate limit still to run. */
const UNTIL = NOW + 23 * 24 * 60 * 60 * 1000;

const CHAIN = {
  agents: {
    defaults: {
      model: { primary: "openai/gpt-4.1-mini", fallbacks: ["anthropic/claude-haiku-3-5"] },
    },
  },
} as Partial<PlayerOneConfig>;

let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let makeCfg: FixtureModule["makeConnectedModelFallbackCfg"];
let mockedIsProfileInCooldown: ReturnType<typeof vi.mocked<AuthProfilesModule["isProfileInCooldown"]>>;
let mockedResolveProfilesUnavailableReason: ReturnType<
  typeof vi.mocked<AuthProfilesModule["resolveProfilesUnavailableReason"]>
>;

async function runChain(
  extra?: Partial<Parameters<ModelFallbackModule["runWithModelFallback"]>[0]>,
): Promise<ModelFallbackRunOptions> {
  const run = vi.fn(async (_provider: string, _model: string, _options?: ModelFallbackRunOptions) => "served");
  await runWithModelFallback({
    cfg: makeCfg(CHAIN),
    provider: "openai",
    model: "gpt-4.1-mini",
    includeFallbackTransition: true,
    run,
    ...extra,
  } as Parameters<ModelFallbackModule["runWithModelFallback"]>[0]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[0]).toBe("anthropic");
  const options = run.mock.calls[0]?.[2];
  if (!options) {
    throw new Error("the serving candidate was dispatched with no run options");
  }
  return options;
}

describe("the fallback card headline names the decisive reason, never a hard-coded context-size one", () => {
  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const loggerModule = await import("../logging/logger.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    loggerModule.setLoggerOverride({ level: "silent" });
    makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    mockedIsProfileInCooldown = vi.mocked(authProfilesModule.isProfileInCooldown);
    mockedResolveProfilesUnavailableReason = vi.mocked(authProfilesModule.resolveProfilesUnavailableReason);
    vi.mocked(authProfilesModule.ensureAuthProfileStore).mockReturnValue({
      version: 1,
      profiles: {},
    } as AuthProfileStore);
    vi.mocked(authProfilesModule.resolveAuthProfileOrder).mockImplementation(({ provider }: { provider: string }) => [
      `${provider}-profile-1`,
    ]);
    vi.mocked(authProfilesModule.getSoonestCooldownExpiry).mockReturnValue(UNTIL);
    // Only the requested primary's provider is cooled down, so the primary is
    // passed over BEFORE dispatch and the fallback serves: the live shape.
    mockedIsProfileInCooldown.mockImplementation((_store, profileId: string) => profileId.startsWith("openai"));
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });

  it("a rate-limited primary skipped before dispatch: the headline says rate-limited, with the clock its Why carries", async () => {
    mockedResolveProfilesUnavailableReason.mockReturnValue("rate_limit");

    const transition = (await runChain()).fallbackTransition;

    // The live payload's own shape: the requested model is the `from`, and its
    // trace row is a pre-dispatch skip carrying the rate limit and its clock.
    expect(transition).toMatchObject({
      fromProvider: "openai",
      fromModel: "gpt-4.1-mini",
      toProvider: "anthropic",
      toModel: "claude-haiku-3-5",
    });
    expect(transition?.trace).toEqual([
      { ref: "openai/gpt-4.1-mini", outcome: "skipped", reason: "rate_limit", until: UNTIL },
      { ref: "anthropic/claude-haiku-3-5", outcome: "served" },
    ]);

    // The defect as the operator sees it: a context-size headline on a
    // rate-limit failover.
    expect(transition?.reason).not.toBe("Selected model context too small");
    expect(transition?.reason).toBe("Selected model rate-limited, about 23 days to go");

    // ...and the two lines cannot disagree: the Why leads with the same cause.
    expect(transition?.why).toContain("Why: openai/gpt-4.1-mini: rate-limited, about 23 days to go");
    expect(transition?.errors?.[0]).toMatchObject({
      ref: "openai/gpt-4.1-mini",
      reason: "rate_limit",
      cause: true,
    });
  });

  it("an auth-skipped primary says so too -- the fallthrough was never specific to rate limits", async () => {
    mockedResolveProfilesUnavailableReason.mockReturnValue("auth");

    const transition = (await runChain()).fallbackTransition;

    expect(transition?.reason).toBe("Selected model signed out on every usable account");
    expect(transition?.why).toContain(
      "Why: openai/gpt-4.1-mini: signed out on every usable account, needs reconnecting",
    );
  });

  it("CONTROL: a genuine context-fit deferral still says context too small, with its measurement", async () => {
    // No cooldown anywhere, so no account-reason skip: the only displacement
    // left is the fit deferral this string was written for.
    mockedIsProfileInCooldown.mockReturnValue(false);
    const { MODEL_CONTEXT_TOKEN_CACHE } = await import("./context-cache.js");
    MODEL_CONTEXT_TOKEN_CACHE.set("openai/gpt-4.1-mini", 8_000);
    MODEL_CONTEXT_TOKEN_CACHE.set("anthropic/claude-haiku-3-5", 1_000_000);
    try {
      const transition = (await runChain({ sessionInputTokens: 180_000 })).fallbackTransition;
      expect(transition?.reason).toMatch(
        /^Selected model context too small \(context window .* can't hold this thread \(~180k tokens\)\)$/,
      );
      expect(transition?.trace?.[0]).toMatchObject({
        ref: "openai/gpt-4.1-mini",
        outcome: "skipped",
        reason: "context_too_small",
      });
    } finally {
      MODEL_CONTEXT_TOKEN_CACHE.delete("openai/gpt-4.1-mini");
      MODEL_CONTEXT_TOKEN_CACHE.delete("anthropic/claude-haiku-3-5");
    }
  });
});
