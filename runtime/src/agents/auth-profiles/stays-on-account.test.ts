import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { SessionPlacementDeps } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import type { AuthProfileStore, ProfileUsageStats } from "./types.js";

// Two stand-in providers: the terms of one rule out moving between its accounts by itself, the other's don't.
const ONE = "fixture-one-account";
const FREE = "fixture-many-accounts";

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  return {
    ...real,
    curatedProviderAccount: (provider: string) =>
      provider === "fixture-one-account" ? { noAccountRotation: true as const } : real.curatedProviderAccount(provider),
  };
});

const { settleSessionAccount } = await import("./place-session-account.js");
const { settleSessionAccountForTurn } = await import("./place-moving-session.js");
const { staysOnItsAccount } = await import("./stays-on-account.js");
const { __testing, runWithAuthProfileRotation } = await import("../auth-profile-rotation.js");
const { providerAccountFailureTesting } = await import("../cooldown/provider-account-failure.js");

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const MODEL = "model-a";

function store(
  provider: string,
  first: ProfileUsageStats = {},
  over: Partial<AuthProfileStore> = {},
): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [`${provider}:a`]: { type: "api_key", provider, key: "key-a" },
      [`${provider}:b`]: { type: "api_key", provider, key: "key-b" },
    },
    order: { [provider]: [`${provider}:a`, `${provider}:b`] },
    usageStats: { [`${provider}:a`]: first },
    ...over,
  } as AuthProfileStore;
}

function deps(usage: Record<string, number> = {}): SessionPlacementDeps {
  return {
    usageOf: (id) =>
      id in usage ? { windows: [{ label: "5h", usedPercent: usage[id], accountWide: true }], fresh: true } : undefined,
    profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
    recent: new RecentPlacements(),
    requestRead: () => {},
  };
}

const placedOn = (profileId: string): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  authProfileOverride: profileId,
  authProfileOverrideSource: "auto",
});

const FAILED: [string, ProfileUsageStats][] = [
  ["the account's usage limit", { usageCooldownUntil: NOW + HOUR }],
  ["a limit on the model alone", { modelCooldowns: { [MODEL]: { until: NOW + HOUR, reason: "usage_limit_reached" } } }],
  ["a short rest after a rate limit", { cooldownUntil: NOW + 60_000, failureCounts: { rate_limit: 1 } }],
  ["a short rest after an unreadable failure", { cooldownUntil: NOW + 60_000, failureCounts: { unknown: 1 } }],
  [
    "a 404 for a model it lists",
    { modelCooldowns: { [MODEL]: { until: NOW + HOUR, reason: "upstream_404_served_model" } } },
  ],
];

describe("a chat placed on an account of a provider that allows no move between accounts", () => {
  const settle = (provider: string, auth: AuthProfileStore, row = placedOn(`${provider}:a`)) => {
    settleSessionAccount({ entry: row, store: auth, provider, modelId: MODEL, now: NOW, deps: deps() });
    return row.authProfileOverride;
  };

  it.each(FAILED)("stays on it at %s, where another provider's chat is placed again", (_name, stats) => {
    expect(settle(ONE, store(ONE, stats))).toBe(`${ONE}:a`);
    expect(settle(FREE, store(FREE, stats))).toBe(`${FREE}:b`);
  });

  it("is placed again when the account can't be used for another reason", () => {
    const limited = { usageCooldownUntil: NOW + HOUR };
    const gone = store(ONE, limited);
    delete gone.profiles[`${ONE}:a`];
    expect(settle(ONE, gone)).toBe(`${ONE}:b`);
    expect(settle(ONE, store(ONE, limited, { operatorDisabled: { [`${ONE}:a`]: { setAt: NOW - 1 } } }))).toBe(
      `${ONE}:b`,
    );
    expect(settle(ONE, store(ONE, { ...limited, disabledUntil: NOW + HOUR, disabledReason: "auth_permanent" }))).toBe(
      `${ONE}:b`,
    );
    const noSignIn = { modelCooldowns: { [MODEL]: { until: NOW + HOUR, reason: "auth_unavailable" } } };
    expect(settle(ONE, store(ONE, noSignIn))).toBe(`${ONE}:b`);
    const refused = { cooldownUntil: NOW + 60_000, failureCounts: { auth: 1 } };
    expect(settle(ONE, store(ONE, refused))).toBe(`${ONE}:b`);
  });

  it("is placed on one of its accounts when it comes from another provider's account at its limit", () => {
    const auth = store(ONE);
    auth.profiles[`${FREE}:a`] = { type: "api_key", provider: FREE, key: "key-c" };
    auth.usageStats = { [`${FREE}:a`]: { usageCooldownUntil: NOW + HOUR } };
    expect(settle(ONE, auth, placedOn(`${FREE}:a`))).toMatch(new RegExp(`^${ONE}:`));
  });

  it("isn't moved while quiet either, however full its account is", () => {
    const quiet = (provider: string) => {
      const row = placedOn(`${provider}:a`);
      settleSessionAccountForTurn({
        entry: row,
        store: store(provider),
        provider,
        modelId: MODEL,
        coldMove: { cacheColdAt: NOW - 1 },
        now: NOW,
        deps: deps({ [`${provider}:a`]: 99, [`${provider}:b`]: 5 }),
      });
      return row.authProfileOverride;
    };
    expect(quiet(ONE)).toBe(`${ONE}:a`);
    expect(quiet(FREE)).toBe(`${FREE}:b`);
  });
});

