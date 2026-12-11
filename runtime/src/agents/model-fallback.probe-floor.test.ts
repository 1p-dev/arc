// Wiring pin for the persisted per-account PROBE FLOOR.
//
// Live on mai 2026-08-31, 10:14:19-10:15:40: about a dozen pairs of
// `decision=probe_cooldown_candidate requested=openai-codex/gpt-5.6-luna` and
// `[openai-compat] chat completion failed (status=429 code=rate_limit
// retryAfter=86400s)` inside 80 seconds. The store already held the answer
// (weekly-limit, resets 24 September); the provider had explicitly said "not
// for a day"; and the walk asked anyway, once per caller retry, because the
// only throttle was in memory and keyed by provider rather than by account.
//
// The two halves of the fix have to be pinned as ONE story, because each half
// looks fine alone: a writer nobody reads and a reader nobody writes to both
// pass their own unit tests. So the fake `run` here does what the real dispatch
// does -- it fails with the provider's 429 AND reports that failure through the
// real `createProviderAccountFailureReporter`. Everything between the report
// and the next walk's decision is the production path.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AuthProfileStore } from "./auth-profiles.js";

// The "disk", reachable from the hoisted mock factory below.
const harness = vi.hoisted(() => ({ disk: null as unknown }));

vi.mock("./auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles.js")>();
  return { ...actual, ensureAuthProfileStore: vi.fn() };
});

// Double the store lock BY MODULE, not through `usage.ts`'s dep seam.
//
// The seam looked equivalent and is not: `importOriginal()` inside the barrel's
// factory yields a different `usage.js` instance from the one a test imports by
// path, so `__testing.setDepsForTest` armed one instance while the reporter
// called the other. That other one ran the REAL locked disk write, threw, and
// the reporter's deliberate fail-open `.catch(() => {})` swallowed it -- so the
// floor silently never landed and five tests failed pointing at production code
// that was in fact correct. Mocking the module makes every importer, whatever
// its instance, see the same double.
vi.mock("./auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-profiles/store.js")>();
  return {
    ...actual,
    updateAuthProfileStoreWithLock: async (params: {
      updater: (store: AuthProfileStore) => boolean | Promise<boolean>;
    }) => {
      const disk = harness.disk as AuthProfileStore | null;
      if (!disk) {
        return null;
      }
      return (await params.updater(disk)) ? disk : null;
    },
  };
});

type AuthProfilesModule = typeof import("./auth-profiles.js");
type ModelFallbackModule = typeof import("./model-fallback.js");
type FailoverModule = typeof import("./failover-error.js");
type ReporterModule = typeof import("./cooldown/provider-account-failure.js");
type FixtureModule = typeof import("./test-helpers/model-fallback-config-fixture.js");

let mockedEnsureAuthProfileStore: ReturnType<typeof vi.mocked<AuthProfilesModule["ensureAuthProfileStore"]>>;
let runWithModelFallback: ModelFallbackModule["runWithModelFallback"];
let _probeThrottleInternals: ModelFallbackModule["_probeThrottleInternals"];
let FailoverError: FailoverModule["FailoverError"];
let createProviderAccountFailureReporter: ReporterModule["createProviderAccountFailureReporter"];
let MIN_PROBE_FLOOR_MS: ReporterModule["MIN_PROBE_FLOOR_MS"];
let makeCfg: FixtureModule["makeConnectedModelFallbackCfg"];
let resetFixture: FixtureModule["resetModelFallbackFixture"];

const NOW = 1_700_000_000_000;
const RETRY_AFTER_MS = 86_400_000; // the provider's live answer: 86400s
const PROFILE_IDS = ["openai:D1", "openai:D2", "openai:D3"];

const PRIMARY = { provider: "openai", model: "gpt-4.1-mini" };
const SIBLING = { provider: "openai", model: "gpt-4.1" };
const HEALTHY = { provider: "anthropic", model: "claude-haiku-3-5" };

/**
 * The "disk". `updateAuthProfileStoreWithLock` is the only thing doubled on the
 * write path, and it is doubled by BEHAVIOUR (apply the updater, keep the
 * result) rather than blanked, so a later walk reads what an earlier walk wrote
 * -- which is the whole question.
 */
