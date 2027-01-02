import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { GENERATED_BASE_CONFIG_SCHEMA } from "../../config/schema.base.generated.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { validateConfigObjectRaw } from "../../config/validation.js";
import { PlayerOneSchema } from "../../config/zod-schema.js";
import type { ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  normalizeAccountPoolPlacement,
  writeAccountPool,
} from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { moveColdSessionAccount } from "./place-moving-session.js";
import { placeSessionAccount, resolvePlacementStrategy, type SessionPlacementDeps } from "./place-session-account.js";
import { readingOf } from "./placement-reading.js";
import { RecentPlacements } from "./placement-recent.js";
import {
  DEFAULT_PLACEMENT_PROFILE,
  DEFAULT_PLACEMENT_STRATEGY,
  placeAccount,
  SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT,
  type PlacementCandidate,
  type PlacementWhy,
} from "./placer.js";
import type { AuthProfileStore } from "./types.js";

const NOW = 1_796_900_000_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MIN = 60_000;

const MAX = { weight: 1, stopNewAt: 90, windows: ["5h", "Week"] } as const;
const PRO = { weight: 0.05, stopNewAt: 75, windows: ["5h", "Week"] } as const;

function weekWindows(params: {
  fiveHour?: number;
  week?: number;
  weekResetAt?: number;
  fiveHourResetAt?: number;
}): UsageWindow[] {
  return [
    {
      label: "5h",
      usedPercent: params.fiveHour ?? 10,
      ...(params.fiveHourResetAt !== undefined ? { resetAt: params.fiveHourResetAt } : {}),
      accountWide: true,
    },
    {
      label: "Week",
      usedPercent: params.week ?? 20,
      ...(params.weekResetAt !== undefined ? { resetAt: params.weekResetAt } : {}),
      accountWide: true,
    },
  ];
}

