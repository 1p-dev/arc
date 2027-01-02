import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { placeHarnessAccount } from "../../gateway/harness-pool/place.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool } from "../routing/pools-store.js";
import { setRoutingDbPathForTests } from "../routing/store.js";
import { clearRestingAccountsForTests, noteAccountResting } from "./account-rest.js";
import { moveColdSessionAccount, placeMovingSession, settleSessionAccountForTurn } from "./place-moving-session.js";
import { placeSessionAccount, resolvePlacementStrategy, type SessionPlacementDeps } from "./place-session-account.js";
import { RecentPlacements } from "./placement-recent.js";
import type { PlacementWhy } from "./placer.js";
import { selectAuthProfile } from "./select.js";
import type { AuthProfileStore } from "./types.js";

const NOW = 1_796_900_000_000;
const HOUR = 60 * 60_000;
const MIN = 60_000;
const MAX = { weight: 1, stopNewAt: 90, windows: ["5h", "Week"] } as const;

const A2 = "anthropic:via:cliproxy:a2";
const D1 = "anthropic:default";

let tempDir = "";

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pool-fill-placement-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

function buildStore(over: Partial<AuthProfileStore> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [A2]: { type: "api_key", provider: "anthropic", key: "via-a2" },
      [D1]: { type: "token", provider: "anthropic", token: "direct-d1" },
      "anthropic:d2": { type: "token", provider: "anthropic", token: "d2" },
      "anthropic:d4": { type: "token", provider: "anthropic", token: "d4" },
      "anthropic:d1": { type: "token", provider: "anthropic", token: "d1" },
    },
    ...over,
  };
}

function makeDeps(
  usage: Record<string, number | { fiveHour: number; week?: number; fresh?: boolean }> = {},
): SessionPlacementDeps {
  return {
    usageOf: (id) => {
      const val = usage[id];
      if (val === undefined) {
        return undefined;
      }
      if (typeof val === "number") {
        return {
          windows: [
            { label: "5h", usedPercent: val, accountWide: true },
            { label: "Week", usedPercent: 10, accountWide: true },
          ],
          fresh: true,
        };
      }
      return {
        windows: [
          { label: "5h", usedPercent: val.fiveHour, accountWide: true },
          { label: "Week", usedPercent: val.week ?? 10, accountWide: true },
        ],
        fresh: val.fresh ?? true,
      };
    },
    profileOf: () => MAX,
    recent: new RecentPlacements(),
    requestRead: () => {},
  };
}

function seedPools(g1Placement: "fill" | "spread" | "reserve" | undefined): void {
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: DEFAULT_ACCOUNT_POOL_NAME,
    isDefault: true,
    accountOrder: ["anthropic:d2", "anthropic:d4", "anthropic:d1"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: [A2, D1],
    strategy: { kind: "inherit" },
    ...(g1Placement ? { placement: g1Placement } : {}),
  });
}

function sessionRow(over: Partial<SessionEntry> = {}): SessionEntry {
  return { sessionId: "sess-1", updatedAt: NOW - 10 * MIN, ...over };
}

