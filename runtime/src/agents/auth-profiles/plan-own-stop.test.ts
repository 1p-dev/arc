import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAnthropicPlacementProfile } from "../../../extensions/anthropic-subscription/placement-profile.js";
import type { PlacementReading } from "./placement-reading.js";
import type { AuthProfileStore } from "./types.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

const readings = vi.hoisted(() => new Map<string, PlacementReading>());
const profileReads = vi.hoisted(() => ({ count: 0 }));
const activeStore = vi.hoisted(() => ({ current: { version: 1, profiles: {} } as AuthProfileStore }));

vi.mock("../auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles.js")>()),
  ensureAuthProfileStore: () => activeStore.current,
}));

vi.mock("./placement-reading.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./placement-reading.js")>()),
  heldReadingOf: (profileId: string) => readings.get(profileId),
  requestUsageRead: vi.fn(),
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  readProviderPlacementProfileWithPlugin: ({
    context,
  }: {
    context: { plan?: string; planLabel?: string; rateTier?: string };
  }) => {
    profileReads.count += 1;
    return readAnthropicPlacementProfile(context);
  },
}));

vi.mock("../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-auth.js")>()),
  resolveApiKeyForProvider: async (params: { profileId?: string }) => ({
    apiKey: `sk-ant-api-${params.profileId ?? "env"}`, // secret-scan-ok: test fixture
    mode: "api_key",
    source: "profile",
  }),
}));

const { isProfilePastPlanOwnStop, planOwnStopMatcher } = await import("./plan-own-stop.js");
const { selectAuthProfile } = await import("./select.js");
const { placeMovingSession } = await import("./place-moving-session.js");
const { createAccountWalk } = await import("../../gateway/protocol-proxy-account-walk.js");
const { resolveCompactionAccount } = await import("../compaction-account.js");
const { __testing: rotationTesting, runWithAuthProfileRotation } = await import("../auth-profile-rotation.js");

const oauth = (name: string) => ({
  type: "oauth" as const,
  provider: "anthropic",
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + HOUR,
});

function makeStore(cooled: string[] = []): AuthProfileStore {
  const usageStats: NonNullable<AuthProfileStore["usageStats"]> = {};
  for (const id of cooled) {
    usageStats[id] = { usageCooldownUntil: NOW + HOUR, usageCooldownReason: "rate-limit-burst" };
  }
  return {
    version: 1,
    profiles: {
      "anthropic:d3": oauth("d3"),
      "anthropic:via:cliproxy:a1": oauth("a1"),
      "anthropic:d1": oauth("d1"),
    },
    order: { anthropic: ["anthropic:d3", "anthropic:via:cliproxy:a1", "anthropic:d1"] },
    usageStats,
    accounts: {
      "anthropic:d3": { plan: "max", rateTier: "max_20x" },
      "anthropic:via:cliproxy:a1": { plan: "pro" },
      "anthropic:d1": { plan: "max", rateTier: "max_5x" },
    },
  } as unknown as AuthProfileStore;
}

const fresh = (fiveHour: number, week: number): PlacementReading => ({
  fresh: true,
  windows: [
    { label: "5h", usedPercent: fiveHour },
    { label: "Week", usedPercent: week },
  ],
});