function candidate(profileId: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate {
  return { profileId, profile: MAX, windows: weekWindows({}), recentPlacements: 0, ...over };
}

describe("soonest-refill placement", () => {
  it("picks the account whose weekly window refills soonest across three accounts regardless of list order or plan size", () => {
    let why: PlacementWhy | undefined;
    const chosen = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      explain: (w) => {
        why = w;
      },
      candidates: [
        candidate("anthropic:a", {
          windows: weekWindows({ fiveHour: 5, week: 10, weekResetAt: NOW + 5 * DAY }),
        }),
        candidate("anthropic:b", {
          profile: PRO,
          windows: weekWindows({ fiveHour: 80, week: 85, weekResetAt: NOW + 1 * DAY }),
        }),
        candidate("anthropic:c", {
          windows: weekWindows({ fiveHour: 0, week: 5, weekResetAt: NOW + 3 * DAY }),
        }),
      ],
    });
    expect(chosen).toEqual({ profileId: "anthropic:b", allPastStop: false });
    expect(why?.reason).toBe("soonest-refill");
  });

  it("works for monthly windows, breaks ties by list order, and puts accounts without a future refill time last", () => {
    const monthly = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("zai:none", { profile: DEFAULT_PLACEMENT_PROFILE, windows: undefined }),
        candidate("zai:later", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "Tokens (5h)", usedPercent: 10 },
            { label: "Monthly", usedPercent: 15, resetAt: NOW + 10 * DAY },
          ],
        }),
        candidate("zai:sooner", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: [
            { label: "Tokens (5h)", usedPercent: 30 },
            { label: "Monthly", usedPercent: 50, resetAt: NOW + 2 * DAY },
          ],
        }),
      ],
    });
    expect(monthly).toEqual({ profileId: "zai:sooner", allPastStop: false });

    const tie = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("anthropic:first", { windows: weekWindows({ weekResetAt: NOW + 2 * DAY }) }),
        candidate("anthropic:second", { windows: weekWindows({ weekResetAt: NOW + 2 * DAY }) }),
      ],
    });
    expect(tie.profileId).toBe("anthropic:first");

    const pastRefillAndMissing = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("anthropic:past", { windows: weekWindows({ weekResetAt: NOW - 5 * MIN }) }),
        candidate("anthropic:no-reset", { windows: weekWindows({}) }),
        candidate("anthropic:future", { windows: weekWindows({ weekResetAt: NOW + 4 * DAY }) }),
      ],
    });
    expect(pastRefillAndMissing.profileId).toBe("anthropic:future");

    const noneFuture = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("anthropic:past", { windows: weekWindows({ weekResetAt: NOW - 5 * MIN }) }),
        candidate("anthropic:no-reset", { windows: weekWindows({}) }),
      ],
    });
    expect(noneFuture.profileId).toBe("anthropic:past");
  });

  it("skips an account at or near its 5-hour limit and uses it again once it has room", () => {
    const aNear5h = candidate("anthropic:a", {
      windows: weekWindows({
        fiveHour: SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT,
        week: 40,
        weekResetAt: NOW + 1 * DAY,
      }),
    });
    const bOpen = candidate("anthropic:b", {
      windows: weekWindows({ fiveHour: 20, week: 30, weekResetAt: NOW + 3 * DAY }),
    });
    const cOpen = candidate("anthropic:c", {
      windows: weekWindows({ fiveHour: 0, week: 10, weekResetAt: NOW + 5 * DAY }),
    });

    expect(placeAccount({ strategy: "soonest-refill", now: NOW, candidates: [aNear5h, bOpen, cOpen] })).toEqual({
      profileId: "anthropic:b",
      allPastStop: false,
    });

    // Once the 5-hour window resets (past its resetAt), readingOf zeroes it and the soonest-refilling account wins again.
    const snapA: ProviderUsageSnapshot = {
      provider: "anthropic",
      displayName: "Claude",
      lastSuccessAt: NOW,
      windows: weekWindows({
        fiveHour: 98,
        fiveHourResetAt: NOW + 2 * HOUR,
        week: 40,
        weekResetAt: NOW + 1 * DAY,
      }),
    };
    const after5hReset = NOW + 2 * HOUR + MIN;
    const recoveredReading = readingOf({ ...snapA, lastSuccessAt: after5hReset }, after5hReset);
    const aRecovered = candidate("anthropic:a", {
      windows: recoveredReading?.windows,
      fresh: recoveredReading?.fresh,
    });
    expect(
      placeAccount({
        strategy: "soonest-refill",
        now: after5hReset,
        candidates: [aRecovered, bOpen, cOpen],
      }),
    ).toEqual({
      profileId: "anthropic:a",
      allPastStop: false,
    });
  });

  it("uses the last held reading when readings are stale so soonest refill still wins over list order", () => {
    const chosen = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("anthropic:key-first", {
          profile: DEFAULT_PLACEMENT_PROFILE,
          windows: undefined,
        }),
        candidate("anthropic:later", {
          fresh: false,
          windows: weekWindows({ fiveHour: 10, week: 20, weekResetAt: NOW + 5 * DAY }),
        }),
        candidate("anthropic:soonest", {
          fresh: false,
          windows: weekWindows({ fiveHour: 20, week: 40, weekResetAt: NOW + 1 * DAY }),
        }),
        candidate("anthropic:passed", {
          fresh: false,
          windows: weekWindows({ fiveHour: 0, week: 0, weekResetAt: NOW - 5 * MIN }),
        }),
      ],
    });
    expect(chosen).toEqual({ profileId: "anthropic:soonest", allPastStop: false });

    const skippedStale5h = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("anthropic:soonest-near-5h", {
          fresh: false,
          windows: weekWindows({
            fiveHour: SOONEST_REFILL_FIVE_HOUR_STOP_PERCENT,
            week: 40,
            weekResetAt: NOW + 1 * DAY,
          }),
        }),
        candidate("anthropic:next", {
          fresh: false,
          windows: weekWindows({ fiveHour: 20, week: 30, weekResetAt: NOW + 3 * DAY }),
        }),
      ],
    });
    expect(skippedStale5h).toEqual({ profileId: "anthropic:next", allPastStop: false });
  });

  it("changes order automatically after a used limit reset or early refill on the next reading without using saved resets", () => {
    const beforeReset = placeAccount({
      strategy: "soonest-refill",
      now: NOW,
      candidates: [
        candidate("openai-codex:a", {
          windows: weekWindows({ week: 70, weekResetAt: NOW + 1 * DAY }),
        }),
        candidate("openai-codex:b", {
          windows: weekWindows({ week: 30, weekResetAt: NOW + 3 * DAY }),
        }),
      ],
    });
    expect(beforeReset.profileId).toBe("openai-codex:a");

    // Next reading after a used limit reset or early refill gives account A a new 7-day window.
    const afterReset = placeAccount({
      strategy: "soonest-refill",
      now: NOW + 10 * MIN,
      candidates: [
        candidate("openai-codex:a", {
          windows: weekWindows({ fiveHour: 0, week: 0, weekResetAt: NOW + 7 * DAY }),
        }),
        candidate("openai-codex:b", {
          windows: weekWindows({ week: 30, weekResetAt: NOW + 3 * DAY }),
        }),
      ],
    });
    expect(afterReset.profileId).toBe("openai-codex:b");
  });

  it("leaves Fill, Spread, Reserve, and the install default unchanged", () => {
    expect(DEFAULT_PLACEMENT_STRATEGY).toBe("spread");

    const accounts = [
      candidate("anthropic:first", {
        windows: weekWindows({ fiveHour: 60, week: 60, weekResetAt: NOW + 6 * DAY }),
      }),
      candidate("anthropic:second", {
        windows: weekWindows({ fiveHour: 10, week: 10, weekResetAt: NOW + 2 * DAY }),
      }),
    ];

    expect(placeAccount({ strategy: "fill", now: NOW, candidates: accounts }).profileId).toBe("anthropic:first");
    expect(placeAccount({ strategy: "spread", now: NOW, candidates: accounts }).profileId).toBe("anthropic:second");
    expect(
      placeAccount({
        strategy: "reserve",
        now: NOW,
        candidates: accounts,
        reserve: { profileId: "anthropic:second", mayUse: false },
      }).profileId,
    ).toBe("anthropic:first");
  });

  it("is accepted on pools and permission cards, and excluded from the install-wide schema", () => {
    expect(normalizeAccountPoolPlacement("soonest-refill")).toBe("soonest-refill");
    expect(
      normalizePoolAssignRequestChange({
        kind: "pool-assign",
        poolId: "studio",
        poolName: "Studio",
        payerSummary: "Plans",
        targetKind: "placement",
        targetId: "studio",
        coversChildren: true,
        placement: "soonest-refill",
      }).ok,
    ).toBe(true);
    expect(PlayerOneSchema.safeParse({ auth: { placement: { strategy: "soonest-refill" } } }).success).toBe(false);
    const validated = validateConfigObjectRaw({
      auth: { placement: { strategy: "soonest-refill" } },
    });
    expect(validated).toEqual({
      ok: false,
      issues: [{ path: "auth.placement.strategy", message: "Soonest refill first is set on a pool." }],
    });
    const strategySchema =
      GENERATED_BASE_CONFIG_SCHEMA.schema.properties.auth.properties.placement.properties.strategy.anyOf.map(
        (entry) => entry.const,
      );
    expect(strategySchema).toEqual(["spread", "fill", "reserve"]);
  });
});