describe("per-pool placement override (T-1210)", () => {
  it("g1 on fill puts new sessions on a2, fails over to anthropic:default when a2 cools or reads 100%, and returns to a2 once clear", () => {
    seedPools("fill");
    const deps = makeDeps({ [A2]: 43, [D1]: 0 });

    // Under fill, consecutive new sessions in g1 all land on a2 even though D1 has more room.
    expect(placeSessionAccount({ store: buildStore(), provider: "anthropic", poolId: "g1", now: NOW, deps })).toBe(A2);
    expect(placeSessionAccount({ store: buildStore(), provider: "anthropic", poolId: "g1", now: NOW, deps })).toBe(A2);
    expect(placeSessionAccount({ store: buildStore(), provider: "anthropic", poolId: "g1", now: NOW, deps })).toBe(A2);

    // Even past Max stopNewAt (90%), fill keeps filling a2 until its real limit or cooldown.
    const nearFullDeps = makeDeps({ [A2]: 95, [D1]: 0 });
    expect(
      placeSessionAccount({ store: buildStore(), provider: "anthropic", poolId: "g1", now: NOW, deps: nearFullDeps }),
    ).toBe(A2);

    // When a2 enters cooldown, new sessions go to anthropic:default.
    const cooledStore = buildStore({
      usageStats: { [A2]: { usageCooldownUntil: NOW + HOUR } },
    });
    expect(placeSessionAccount({ store: cooledStore, provider: "anthropic", poolId: "g1", now: NOW, deps })).toBe(D1);

    // When a2 is not cooling yet, a fresh 100% reading on a2 also sends new sessions to anthropic:default.
    const meterFullDeps = makeDeps({ [A2]: 100, [D1]: 0 });
    expect(
      placeSessionAccount({ store: buildStore(), provider: "anthropic", poolId: "g1", now: NOW, deps: meterFullDeps }),
    ).toBe(D1);

    // Once a2's cooldown expires and its window resets, new sessions return to a2.
    const recoveredDeps = makeDeps({ [A2]: 5, [D1]: 20 });
    expect(
      placeSessionAccount({
        store: cooledStore,
        provider: "anthropic",
        poolId: "g1",
        now: NOW + HOUR + MIN,
        deps: recoveredDeps,
      }),
    ).toBe(A2);
  });

  it("starts a manager's session on the account kept back when it comes first, and any other session elsewhere", () => {
    seedPools("reserve");
    const start = (role?: string) =>
      settleSessionAccountForTurn({
        entry: sessionRow(role ? { role } : {}),
        cfg: { auth: { placement: { reserve: A2 } } },
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        now: NOW,
        deps: makeDeps({ [A2]: 10, [D1]: 10 }),
      });
    expect(start("manager")).toBe(A2);
    expect(start()).toBe(D1);
  });

  it("does not cold-move a quiet session off a2 at 90% under fill, while Default Pool on spread still cold-moves", () => {
    seedPools("fill");
    const cold = NOW - MIN;

    // g1 on fill: quiet cold session on a2 at 92% stays on a2 (keeps D1 clear).
    const g1Row = sessionRow({
      authProfileOverride: A2,
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
    });
    const g1Moved = moveColdSessionAccount({
      entry: g1Row,
      store: buildStore(),
      provider: "anthropic",
      poolId: "g1",
      cacheColdAt: cold,
      now: NOW,
      deps: makeDeps({ [A2]: 92, [D1]: 0 }),
    });
    expect(g1Moved).toBeUndefined();
    expect(g1Row.authProfileOverride).toBe(A2);

    // settleSessionAccountForTurn with coldMove also keeps g1 on a2 at 92%, and moves only when a2 cools.
    expect(
      settleSessionAccountForTurn({
        entry: g1Row,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: makeDeps({ [A2]: 92, [D1]: 0 }),
      }),
    ).toBeUndefined();
    expect(g1Row.authProfileOverride).toBe(A2);

    // Default Pool (unset -> inherits spread): quiet cold session on d2 at 92% still moves to emptiest sibling.
    const defaultRow = sessionRow({
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 0,
    });
    const defaultMoved = moveColdSessionAccount({
      entry: defaultRow,
      store: buildStore(),
      provider: "anthropic",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      cacheColdAt: cold,
      now: NOW,
      deps: makeDeps({ "anthropic:d2": 92, "anthropic:d4": 10, "anthropic:d1": 40 }),
    });
    expect(defaultMoved).toBe("anthropic:d4");
    expect(defaultRow.authProfileOverride).toBe("anthropic:d4");
  });

  it("leaves other pools unchanged and inherits install-wide auth.placement.strategy when pool placement is unset", () => {
    seedPools("fill");
    const defaultDeps = makeDeps({ "anthropic:d2": 0, "anthropic:d4": 0, "anthropic:d1": 0 });
    const defaultPicks = [1, 2, 3].map(() =>
      placeSessionAccount({
        store: buildStore(),
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        now: NOW,
        deps: defaultDeps,
      }),
    );
    expect(defaultPicks).toEqual(["anthropic:d2", "anthropic:d4", "anthropic:d1"]);

    // A pool with placement unset inherits the install-wide strategy.
    seedPools(undefined);
    const fillCfg = { auth: { placement: { strategy: "fill" } } } as PlayerOneConfig;
    const spreadCfg = { auth: { placement: { strategy: "spread" } } } as PlayerOneConfig;
    expect(resolvePlacementStrategy(fillCfg, { poolId: "g1" })).toBe("fill");
    expect(resolvePlacementStrategy(spreadCfg, { poolId: "g1" })).toBe("spread");
    expect(resolvePlacementStrategy(undefined, { poolId: "g1" })).toBe("spread");

    const inheritDeps = makeDeps({ [A2]: 40, [D1]: 0 });
    expect(
      placeSessionAccount({
        cfg: fillCfg,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        now: NOW,
        deps: inheritDeps,
      }),
    ).toBe(A2);
    expect(
      placeSessionAccount({
        cfg: spreadCfg,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        now: NOW,
        deps: inheritDeps,
      }),
    ).toBe(D1);
  });

  it("applies pool placement to bound harness placement and moving sessions, while unbound harnesses inherit install-wide", () => {
    seedPools("fill");
    const harnessDeps = makeDeps({ [A2]: 60, [D1]: 0 });

    // Harness bound to g1 uses g1's fill override (stays on a2, ignoring D1's extra room).
    expect(
      placeHarnessAccount({
        store: buildStore(),
        provider: "anthropic",
        listed: [A2, D1],
        poolId: "g1",
        now: NOW,
        sessionKey: "agent:coder:acp:1",
        deps: harnessDeps,
      }),
    ).toBe(A2);

    // Unbound legacy harness (listed without poolId) ignores Default Pool's placement override and inherits install-wide.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: [A2, D1],
      strategy: { kind: "inherit" },
      placement: "fill",
    });
    expect(
      placeHarnessAccount({
        store: buildStore(),
        provider: "anthropic",
        listed: [A2, D1],
        now: NOW,
        sessionKey: "agent:coder:acp:2",
        deps: harnessDeps,
      }),
    ).toBe(D1);

    // placeMovingSession respects poolId placement (fill takes first available in order).
    expect(
      placeMovingSession({
        store: buildStore(),
        provider: "anthropic",
        among: [A2, D1],
        poolId: "g1",
        now: NOW,
        deps: makeDeps({ [A2]: 70, [D1]: 10 }),
      }),
    ).toBe(A2);
  });

  it("re-places a cold resumed auto session onto the first account in a fill pool while keeping warm, pinned, and spread unchanged (T-1211)", () => {
    seedPools("fill");
    const cold = NOW - MIN;
    const warm = NOW + 10 * MIN;

    // Cold Local lead on D1 (94%) resumes onto A2 (0%) in fill pool g1.
    const coldLead = sessionRow({
      authProfileOverride: D1,
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 1,
      compactionCount: 2,
    });
    expect(
      settleSessionAccountForTurn({
        entry: coldLead,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: makeDeps({ [A2]: 0, [D1]: 94 }),
      }),
    ).toBe(A2);
    expect(coldLead).toMatchObject({
      authProfileOverride: A2,
      authProfileOverrideSource: "auto",
      authProfileOverrideCompactionCount: 2,
      authProfileMove: { from: D1, to: A2, at: NOW, cause: "cache_cold" },
      updatedAt: NOW,
    });

    // Stays on D1 when A2 is at 100% limit or cooling.
    const coldWhileA2Full = sessionRow({ authProfileOverride: D1, authProfileOverrideSource: "auto" });
    expect(
      moveColdSessionAccount({
        entry: coldWhileA2Full,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        cacheColdAt: cold,
        now: NOW,
        deps: makeDeps({ [A2]: 100, [D1]: 50 }),
      }),
    ).toBeUndefined();
    expect(coldWhileA2Full.authProfileOverride).toBe(D1);

    // Warm session on D1 stays on D1 under fill.
    const warmLead = sessionRow({ authProfileOverride: D1, authProfileOverrideSource: "auto" });
    expect(
      settleSessionAccountForTurn({
        entry: warmLead,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        coldMove: { cacheColdAt: warm },
        now: NOW,
        deps: makeDeps({ [A2]: 0, [D1]: 94 }),
      }),
    ).toBeUndefined();
    expect(warmLead.authProfileOverride).toBe(D1);
    expect(warmLead.authProfileMove).toBeUndefined();

    // Pinned session on D1 stays on D1 under fill even when cold.
    const pinnedLead = sessionRow({ authProfileOverride: D1, authProfileOverrideSource: "user" });
    expect(
      settleSessionAccountForTurn({
        entry: pinnedLead,
        store: buildStore(),
        provider: "anthropic",
        poolId: "g1",
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: makeDeps({ [A2]: 0, [D1]: 94 }),
      }),
    ).toBeUndefined();
    expect(pinnedLead.authProfileOverride).toBe(D1);
    expect(pinnedLead.authProfileMove).toBeUndefined();

    // Default Pool (spread) is unchanged: a cold session under stopNewAt on d1 stays on d1.
    const spreadRow = sessionRow({ authProfileOverride: "anthropic:d1", authProfileOverrideSource: "auto" });
    expect(
      settleSessionAccountForTurn({
        entry: spreadRow,
        store: buildStore(),
        provider: "anthropic",
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        coldMove: { cacheColdAt: cold },
        now: NOW,
        deps: makeDeps({ "anthropic:d2": 0, "anthropic:d4": 0, "anthropic:d1": 50 }),
      }),
    ).toBeUndefined();
    expect(spreadRow.authProfileOverride).toBe("anthropic:d1");
    expect(spreadRow.authProfileMove).toBeUndefined();
  });
});