function makeDisk(reason: string) {
  const disk: AuthProfileStore = {
    version: 1,
    profiles: Object.fromEntries(
      PROFILE_IDS.map((id, index) => [
        id,
        // See the note in model-fallback.account-wide-cooldown.test.ts: a
        // credential-less profile is ineligible and never reaches the cooldown
        // decision at all.
        { provider: "openai", type: "api_key", key: `test-key-${index + 1}`, label: `D${index + 1}` },
      ]),
    ) as AuthProfileStore["profiles"],
    usageStats: Object.fromEntries(
      PROFILE_IDS.map((id) => [
        id,
        {
          errorCount: 0,
          // Cooled, but by an INFERRED burst: the account-wide-ceiling skip
          // deliberately does not fire here, so the probe path is reachable and
          // this pin measures the floor and nothing else.
          //
          // The window deliberately OUTLASTS the floor (48 h vs the provider's
          // 24 h). When it did not, the post-expiry walk found the accounts
          // uncooled, took the ordinary dispatch path and probed twice -- so the
          // case read as a floor failure while testing something else entirely.
          usageCooldownUntil: NOW + 48 * 60 * 60 * 1000,
          usageCooldownReason: reason,
        },
      ]),
    ),
  };
  harness.disk = disk;
  return { disk };
}

function cfg(): PlayerOneConfig {
  return makeCfg({
    agents: {
      defaults: {
        model: {
          primary: `${PRIMARY.provider}/${PRIMARY.model}`,
          fallbacks: [`${SIBLING.provider}/${SIBLING.model}`, `${HEALTHY.provider}/${HEALTHY.model}`],
        },
      },
    },
  } as unknown as Partial<PlayerOneConfig>);
}

/**
 * One fallback walk, with a dispatch that behaves like the real one: the
 * provider 429s with a Retry-After, and the account-level reporter records that
 * failure exactly as `runWithAuthProfileRotation` does.
 */
async function walkOnce(disk: AuthProfileStore, probes: string[]) {
  mockedEnsureAuthProfileStore.mockReturnValue(disk);
  const run = vi.fn(async (provider: string, model: string) => {
    if (provider !== "openai") {
      return "ok";
    }
    probes.push(`${provider}/${model}`);
    const error = new FailoverError("Rate limit reached for this account.", {
      reason: "rate_limit",
      status: 429,
      provider,
      model,
      retryAfterMs: RETRY_AFTER_MS,
    });
    // One dispatch is one walk over EVERY usable account of the provider
    // (`runWithAuthProfileRotation`), each failure reported through its own
    // one-shot reporter. Emulating only the first account would leave the other
    // two with no floor, and `everyProfileInsideProbeFloor` deliberately holds
    // out for all of them -- an account nobody has asked yet is still worth
    // asking.
    for (const profileId of PROFILE_IDS) {
      await createProviderAccountFailureReporter({
        provider,
        profileId,
        store: disk,
        now: () => NOW,
      }).report(error);
    }
    throw error;
  });
  await runWithModelFallback({
    cfg: cfg(),
    provider: PRIMARY.provider,
    model: PRIMARY.model,
    run,
  });
}

