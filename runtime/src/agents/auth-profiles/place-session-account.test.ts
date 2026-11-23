import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { UsageWindow } from "../../infra/provider-usage.types.js";
import {
  ensureSessionAccount,
  placedAccountMovedAtLimit,
  placeSessionAccount,
  type SessionPlacementDeps,
} from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import type { AuthProfileStore } from "./types.js";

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
    usageOf: (profileId): UsageWindow[] | undefined =>
      profileId in usage ? [{ label: "5h", usedPercent: usage[profileId], accountWide: true }] : undefined,
    profileOf: () => ({ weight: 1, stopNewAt: 90, windows: ["5h"] }),
    recent,
  };
}

function entry(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "s", updatedAt: 1, ...over };
}

describe("placeSessionAccount", () => {
  it("lands six new sessions across three accounts under spread, the default", () => {
    const shared = deps();
    const placed = Array.from({ length: 6 }, () =>
      placeSessionAccount({ store: store(), provider: "anthropic", now: NOW, deps: shared }),
    );
    const byId = (a?: string, b?: string) => (a ?? "").localeCompare(b ?? "");
    expect(placed.toSorted(byId)).toEqual([...IDS, ...IDS].toSorted(byId));
    expect(new Set(placed.slice(0, 3)).size).toBe(3);
  });

  it("takes the operator's order under fill", () => {
    const cfg = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
    const shared = deps({ "anthropic:d2": 80 });
    const placed = Array.from({ length: 3 }, () =>
      placeSessionAccount({ cfg, store: store(), provider: "anthropic", now: NOW, deps: shared }),
    );
    expect(placed).toEqual(["anthropic:d2", "anthropic:d2", "anthropic:d2"]);
  });

  it("never places on a cooled account", () => {
    const cooled = store({ usageStats: { "anthropic:d2": { usageCooldownUntil: NOW + HOUR } } });
    expect(placeSessionAccount({ store: cooled, provider: "anthropic", now: NOW, deps: deps() })).toBe("anthropic:d4");
  });

  it("reads the room from the usage snapshot", () => {
    const placed = placeSessionAccount({
      store: store(),
      provider: "anthropic",
      now: NOW,
      deps: deps({ "anthropic:d2": 70, "anthropic:d4": 40, "anthropic:d1": 55 }),
    });
    expect(placed).toBe("anthropic:d4");
  });

  it("chooses only among a harness's own pool when one is listed, and counts each placement", () => {
    const shared = deps();
    const listed = ["anthropic:d1", "anthropic:d4"];
    const placed = [1, 2, 3].map(() =>
      placeSessionAccount({ store: store(), provider: "anthropic", listed, now: NOW, deps: shared }),
    );
    expect(placed).toEqual(["anthropic:d1", "anthropic:d4", "anthropic:d1"]);
    expect(shared.recent.count("anthropic:d2", NOW)).toBe(0);
  });

  it("places nothing for a provider with no account", () => {
    expect(placeSessionAccount({ store: store(), provider: "openai", now: NOW, deps: deps() })).toBeUndefined();
  });
});

describe("ensureSessionAccount", () => {
  it("places a spawned helper once and it keeps that account turn after turn, whatever the meters do", () => {
    const helper = entry({ spawnedBy: "agent:main:main", compactionCount: 2 });
    const first = ensureSessionAccount({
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
      const again = ensureSessionAccount({
        entry: helper,
        store: store(),
        provider: "anthropic",
        now: NOW + turn * HOUR,
        deps: deps({ "anthropic:d2": 0, "anthropic:d4": 85, "anthropic:d1": 0 }),
      });
      expect(again).toBeUndefined();
      expect(helper.authProfileOverride).toBe("anthropic:d4");
    }
  });

  it("never replaces an account named on purpose", () => {
    const named = entry({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "user" });
    const placed = ensureSessionAccount({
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
      ensureSessionAccount({ entry: row, store: store(), provider: "openai", now: NOW, deps: deps() }),
    ).toBeUndefined();
    expect(row.authProfileOverride).toBeUndefined();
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
});

it("writes no account stored under another spelling of the provider, which the agent path would clear every turn", () => {
  const aliased = store();
  for (const id of IDS) {
    (aliased.profiles[id] as { provider: string }).provider = "Anthropic";
  }
  const row = entry();
  expect(
    ensureSessionAccount({ entry: row, store: aliased, provider: "anthropic", now: NOW, deps: deps() }),
  ).toBeUndefined();
  expect(row.authProfileOverride).toBeUndefined();
});