describe("the account a chat keeps while its router rests one after a provider overload", () => {
  const MODEL = "claude-opus-5-5";
  const deps = makeDeps({ [A2]: 43, [D1]: 10 });

  beforeEach(() => {
    seedPools("fill");
    noteAccountResting({ profileId: A2, modelId: MODEL, until: NOW + MIN, now: NOW });
  });
  afterEach(() => {
    clearRestingAccountsForTests();
  });

  /** A turn starts: the account written on the chat, and the one that answers. */
  function turn(row: SessionEntry, now = NOW, { cold = true, store = buildStore() } = {}) {
    settleSessionAccountForTurn({
      entry: row,
      store,
      provider: "anthropic",
      modelId: MODEL,
      poolId: "g1",
      coldMove: { cacheColdAt: cold ? now - MIN : now + MIN },
      now,
      deps,
    });
    const answers = selectAuthProfile({
      store,
      provider: "anthropic",
      preferredProfile: row.authProfileOverride,
      preferredSource: row.authProfileOverrideSource,
      modelId: MODEL,
      poolId: "g1",
      now,
      chooseMove: (among) => placeMovingSession({ store, provider: "anthropic", among, poolId: "g1", now, deps }),
    }).profileId;
    return { keeps: row.authProfileOverride, answers };
  }

  it("is the next one for a quiet chat, which stays there once the rest is over, quiet or not", () => {
    const row = sessionRow({ authProfileOverride: A2, authProfileOverrideSource: "auto" });
    expect(turn(row)).toEqual({ keeps: D1, answers: D1 });
    expect(row.authProfileMove).toEqual({ from: A2, to: D1, at: NOW, cause: "unavailable" });
    expect(turn(row, NOW + MIN, { cold: false })).toEqual({ keeps: D1, answers: D1 });
    expect(turn(row, NOW + HOUR)).toEqual({ keeps: D1, answers: D1 });
  });

  it("is the next one for a chat that starts in that minute, and the pool's first for one that starts after", () => {
    expect(turn(sessionRow())).toEqual({ keeps: D1, answers: D1 });
    expect(turn(sessionRow(), NOW + MIN)).toEqual({ keeps: A2, answers: A2 });
  });

  it("is the one a person picked, untouched: another answers in that minute alone", () => {
    const row = sessionRow({ authProfileOverride: A2, authProfileOverrideSource: "user" });
    const before = structuredClone(row);
    expect(turn(row)).toEqual({ keeps: A2, answers: D1 });
    expect(row).toEqual(before);
    expect(turn(row, NOW + MIN)).toEqual({ keeps: A2, answers: A2 });
  });

  it("is left again once it is at its own limit", () => {
    const row = sessionRow({ authProfileOverride: D1, authProfileOverrideSource: "auto" });
    row.authProfileMove = { from: A2, to: D1, at: NOW, cause: "unavailable" };
    const store = buildStore({ usageStats: { [D1]: { usageCooldownUntil: NOW + HOUR } } });
    expect(turn(row, NOW + MIN, { store })).toEqual({ keeps: A2, answers: A2 });
  });
});

describe("the harness placement log's reason", () => {
  it("hands the placer's reason and every listed account's readings from the pool's placer to the log", () => {
    seedPools(undefined);
    let why: PlacementWhy | undefined;
    const placed = placeHarnessAccount({
      store: buildStore(),
      provider: "anthropic",
      listed: [A2, D1],
      now: NOW,
      sessionKey: "agent:coder:acp:why",
      deps: makeDeps({ [A2]: { fiveHour: 5, week: 80 }, [D1]: { fiveHour: 30, week: 20 } }),
      explain: (next) => (why = next),
    });
    // D1 has the more room in its scarcer window (30% against A2's 80% week), though A2's 5-hour window is emptier.
    expect(placed).toBe(D1);
    expect(why?.reason).toBe("most-room");
    expect(why?.considered.map((c) => [c.profileId, c.score])).toEqual([
      [A2, 80],
      [D1, 30],
    ]);
  });
});