describe("plan-own-stop live check and walk integration", () => {
  afterEach(() => {
    rotationTesting.setDepsForTest(null);
  });

  beforeEach(() => {
    readings.clear();
    profileReads.count = 0;
    activeStore.current = makeStore();
  });

  it("identifies a Pro past 75% on a fresh reading, ignores Max at 98% and stale or missing readings", () => {
    const store = makeStore();

    // Missing reading short-circuits without consulting provider plugins.
    expect(
      isProfilePastPlanOwnStop({ store, provider: "anthropic", profileId: "anthropic:via:cliproxy:a1", now: NOW }),
    ).toBe(false);
    expect(profileReads.count).toBe(0);

    // Stale reading also returns false without demoting.
    readings.set("anthropic:via:cliproxy:a1", { ...fresh(20, 85), fresh: false });
    expect(
      isProfilePastPlanOwnStop({ store, provider: "anthropic", profileId: "anthropic:via:cliproxy:a1", now: NOW }),
    ).toBe(false);
    expect(profileReads.count).toBe(0);

    // Fresh Pro at 74% is open; at 80% Week it is past its plan's own stop.
    readings.set("anthropic:via:cliproxy:a1", fresh(10, 74));
    expect(
      isProfilePastPlanOwnStop({ store, provider: "anthropic", profileId: "anthropic:via:cliproxy:a1", now: NOW }),
    ).toBe(false);

    readings.set("anthropic:via:cliproxy:a1", fresh(10, 80));
    expect(
      isProfilePastPlanOwnStop({ store, provider: "anthropic", profileId: "anthropic:via:cliproxy:a1", now: NOW }),
    ).toBe(true);

    // Max at 98% has no provider stopNewAt and is never demoted by the plan-own-stop check.
    readings.set("anthropic:d1", fresh(98, 98));
    expect(isProfilePastPlanOwnStop({ store, provider: "anthropic", profileId: "anthropic:d1", now: NOW })).toBe(false);
  });

  it("keeps a fill-pool failover off a Pro past 75% while an open Max exists, and tries Pro last when nothing else is open", () => {
    const store = makeStore(["anthropic:d3"]);
    readings.set("anthropic:via:cliproxy:a1", fresh(15, 80));
    readings.set("anthropic:d1", fresh(30, 40));

    const fillCfg = { auth: { placement: { strategy: "fill" as const } } };

    // Fill pool order is [d3 (cooled), a1 (Pro 80%), d1 (Max 40%)]: failover skips a1 and lands on d1.
    const sel = selectAuthProfile({
      cfg: fillCfg,
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:d3",
      preferredSource: "auto",
      isPastPlanStop: planOwnStopMatcher({ store, provider: "anthropic", cfg: fillCfg, now: NOW }),
      chooseMove: (among) => placeMovingSession({ cfg: fillCfg, store, provider: "anthropic", among, now: NOW }),
      now: NOW,
    });
    expect(sel.profileId).toBe("anthropic:d1");
    expect(sel.order).toEqual(["anthropic:d1", "anthropic:via:cliproxy:a1", "anthropic:d3"]);

    // When d1 is also cooled, the walk falls back to Pro (tier 2) rather than failing the turn.
    const bothMaxCooled = makeStore(["anthropic:d3", "anthropic:d1"]);
    const fallback = selectAuthProfile({
      cfg: fillCfg,
      store: bothMaxCooled,
      provider: "anthropic",
      preferredProfile: "anthropic:d3",
      preferredSource: "auto",
      isPastPlanStop: planOwnStopMatcher({ store: bothMaxCooled, provider: "anthropic", cfg: fillCfg, now: NOW }),
      chooseMove: (among) =>
        placeMovingSession({ cfg: fillCfg, store: bothMaxCooled, provider: "anthropic", among, now: NOW }),
      now: NOW,
    });
    expect(fallback.profileId).toBe("anthropic:via:cliproxy:a1");
    expect(fallback.allInCooldown).toBe(false);

    // Healthy user pin on Pro past 75% is still honoured first.
    const pinned = selectAuthProfile({
      cfg: fillCfg,
      store,
      provider: "anthropic",
      preferredProfile: "anthropic:via:cliproxy:a1",
      preferredSource: "user",
      isPastPlanStop: planOwnStopMatcher({ store, provider: "anthropic", cfg: fillCfg, now: NOW }),
      now: NOW,
    });
    expect(pinned.profileId).toBe("anthropic:via:cliproxy:a1");
  });

  it("demotes a Pro past 75% behind open Max accounts in createAccountWalk, trying Pro last when open accounts are exhausted", async () => {
    const store = makeStore();
    readings.set("anthropic:via:cliproxy:a1", fresh(10, 80));
    readings.set("anthropic:d1", fresh(25, 35));
    readings.set("anthropic:d3", fresh(15, 20));

    // Listed order puts Pro (80%) ahead of open Max accounts; the walk tries open Maxes first and Pro last.
    const walk = createAccountWalk({
      provider: "anthropic",
      model: { provider: "anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
      store,
      agentDir: "/test/agent",
      listed: ["anthropic:via:cliproxy:a1", "anthropic:d1", "anthropic:d3"],
      now: () => NOW,
    });
    const order: Array<string | undefined> = [];
    for (let attempt = await walk.next(); attempt; attempt = await walk.next()) {
      order.push(attempt.profileId);
    }
    expect(order).toEqual(["anthropic:d1", "anthropic:d3", "anthropic:via:cliproxy:a1"]);
  });

  it("skips a Pro past 75% on compaction-account's no-account path when an open Max exists, and tries Pro last when none does", () => {
    activeStore.current = {
      ...makeStore(),
      order: { anthropic: ["anthropic:via:cliproxy:a1", "anthropic:d1"] },
    };
    readings.set("anthropic:via:cliproxy:a1", fresh(15, 80));
    readings.set("anthropic:d1", fresh(25, 40));

    // Unplaced session on an agent turn picks open Max d1, not Pro a1 past 75%.
    expect(
      resolveCompactionAccount({
        cfg: {},
        entry: { sessionId: "s-unplaced", updatedAt: 1 },
        provider: "anthropic",
        agentDir: "/test/agent",
        personsOwnChat: false,
      }),
    ).toEqual({ profileId: "anthropic:d1" });

    // When open Max d1 is cooled, falls back to Pro a1 (tier 2) rather than skipping compaction.
    activeStore.current = {
      ...makeStore(["anthropic:d1", "anthropic:d3"]),
      order: { anthropic: ["anthropic:via:cliproxy:a1", "anthropic:d1"] },
    };
    expect(
      resolveCompactionAccount({
        cfg: {},
        entry: { sessionId: "s-unplaced", updatedAt: 1 },
        provider: "anthropic",
        agentDir: "/test/agent",
        personsOwnChat: false,
      }),
    ).toEqual({ profileId: "anthropic:via:cliproxy:a1" });
  });

  it("rotates past a Pro at 80% in runWithAuthProfileRotation when an open Max exists", async () => {
    const store = makeStore();
    readings.set("anthropic:via:cliproxy:a1", fresh(15, 80));
    readings.set("anthropic:d1", fresh(25, 40));

    rotationTesting.setDepsForTest({
      loadAuthProfileStoreForRuntime: () => store,
      getApiKeyForModel: async (params: { profileId?: string }) => ({
        apiKey: `sk-fixture-${params.profileId}`, // secret-scan-ok: test fixture
        profileId: params.profileId,
        source: `profile:${params.profileId}`,
        mode: "api-key" as const,
      }),
      prepareProviderRuntimeAuth: async () => undefined,
    } as unknown as Parameters<typeof rotationTesting.setDepsForTest>[0]);

    const seen: Array<string | undefined> = [];
    const rotatedTo: string[] = [];
    const model = {
      provider: "anthropic",
      id: "claude-haiku-4-5-20251001",
      api: "anthropic-messages",
    } as unknown as Model<Api>;

    const result = await runWithAuthProfileRotation({
      model,
      preferredProfileId: "anthropic:d3",
      fallback: { apiKey: "inherited" },
      now: () => NOW,
      onEvent: (event) => {
        if (event.kind === "rotate") {
          rotatedTo.push(event.to);
        }
      },
      attempt: async (binding) => {
        seen.push(binding.profileId);
        if (binding.profileId === "anthropic:d3") {
          throw new Error("403 terminated");
        }
        return "ok";
      },
    });

    expect(result).toBe("ok");
    // Order is [d3, a1 (Pro 80%), d1 (Max 40%)]: rotation must skip a1 and serve on d1.
    expect(seen).toEqual(["anthropic:d3", "anthropic:d1"]);
    expect(rotatedTo).toEqual(["anthropic:d1"]);
  });
});
