import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { clearCliProxyConnectionHealth } from "../../../extensions/cliproxy/src/virtual-account-errors.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { isOptionalAddonPresent, loadOptionalAddonPlugin } from "../../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { resolveRunFastMode } from "../pi-embedded-runner/run/chat-fast-mode.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../providers/virtual-account-adapter.js";
import {
  candidateOf,
  liveDeps,
  placedAccountMovedAtLimit,
  placeSessionAccount,
  readingOf,
  sessionAccountSource,
  settleSessionAccount,
  type SessionPlacementDeps,
} from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import { isPastStopPoint } from "./placer.js";
import type { AuthProfileStore } from "./types.js";

// The Claude sign-in add-on, which a public tree leaves out: its tests skip themselves without it.
const anthropicSubscriptionPlugin = await loadOptionalAddonPlugin<typeof anthropicPlugin>("anthropic-subscription");

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, ...(anthropicSubscriptionPlugin ? [anthropicSubscriptionPlugin] : [])]);

// The placer's wiring (account placement, part 4): which accounts it may
// choose among, what it reads for room, and the account a session keeps.

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const IDS = ["anthropic:d2", "anthropic:d4", "anthropic:d1"];

function store(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      IDS.map((id) => [
        id,
        { type: "oauth", provider: "anthropic", access: `at-${id}`, refresh: `rt-${id}`, expires: NOW + HOUR },
      ]),
    ),
    order: { anthropic: [...IDS] },
    ...over,
  } as AuthProfileStore;
}

function deps(usage: Record<string, number> = {}, recent = new RecentPlacements()): SessionPlacementDeps {
  return {
    usageOf: (profileId) =>
      profileId in usage
        ? { windows: [{ label: "5h", usedPercent: usage[profileId], accountWide: true }], fresh: true }
        : undefined,
    profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
    recent,
    requestRead: () => {},
  };
}

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s", updatedAt: 1, ...over };
}