describe("soonest-refill with pools and running sessions", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "pool-soonest-refill-"));
    setRoutingDbPathForTests(join(tempDir, "routing.db"));
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:a", "anthropic:b", "anthropic:c"],
      strategy: { kind: "inherit" },
      placement: "soonest-refill",
    });
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("uses only automatic-use accounts, keeps warm chats on their account, and moves cold chats to the soonest refill", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:a": { type: "token", provider: "anthropic", token: "a" },
        "anthropic:b": { type: "token", provider: "anthropic", token: "b" },
        "anthropic:c": { type: "token", provider: "anthropic", token: "c" },
      },
      accountPlace: { "anthropic:b": "not_routable" },
    };
    const deps: SessionPlacementDeps = {
      usageOf: (id) => {
        if (id === "anthropic:a") {
          return {
            windows: weekWindows({ fiveHour: 80, week: 80, weekResetAt: NOW + 5 * DAY }),
            fresh: true,
          };
        }
        if (id === "anthropic:b") {
          return {
            windows: weekWindows({ fiveHour: 0, week: 0, weekResetAt: NOW + 1 * DAY }),
            fresh: true,
          };
        }
        return {
          windows: weekWindows({ fiveHour: 10, week: 10, weekResetAt: NOW + 2 * DAY }),
          fresh: true,
        };
      },
      profileOf: () => PRO,
      recent: new RecentPlacements(),
      requestRead: () => {},
    };

    // Account B refills soonest but is switched off for automatic use, so C wins.
    expect(placeSessionAccount({ store, provider: "anthropic", now: NOW, deps })).toBe("anthropic:c");

    // Warm chat on A (even with Pro profile past 75%) keeps A while cache is warm.
    const warmEntry: SessionEntry = {
      sessionId: "sess-warm",
      updatedAt: NOW - MIN,
      authProfileOverride: "anthropic:a",
      authProfileOverrideSource: "auto",
    };
    expect(
      moveColdSessionAccount({
        entry: warmEntry,
        store,
        provider: "anthropic",
        cacheColdAt: NOW + 4 * MIN,
        now: NOW,
        deps,
      }),
    ).toBeUndefined();
    expect(warmEntry.authProfileOverride).toBe("anthropic:a");

    // Once cache goes cold, it moves to C (the soonest-refilling eligible account).
    expect(
      moveColdSessionAccount({
        entry: warmEntry,
        store,
        provider: "anthropic",
        cacheColdAt: NOW - MIN,
        now: NOW,
        deps,
      }),
    ).toBe("anthropic:c");
    expect(warmEntry.authProfileOverride).toBe("anthropic:c");
  });

  it("lets a pool that inherits follow the install-wide strategy while another pool uses soonest-refill", () => {
    writeAccountPool({
      id: "studio",
      name: "Studio",
      isDefault: false,
      accountOrder: ["anthropic:a", "anthropic:b"],
      strategy: { kind: "inherit" },
    });

    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:a": { type: "token", provider: "anthropic", token: "a" },
        "anthropic:b": { type: "token", provider: "anthropic", token: "b" },
      },
    };
    const deps: SessionPlacementDeps = {
      usageOf: (id) =>
        id === "anthropic:a"
          ? {
              windows: weekWindows({ fiveHour: 60, week: 60, weekResetAt: NOW + 5 * DAY }),
              fresh: true,
            }
          : {
              windows: weekWindows({ fiveHour: 10, week: 10, weekResetAt: NOW + 1 * DAY }),
              fresh: true,
            },
      profileOf: () => MAX,
      recent: new RecentPlacements(),
      requestRead: () => {},
    };

    // Default Pool has soonest-refill; Studio inherits install-wide (spread by default, or fill/reserve when set).
    expect(resolvePlacementStrategy(undefined, { poolId: DEFAULT_ACCOUNT_POOL_ID })).toBe("soonest-refill");
    expect(resolvePlacementStrategy(undefined, { poolId: "studio" })).toBe("spread");
    expect(resolvePlacementStrategy({ auth: { placement: { strategy: "fill" } } }, { poolId: "studio" })).toBe("fill");
    expect(resolvePlacementStrategy({ auth: { placement: { strategy: "reserve" } } }, { poolId: "studio" })).toBe(
      "reserve",
    );

    // Studio with install-wide fill places on list-order first (anthropic:a), while Default Pool uses soonest-refill (anthropic:b).
    expect(
      placeSessionAccount({
        cfg: { auth: { placement: { strategy: "fill" } } },
        store,
        provider: "anthropic",
        poolId: "studio",
        now: NOW,
        deps,
      }),
    ).toBe("anthropic:a");
    expect(
      placeSessionAccount({
        cfg: { auth: { placement: { strategy: "fill" } } },
        store,
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now: NOW,
        deps,
      }),
    ).toBe("anthropic:b");

    // Clearing Default Pool back to inherit restores install-wide behavior.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:a", "anthropic:b"],
      strategy: { kind: "inherit" },
      placement: undefined,
    });
    expect(resolvePlacementStrategy(undefined, { poolId: DEFAULT_ACCOUNT_POOL_ID })).toBe("spread");
    expect(
      resolvePlacementStrategy({ auth: { placement: { strategy: "fill" } } }, { poolId: DEFAULT_ACCOUNT_POOL_ID }),
    ).toBe("fill");
  });
});