describe("runWithModelFallback – the provider's Retry-After is a probe floor", () => {
  let realDateNow: () => number;

  beforeEach(async () => {
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    const failoverModule = await import("./failover-error.js");
    const reporterModule = await import("./cooldown/provider-account-failure.js");
    const fixtureModule: FixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    _probeThrottleInternals = modelFallbackModule._probeThrottleInternals;
    FailoverError = failoverModule.FailoverError;
    createProviderAccountFailureReporter = reporterModule.createProviderAccountFailureReporter;
    MIN_PROBE_FLOOR_MS = reporterModule.MIN_PROBE_FLOOR_MS;
    makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;

    realDateNow = Date.now;
    Date.now = vi.fn(() => NOW);
    _probeThrottleInternals.lastProbeAttempt.clear();
  });

  afterEach(() => {
    harness.disk = null;
    Date.now = realDateNow;
    resetFixture?.();
    vi.restoreAllMocks();
  });

  // THE PIN. Red at head, where nothing records or reads a floor and each of the
  // five walks buys its own probe -- the live 12-in-80-seconds shape.
  it("makes exactly ONE probe across five walks in one process", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    const probes: string[] = [];

    for (let i = 0; i < 5; i += 1) {
      await walkOnce(disk, probes);
    }

    expect(probes).toHaveLength(1);
    expect(disk.usageStats?.[PROFILE_IDS[0]]?.nextProbeAt).toBe(NOW + RETRY_AFTER_MS);
  });

  // The floor is on the account, on disk. A restart is a fresh process reading
  // the same rows: the walk must still decline, which the in-memory throttle
  // could never do.
  it("still declines after a restart, reading the floor back off the store", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    const probes: string[] = [];
    await walkOnce(disk, probes);
    expect(probes).toHaveLength(1);

    // A new process: fresh modules, empty in-memory throttle, same rows.
    const persisted = JSON.parse(JSON.stringify(disk)) as AuthProfileStore;
    vi.resetModules();
    const authProfilesModule = await import("./auth-profiles.js");
    const modelFallbackModule = await import("./model-fallback.js");
    // The routing store is per module instance too: seed the new process's
    // chain through the new fixture, as boot would. (Without it the walk used
    // to end on the hardcoded platform default model, which no longer exists.)
    const fixtureModule = await import("./test-helpers/model-fallback-config-fixture.js");
    makeCfg = fixtureModule.makeConnectedModelFallbackCfg;
    resetFixture = fixtureModule.resetModelFallbackFixture;
    mockedEnsureAuthProfileStore = vi.mocked(authProfilesModule.ensureAuthProfileStore);
    runWithModelFallback = modelFallbackModule.runWithModelFallback;
    modelFallbackModule._probeThrottleInternals.lastProbeAttempt.clear();

    const afterRestart: string[] = [];
    await walkOnce(persisted, afterRestart);
    expect(afterRestart).toEqual([]);
  });

  // A declined probe must not make the walk lie: the record still says who is
  // limited and when they come back, so a walk where every candidate declined
  // cannot aggregate into a terminal error naming no account at all.
  it("names the cooled accounts and the retry time in the declined record", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    const probes: string[] = [];
    await walkOnce(disk, probes);

    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const result = await runWithModelFallback({
      cfg: cfg(),
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      run: vi.fn(async () => "ok"),
    });
    // The SIBLING's row: the primary leaves its own ordinary cooldown-skip row
    // ahead of it, which is a different sentence with a different job.
    const declined = result.attempts.find(
      (attempt) => attempt.provider === SIBLING.provider && attempt.model === SIBLING.model,
    );
    expect(declined?.error).toContain("asked us not to retry before");
    expect(declined?.error).toContain(new Date(NOW + RETRY_AFTER_MS).toISOString());
    expect(declined?.error).toContain("D1");
  });

  // The purpose survives: the floor is a delay, not a ban.
  it("probes again once the floor has expired", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    const probes: string[] = [];
    await walkOnce(disk, probes);
    expect(probes).toHaveLength(1);

    Date.now = vi.fn(() => NOW + RETRY_AFTER_MS + 1);
    _probeThrottleInternals.lastProbeAttempt.clear();
    await walkOnce(disk, probes);
    expect(probes).toHaveLength(2);
  });

  // CONTROL — the floor is only ever recorded from the provider's own guidance.
  // A 429 with no Retry-After leaves the walk exactly as it is today.
  it("records no floor when the 429 carries no Retry-After", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    mockedEnsureAuthProfileStore.mockReturnValue(disk);
    const error = new FailoverError("Rate limit reached for this account.", {
      reason: "rate_limit",
      status: 429,
      provider: "openai",
      model: PRIMARY.model,
    });
    await createProviderAccountFailureReporter({
      provider: "openai",
      profileId: PROFILE_IDS[0],
      store: disk,
      now: () => NOW,
    }).report(error);

    expect(disk.usageStats?.[PROFILE_IDS[0]]?.nextProbeAt).toBeUndefined();
  });

  // CONTROL — a provider answering "come back immediately" cannot re-authorise
  // the per-request probing the floor exists to stop.
  it("never records a floor shorter than the minimum", async () => {
    const { disk } = makeDisk("rate-limit-burst");
    const error = new FailoverError("Rate limit reached for this account.", {
      reason: "rate_limit",
      status: 429,
      provider: "openai",
      model: PRIMARY.model,
      retryAfterMs: 1_000,
    });
    await createProviderAccountFailureReporter({
      provider: "openai",
      profileId: PROFILE_IDS[0],
      store: disk,
      now: () => NOW,
    }).report(error);

    expect(disk.usageStats?.[PROFILE_IDS[0]]?.nextProbeAt).toBe(NOW + MIN_PROBE_FLOOR_MS);
  });

  // The two throttles must not drift into different numbers.
  it("keeps the floor minimum equal to the in-memory probe interval", () => {
    expect(MIN_PROBE_FLOOR_MS).toBe(_probeThrottleInternals.MIN_PROBE_INTERVAL_MS);
  });
});