describe("staysOnItsAccount", () => {
  const ask = { store: store(ONE), profileId: `${ONE}:a`, provider: ONE, modelId: MODEL, now: NOW };

  it.each(["rate_limit", "overloaded", "timeout", "model_not_found", "model_unavailable_on_account"] as const)(
    "holds when the request failed with %s, on that provider alone",
    (failedWith) => {
      expect(staysOnItsAccount({ ...ask, failedWith })).toBe(true);
      expect(
        staysOnItsAccount({ ...ask, store: store(FREE), profileId: `${FREE}:a`, provider: FREE, failedWith }),
      ).toBe(false);
    },
  );

  it.each(["auth", "auth_permanent", "suspended", "billing"] as const)(
    "lets go when the account itself was refused with %s",
    (failedWith) => {
      expect(staysOnItsAccount({ ...ask, failedWith })).toBe(false);
    },
  );

  it("holds nobody without an account", () => {
    expect(staysOnItsAccount({ ...ask, profileId: undefined })).toBe(false);
  });
});

describe("a compaction", () => {
  let auth: AuthProfileStore;
  beforeEach(() => {
    __testing.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => auth,
      getApiKeyForModel: async ({ profileId }: { profileId?: string }) => ({
        apiKey: `key-for-${profileId}`, // secret-scan-ok -- test fixture, not a credential
        profileId,
        source: `profile:${profileId}`,
        mode: "api-key" as const,
      }),
      prepareProviderRuntimeAuth: async () => undefined,
    } as unknown as Parameters<typeof __testing.setDepsForTest>[0]);
    providerAccountFailureTesting.setDepsForTest({
      markAuthProfileFailure: async () => {},
      noteGenuineProviderRateLimitAsync: async () => {},
    } as unknown as Parameters<typeof providerAccountFailureTesting.setDepsForTest>[0]);
  });
  afterEach(() => {
    __testing.setDepsForTest(null);
    providerAccountFailureTesting.setDepsForTest(null);
  });

  async function accountsAsked(provider: string, error: string, stats: ProfileUsageStats = {}) {
    auth = store(provider, stats);
    const asked: (string | undefined)[] = [];
    await runWithAuthProfileRotation({
      model: { provider, id: MODEL, api: "openai-completions" } as unknown as Model<Api>,
      preferredProfileId: `${provider}:a`,
      fallback: { apiKey: "inherited" }, // secret-scan-ok -- test fixture, not a credential
      now: () => NOW,
      attempt: async ({ profileId }) => {
        asked.push(profileId);
        if (profileId === `${provider}:a`) {
          throw new Error(error);
        }
        return "summary";
      },
    }).catch(() => undefined);
    return asked;
  }

  it("asks no other account at a limit where the provider allows no move, met now or before", async () => {
    const limit = "429 rate limit exceeded";
    expect(await accountsAsked(ONE, limit)).toEqual([`${ONE}:a`]);
    expect(await accountsAsked(ONE, limit, { usageCooldownUntil: NOW + HOUR })).not.toContain(`${ONE}:b`);
    expect(await accountsAsked(FREE, limit)).toEqual([`${FREE}:a`, `${FREE}:b`]);
  });

  it("asks no other account at an overload or a timeout either", async () => {
    const overloaded = '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    expect(await accountsAsked(ONE, overloaded)).toEqual([`${ONE}:a`]);
    expect(await accountsAsked(ONE, "408 Request timed out.")).toEqual([`${ONE}:a`]);
  });

  it("still goes on to another account when the sign-in is refused", async () => {
    expect(await accountsAsked(ONE, "403 terminated")).toEqual([`${ONE}:a`, `${ONE}:b`]);
  });
});