describe("placeSessionAccount", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lands six new sessions across three accounts under spread, the default",
    () => {
      const shared = deps();
      const placed = Array.from({ length: 6 }, () =>
        placeSessionAccount({ store: store(), provider: "anthropic", now: NOW, deps: shared }),
      );
      const byId = (a?: string, b?: string) => (a ?? "").localeCompare(b ?? "");
      expect(placed.toSorted(byId)).toEqual([...IDS, ...IDS].toSorted(byId));
      expect(new Set(placed.slice(0, 3)).size).toBe(3);
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("takes the operator's order under fill", () => {
    const cfg = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
    const shared = deps({ "anthropic:d2": 80 });
    const placed = Array.from({ length: 3 }, () =>
      placeSessionAccount({ cfg, store: store(), provider: "anthropic", now: NOW, deps: shared }),
    );
    expect(placed).toEqual(["anthropic:d2", "anthropic:d2", "anthropic:d2"]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("never places on a cooled account", () => {
    const cooled = store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });
    expect(placeSessionAccount({ store: cooled, provider: "anthropic", now: NOW, deps: deps() })).toBe("anthropic:d4");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))("reads the room from the usage snapshot", () => {
    const placed = placeSessionAccount({
      store: store(),
      provider: "anthropic",
      now: NOW,
      deps: deps({ "anthropic:d2": 70, "anthropic:d4": 40, "anthropic:d1": 55 }),
    });
    expect(placed).toBe("anthropic:d4");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "chooses only among a harness's own pool when one is listed, and counts each placement",
    () => {
      const shared = deps();
      const listed = ["anthropic:d1", "anthropic:d4"];
      const placed = [1, 2, 3].map(() =>
        placeSessionAccount({ store: store(), provider: "anthropic", listed, now: NOW, deps: shared }),
      );
      expect(placed).toEqual(["anthropic:d1", "anthropic:d4", "anthropic:d1"]);
      expect(shared.recent.count("anthropic:d2", NOW)).toBe(0);
    },
  );

  it("places nothing for a provider with no account", () => {
    expect(placeSessionAccount({ store: store(), provider: "openai", now: NOW, deps: deps() })).toBeUndefined();
  });
});

describe("settleSessionAccount places a session with no account", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "places a spawned helper once and it keeps that account turn after turn, whatever the meters do",
    () => {
      const helper = entry({ spawnedBy: "agent:main:main", compactionCount: 2 });
      const first = settleSessionAccount({
        entry: helper,
        store: store(),
        provider: "anthropic",
        now: NOW,
        deps: deps({ "anthropic:d2": 50, "anthropic:d4": 10, "anthropic:d1": 30 }),
      });
      expect(first).toBe("anthropic:d4");
      expect(helper).toMatchObject({
        authProfileOverride: "anthropic:d4",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 2,
      });
      // Later turns: d4 fills and another account is emptier, but nothing moves.
      for (let turn = 0; turn < 3; turn += 1) {
        const again = settleSessionAccount({
          entry: helper,
          store: store(),
          provider: "anthropic",
          now: NOW + turn * HOUR,
          deps: deps({ "anthropic:d2": 0, "anthropic:d4": 85, "anthropic:d1": 0 }),
        });
        expect(again).toBeUndefined();
        expect(helper.authProfileOverride).toBe("anthropic:d4");
      }
    },
  );

  it("never replaces an account named on purpose", () => {
    const named = entry({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "user" });
    const placed = settleSessionAccount({
      entry: named,
      store: store(),
      provider: "anthropic",
      now: NOW,
      deps: deps({ "anthropic:d1": 89 }),
    });
    expect(placed).toBeUndefined();
    expect(named).toMatchObject({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "user" });
  });

  it("writes nothing when there is no account to place", () => {
    const row = entry();
    expect(
      settleSessionAccount({ entry: row, store: store(), provider: "openai", now: NOW, deps: deps() }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBeUndefined();
  });
});

describe("settleSessionAccount keeps a placed account until it cannot serve", () => {
  const placedRow = (over: Partial<SessionEntry> = {}) =>
    entry({
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
      compactionCount: 0,
      ...over,
    });

  it("moves nothing after a compaction, so the new prefix is cached on the account it already uses", () => {
    const row = placedRow({ compactionCount: 1 });
    expect(
      settleSessionAccount({
        entry: row,
        store: store(),
        provider: "anthropic",
        now: NOW,
        deps: deps({ "anthropic:d2": 60, "anthropic:d4": 0 }),
      }),
    ).toBeUndefined();
    expect(row).toMatchObject({ authProfileOverride: "anthropic:d2", authProfileOverrideCompactionCount: 0 });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "places the session again when its account is at a usage limit",
    () => {
      const row = placedRow({ compactionCount: 4 });
      const limited = store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });
      const moved = settleSessionAccount({ entry: row, store: limited, provider: "anthropic", now: NOW, deps: deps() });
      expect(moved).toBe("anthropic:d4");
      expect(row).toMatchObject({
        authProfileOverride: "anthropic:d4",
        authProfileOverrideSource: "auto",
        authProfileOverrideCompactionCount: 4,
      });
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "places the session again when its account is in a failure window",
    () => {
      const row = placedRow();
      const failing = store({ usageStats: { "anthropic:d2": { errorCount: 3, cooldownUntil: NOW + HOUR } } });
      expect(
        settleSessionAccount({ entry: row, store: failing, provider: "anthropic", now: NOW, deps: deps() }),
      ).not.toBe("anthropic:d2");
      expect(row.authProfileOverride).not.toBe("anthropic:d2");
    },
  );

  it("records the move off a plan at its limit onto a key, so the chat's fast mode doesn't follow it there", () => {
    const accounts = {
      version: 1,
      profiles: {
        "openai:plan": { type: "api_key", provider: "openai", key: "test-plan" }, // secret-scan-ok: inert fixture
        "openai:key": { type: "api_key", provider: "openai", key: "test-key" }, // secret-scan-ok: inert fixture
      },
      order: { openai: ["openai:plan", "openai:key"] },
      usageStats: { "openai:plan": { usageCooldownUntil: NOW + HOUR } },
      accountPlace: { "openai:plan": "routable", "openai:key": "routable" },
    } as unknown as AuthProfileStore;
    const row = placedRow({ authProfileOverride: "openai:plan", fastMode: true, fastModeCostShown: true });
    expect(settleSessionAccount({ entry: row, store: accounts, provider: "openai", now: NOW, deps: deps() })).toBe(
      "openai:key",
    );
    expect(row.authProfileMove).toEqual({ from: "openai:plan", to: "openai:key", at: NOW, cause: "limit" });
    const asked = (from: "subscription" | "api") =>
      resolveRunFastMode({
        chatFastMode: true,
        row,
        onHandedModel: true,
        handedAccount: "openai:key",
        startedOn: "openai:key",
        account: "openai:key",
        kindOf: (id) => (id === "openai:plan" ? from : "api"),
      });
    expect(asked("subscription")).toBeUndefined();
    expect(asked("api")).toBe(true);
  });

  it("remembers the plan when the key it moved to gives way to another key", () => {
    const profiles = Object.fromEntries(
      ["openai:plan", "openai:key", "openai:key2"].map((id) => [
        id,
        { type: "api_key", provider: "openai", key: `test-${id}` }, // secret-scan-ok: inert fixture
      ]),
    );
    const accounts = (...atLimit: string[]) =>
      ({
        version: 1,
        profiles,
        order: { openai: Object.keys(profiles) },
        usageStats: Object.fromEntries(atLimit.map((id) => [id, { usageCooldownUntil: NOW + HOUR }])),
        accountPlace: Object.fromEntries(Object.keys(profiles).map((id) => [id, "routable"])),
      }) as unknown as AuthProfileStore;
    const row = placedRow({
      authProfileOverride: "openai:key",
      authProfileMove: { from: "openai:plan", to: "openai:key", at: 1, cause: "limit" },
      fastMode: true,
      fastModeCostShown: true,
    });
    const store = accounts("openai:plan", "openai:key");
    expect(settleSessionAccount({ entry: row, store, provider: "openai", now: NOW, deps: deps() })).toBe("openai:key2");
    expect(
      resolveRunFastMode({
        chatFastMode: true,
        row,
        onHandedModel: true,
        handedAccount: "openai:key2",
        startedOn: "openai:key2",
        account: "openai:key2",
        kindOf: (id) => (id === "openai:plan" ? "subscription" : "api"),
      }),
    ).toBeUndefined();
  });

  it("writes no move for a session placed for the first time", () => {
    const row = entry();
    settleSessionAccount({ entry: row, store: store(), provider: "anthropic", now: NOW, deps: deps() });
    expect(row.authProfileMove).toBeUndefined();
  });

  it("keeps an account named on purpose even at a limit", () => {
    const row = placedRow({ authProfileOverrideSource: "user" });
    const limited = store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });
    expect(
      settleSessionAccount({ entry: row, store: limited, provider: "anthropic", now: NOW, deps: deps() }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBe("anthropic:d2");
  });

  it("reads a row from before the source was recorded as placed when it carries the compaction mark", () => {
    const legacy = placedRow({ authProfileOverrideSource: undefined });
    expect(sessionAccountSource(legacy)).toBe("auto");
    expect(
      sessionAccountSource(
        placedRow({ authProfileOverrideSource: undefined, authProfileOverrideCompactionCount: undefined }),
      ),
    ).toBe("user");
    expect(sessionAccountSource(entry())).toBeUndefined();
  });
});

describe("RecentPlacements", () => {
  it("counts an account's placements for ten minutes", () => {
    const recent = new RecentPlacements();
    recent.record("anthropic:d2", NOW);
    recent.record("anthropic:d2", NOW + 9 * 60_000);
    expect(recent.count("anthropic:d2", NOW + 9 * 60_000)).toBe(2);
    expect(recent.count("anthropic:d2", NOW + 11 * 60_000)).toBe(1);
    expect(recent.count("anthropic:d4", NOW)).toBe(0);
  });
});

describe("placedAccountMovedAtLimit", () => {
  const cooled = () => store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });

  it("is the placed account when the run moved off it at a limit to another of the same provider", () => {
    expect(
      placedAccountMovedAtLimit({
        store: cooled(),
        startedOn: "anthropic:d2",
        startedOnSource: "auto",
        servedOn: "anthropic:d4",
        now: NOW,
      }),
    ).toBe("anthropic:d2");
  });

  it("is nothing for a rotation that only throttled the account for a moment, not a usage cooldown", () => {
    const throttled = store({ usageStats: { "anthropic:d2": { cooldownUntil: NOW + 60_000 } } });
    expect(
      placedAccountMovedAtLimit({
        store: throttled,
        startedOn: "anthropic:d2",
        startedOnSource: "auto",
        servedOn: "anthropic:d4",
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it("is nothing for a rotation off a healthy account, a user's pin, or no move", () => {
    const base = { startedOn: "anthropic:d2", servedOn: "anthropic:d4", now: NOW };
    expect(placedAccountMovedAtLimit({ ...base, store: store(), startedOnSource: "auto" })).toBeUndefined();
    expect(placedAccountMovedAtLimit({ ...base, store: cooled(), startedOnSource: "user" })).toBeUndefined();
    expect(
      placedAccountMovedAtLimit({ ...base, store: cooled(), startedOnSource: "auto", servedOn: "anthropic:d2" }),
    ).toBeUndefined();
  });

  it("is nothing for a move to another provider's account", () => {
    const mixed = cooled();
    mixed.profiles["openai:work"] = { type: "api_key", provider: "openai", key: "sk-o" } as never;
    expect(
      placedAccountMovedAtLimit({
        store: mixed,
        startedOn: "anthropic:d2",
        startedOnSource: "auto",
        servedOn: "openai:work",
        now: NOW,
      }),
    ).toBeUndefined();
  });

  it("recognizes a per-model cooldown on the failing model so virtual/router limit moves persist immediately (T-1213)", () => {
    const modelCooled = store({
      usageStats: {
        "anthropic:d2": {
          modelCooldowns: {
            "claude-opus-5-5": { until: NOW + HOUR, reason: "account_model_cooldown" },
          },
        },
      },
    });
    expect(
      placedAccountMovedAtLimit({
        store: modelCooled,
        startedOn: "anthropic:d2",
        startedOnSource: "auto",
        servedOn: "anthropic:d4",
        modelId: "claude-opus-5-5",
        now: NOW,
      }),
    ).toBe("anthropic:d2");
    // Unrelated model on the same account is still healthy and does not move.
    expect(
      placedAccountMovedAtLimit({
        store: modelCooled,
        startedOn: "anthropic:d2",
        startedOnSource: "auto",
        servedOn: "anthropic:d4",
        modelId: "claude-sonnet-5-5",
        now: NOW,
      }),
    ).toBeUndefined();
  });
});

it("writes no account stored under another spelling of the provider, which the agent path would clear every turn", () => {
  const aliased = store();
  for (const id of IDS) {
    (aliased.profiles[id] as { provider: string }).provider = "Anthropic";
  }
  const row = entry();
  expect(
    settleSessionAccount({ entry: row, store: aliased, provider: "anthropic", now: NOW, deps: deps() }),
  ).toBeUndefined();
  expect(row.authProfileOverride).toBeUndefined();
});

describe("the held reading", () => {
  const snapshot = (over: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot => ({
    provider: "anthropic",
    displayName: "Claude",
    profileId: "anthropic:d2",
    windows: [{ label: "5h", usedPercent: 40, resetAt: NOW + HOUR, accountWide: true }],
    lastSuccessAt: NOW - 60_000,
    ...over,
  });

  it("is fresh when read lately with no issue", () => {
    expect(readingOf(snapshot(), NOW)).toEqual({ windows: snapshot().windows, fresh: true });
  });

  it("is not fresh when flagged stale, when its refresh failed, or when its last read is old", () => {
    expect(readingOf(snapshot({ stale: true }), NOW)?.fresh).toBe(false);
    expect(readingOf(snapshot({ refreshIssue: { message: "HTTP 429", observedAt: NOW } }), NOW)?.fresh).toBe(false);
    expect(readingOf(snapshot({ lastSuccessAt: NOW - 3 * HOUR }), NOW)?.fresh).toBe(false);
    expect(readingOf(snapshot({ lastSuccessAt: undefined }), NOW)?.fresh).toBe(false);
  });

  it("is nothing for an account never read, or read only as an error", () => {
    expect(readingOf(undefined, NOW)).toBeUndefined();
    expect(readingOf(snapshot({ windows: [], error: "HTTP 401" }), NOW)).toBeUndefined();
  });

  it("reads a window that has reset since as empty", () => {
    const reset = snapshot({ windows: [{ label: "5h", usedPercent: 99, resetAt: NOW - 1, accountWide: true }] });
    expect(readingOf(reset, NOW)?.windows[0]?.usedPercent).toBe(0);
  });
});

describe("placing asks for a read of accounts it cannot read", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "asks, without waiting, for each account with no fresh reading, and never for a fresh one",
    () => {
      const asked: string[] = [];
      const shared = { ...deps({ "anthropic:d2": 30 }), requestRead: (provider: string) => asked.push(provider) };
      placeSessionAccount({ store: store(), provider: "anthropic", now: NOW, deps: shared });
      expect(asked).toEqual(["anthropic"]);
      const allRead = {
        ...deps({ "anthropic:d2": 30, "anthropic:d4": 30, "anthropic:d1": 30 }),
        requestRead: (provider: string) => asked.push(provider),
      };
      placeSessionAccount({ store: store(), provider: "anthropic", now: NOW, deps: allRead });
      expect(asked).toEqual(["anthropic"]);
    },
  );
});

describe("router via accounts keep their real Claude placement profile", () => {
  const ROUTER_KEY = "router-client-test-value"; // secret-scan-ok: test fixture
  const ARC_USE_ON = { allowed: true, by: "operator", at: "2026-12-10T14:20:00Z" } as const;
  const VIA_IDS = [
    "anthropic:via:cliproxy:a5",
    "anthropic:via:cliproxy:a4",
    "anthropic:via:cliproxy:a3",
    "anthropic:via:cliproxy:a1",
    "anthropic:via:cliproxy:a7",
  ] as const;

  beforeEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());
  });

  afterEach(() => {
    clearVirtualAccountAdaptersForTests();
    clearCliProxyConnectionHealth();
  });

  function viaStore(): AuthProfileStore {
    const planByPrefix: Record<string, string> = {
      a5: "Claude Max 20x",
      a4: "Claude Max 20x",
      a3: "Claude Max 20x",
      a1: "Claude Pro",
      a7: "Claude Max 20x",
    };
    const emailByPrefix: Record<string, string> = {
      a5: "d3@example.com",
      a4: "d1@example.com",
      a3: "d2@example.com",
      a1: "pro-owner@example.com",
      a7: "d4@example.com",
    };
    const profiles: AuthProfileStore["profiles"] = {
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: ROUTER_KEY,
      },
    };
    const accounts: Record<string, Record<string, unknown>> = {};
    const arcUse: Record<string, typeof ARC_USE_ON> = {};
    for (const id of VIA_IDS) {
      const prefix = id.split(":").at(-1) ?? "";
      const plan = planByPrefix[prefix];
      const email = emailByPrefix[prefix];
      profiles[id] = {
        type: "api_key",
        provider: "anthropic",
        key: ROUTER_KEY,
        accountKind: "subscription",
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix,
          ref: `auth-${prefix}`,
          label: "CLIProxyAPI",
        },
        display: { email, status: "active" },
      };
      // Mirrors `syncVirtualAccountPlanFromUsageSnapshot`: branded label in plan/planLabel, no rateTier.
      accounts[id] = {
        provider: "anthropic",
        profileSource: "oauth",
        email,
        plan,
        planLabel: plan,
        fetchedAt: NOW - 60_000,
        details: { viaRef: `auth-${prefix}` },
      };
      arcUse[id] = ARC_USE_ON;
    }
    return {
      version: 1,
      profiles,
      order: { anthropic: [...VIA_IDS] },
      usageStats: {
        "anthropic:via:cliproxy:a5": { usageCooldownUntil: NOW + 14 * HOUR },
      },
      arcUse,
      accounts,
    } as unknown as AuthProfileStore;
  }

  function viaDeps(
    readings: Record<string, { fiveHour: number; week: number }>,
    recent = new RecentPlacements(),
  ): SessionPlacementDeps {
    const live = liveDeps();
    return {
      usageOf: (profileId) => {
        const reading = readings[profileId];
        return reading
          ? {
              windows: [
                { label: "5h", usedPercent: reading.fiveHour, accountWide: true },
                { label: "Week", usedPercent: reading.week, accountWide: true },
              ],
              fresh: true,
            }
          : undefined;
      },
      profileOf: live.profileOf,
      recent,
      requestRead: () => {},
    };
  }

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "places onto open Max 20x via accounts (a3/a4), not only a7, while keeping Pro (a1) past its stop",
    () => {
      const readings = {
        "anthropic:via:cliproxy:a5": { fiveHour: 100, week: 100 },
        "anthropic:via:cliproxy:a4": { fiveHour: 10, week: 83 },
        "anthropic:via:cliproxy:a3": { fiveHour: 5, week: 79 },
        "anthropic:via:cliproxy:a1": { fiveHour: 0, week: 83 },
        // a7's 5-hour window is its scarce one (spread scores the fuller of the two windows), so a3 and a4 lead.
        "anthropic:via:cliproxy:a7": { fiveHour: 90, week: 37 },
      };
      const s = viaStore();
      const shared = viaDeps(readings);
      const pastStop = (profileId: string) =>
        isPastStopPoint(candidateOf({ store: s, provider: "anthropic", profileId, now: NOW, deps: shared }));

      expect(pastStop("anthropic:via:cliproxy:a1")).toBe(true);
      expect(pastStop("anthropic:via:cliproxy:a3")).toBe(false);
      expect(pastStop("anthropic:via:cliproxy:a4")).toBe(false);

      const first = placeSessionAccount({ store: s, provider: "anthropic", now: NOW, deps: shared });
      const second = placeSessionAccount({ store: s, provider: "anthropic", now: NOW, deps: shared });
      const third = placeSessionAccount({ store: s, provider: "anthropic", now: NOW, deps: shared });

      expect(first).toBe("anthropic:via:cliproxy:a3");
      expect(second).toBe("anthropic:via:cliproxy:a4");
      expect([first, second, third]).toEqual([
        "anthropic:via:cliproxy:a3",
        "anthropic:via:cliproxy:a4",
        "anthropic:via:cliproxy:a3",
      ]);
      expect([first, second, third]).not.toContain("anthropic:via:cliproxy:a1");
      expect([first, second, third]).not.toContain("anthropic:via:cliproxy:a5");

      // Harness placement (`gateway/harness-pool/place.ts`) calls `placeSessionAccount` with `listed`.
      const harnessDeps = viaDeps(readings);
      const harnessFirst = placeSessionAccount({
        store: s,
        provider: "anthropic",
        listed: VIA_IDS,
        now: NOW,
        deps: harnessDeps,
      });
      const harnessSecond = placeSessionAccount({
        store: s,
        provider: "anthropic",
        listed: VIA_IDS,
        now: NOW,
        deps: harnessDeps,
      });
      expect([harnessFirst, harnessSecond]).toEqual(["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a4"]);
    },
  );
});
