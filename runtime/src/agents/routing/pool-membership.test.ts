import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_ADD_TARGET_TTL_MS,
  clearAccountAddTargetForPool,
  readAccountAddTarget,
  readPoolMembershipMarker,
  reconcilePoolMembership,
  SEED_EVERY_ACCOUNT,
  writeAccountAddTarget,
} from "./pool-membership.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  inheritAccountPools,
  isPoolListFenced,
  readAccountPool,
  removeProfileFromNamedAccountPools,
  writeAccountPool,
} from "./pools-store.js";
import { setRoutingDbPathForTests } from "./store.js";

/** D-1207 (Frank, 7 Dec 2026): an account joins only the pool it's added to; Default is seeded once on upgrade. */

let tempDir = "";
const NOW = 1_800_000_000_000;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "routing-pool-membership-"));
  setRoutingDbPathForTests(join(tempDir, "routing.db"));
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  rmSync(tempDir, { recursive: true, force: true });
});

function pool(id: string, accountOrder: string[]) {
  return writeAccountPool({
    id,
    name: id === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : id.toUpperCase(),
    isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
    accountOrder,
    strategy: { kind: "inherit" },
  });
}

const order = (id: string) => readAccountPool(id)?.accountOrder;
const candidates = (...ids: string[]) => ids.map((id) => ({ id }));

describe("the one-time seed", () => {
  it("ships with (b): only accounts in no pool join Default (Frank, 7 Dec 2026, 22:37)", () => {
    expect(SEED_EVERY_ACCOUNT).toBe(false);
  });

  it("seeds with (b) when no choice is passed: a named pool's member stays out of Default", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    pool("g1", ["anthropic:g1"]);
    const result = reconcilePoolMembership({
      candidates: candidates("anthropic:a", "anthropic:g1", "openai:b"),
      now: NOW,
    });
    expect(result.seeded).toBe(true);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(readPoolMembershipMarker()).toMatchObject({ version: 1, seedMode: "no-pool-only", seedAdded: 1 });
  });

  it("(a) puts every eligible account not in Default's list into it, a named pool's members included", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    pool("g1", ["anthropic:g1"]);
    const result = reconcilePoolMembership({
      candidates: candidates("anthropic:a", "anthropic:g1", "openai:b"),
      seedEveryAccount: true,
      now: NOW,
    });
    expect(result.seeded).toBe(true);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "anthropic:g1", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(readPoolMembershipMarker()).toMatchObject({ version: 1, seedMode: "every-account", seedAdded: 2 });
  });

  it("(b) puts only accounts found in no pool into Default", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    pool("g1", ["anthropic:g1"]);
    reconcilePoolMembership({
      candidates: candidates("anthropic:a", "anthropic:g1", "openai:b"),
      seedEveryAccount: false,
      now: NOW,
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(readPoolMembershipMarker()?.seedMode).toBe("no-pool-only");
  });

  it("runs once: a second run, even with (a), leaves a named-pool-only account outside Default", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    reconcilePoolMembership({ candidates: candidates("anthropic:a"), seedEveryAccount: true, now: NOW });
    pool("g1", ["anthropic:g1"]);
    const again = reconcilePoolMembership({
      candidates: candidates("anthropic:a", "anthropic:g1"),
      seedEveryAccount: true,
      now: NOW + 1,
    });
    expect(again).toEqual({ seeded: false, placed: [] });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
    expect(readPoolMembershipMarker()?.seededAt).toBe(NOW);
  });

  it("creates Default when an install has no pool rows yet", () => {
    reconcilePoolMembership({ candidates: candidates("openai:b"), now: NOW });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({ isDefault: true, accountOrder: ["openai:b"] });
  });

  it("only places the candidates it's given: infrastructure is never a candidate", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, []);
    reconcilePoolMembership({ candidates: candidates("anthropic:a"), now: NOW });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
  });
});

describe("placing new accounts after the seed", () => {
  beforeEach(() => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    pool("g1", []);
    reconcilePoolMembership({ candidates: candidates("anthropic:a"), now: NOW });
  });

  it("puts a new account in Default when no pool was open for it", () => {
    reconcilePoolMembership({ candidates: candidates("anthropic:a", "openai:new"), now: NOW + 1 });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:new"]);
    expect(order("g1")).toEqual([]);
  });

  it("puts it in the Add dialog's pool only, Frank's case: added with G1 open, never in Default", () => {
    writeAccountAddTarget("g1", NOW);
    const result = reconcilePoolMembership({ candidates: candidates("anthropic:a", "anthropic:g1"), now: NOW + 1 });
    expect(result.placed).toEqual([{ id: "anthropic:g1", poolId: "g1" }]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
  });

  it("lets one account use the target: the next new account goes to Default", () => {
    writeAccountAddTarget("g1", NOW);
    reconcilePoolMembership({ candidates: candidates("anthropic:a", "anthropic:g1"), now: NOW + 1 });
    expect(readAccountAddTarget(NOW + 2)).toBeUndefined();
    reconcilePoolMembership({ candidates: candidates("anthropic:a", "anthropic:g1", "xai:other"), now: NOW + 3 });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "xai:other"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
  });

  it("keeps the target past the dialog's close until the sign-in lands, and drops it after its expiry", () => {
    writeAccountAddTarget("g1", NOW);
    expect(readAccountAddTarget(NOW + ACCOUNT_ADD_TARGET_TTL_MS - 1)?.poolId).toBe("g1");
    reconcilePoolMembership({
      candidates: candidates("anthropic:a", "anthropic:late"),
      now: NOW + ACCOUNT_ADD_TARGET_TTL_MS + 1,
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "anthropic:late"]);
    expect(order("g1")).toEqual([]);
  });

  it("never gives the target to a router copy: a sync has no pool context", () => {
    writeAccountAddTarget("g1", NOW);
    reconcilePoolMembership({
      candidates: [{ id: "anthropic:a" }, { id: "anthropic:via:cliproxy:a9", routerCopy: true }, { id: "openai:mine" }],
      now: NOW + 1,
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "anthropic:via:cliproxy:a9"]);
    expect(order("g1")).toEqual(["openai:mine"]);
  });

  it("clears the target when its pool is deleted", () => {
    writeAccountAddTarget("g1", NOW);
    clearAccountAddTargetForPool("g1");
    expect(readAccountAddTarget(NOW + 1)).toBeUndefined();
  });

  it("leaves an account that is already in some pool where it is, even outside Default", () => {
    pool("g1", ["anthropic:g1"]);
    const result = reconcilePoolMembership({ candidates: candidates("anthropic:a", "anthropic:g1"), now: NOW + 1 });
    expect(result.placed).toEqual([]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
  });

  it("keeps a router copy out of Default once removed from it while it sits in another pool", () => {
    pool("g1", ["anthropic:via:cliproxy:a1"]);
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a", "anthropic:via:cliproxy:a1"]);
    removeProfileFromNamedAccountPools("anthropic:via:cliproxy:a1", [DEFAULT_ACCOUNT_POOL_ID]);
    reconcilePoolMembership({
      candidates: [{ id: "anthropic:a" }, { id: "anthropic:via:cliproxy:a1", routerCopy: true }],
      now: NOW + 1,
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
    expect(order("g1")).toEqual(["anthropic:via:cliproxy:a1"]);
  });

  it("refuses a target that names no pool", () => {
    expect(() => writeAccountAddTarget("nope", NOW)).toThrow("account_pool_not_found");
  });
});

describe("removeProfileFromNamedAccountPools", () => {
  it("takes the account out of the named pools only", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a", "anthropic:b"]);
    pool("g1", ["anthropic:a"]);
    pool("studio", ["anthropic:a"]);
    expect(removeProfileFromNamedAccountPools("anthropic:a", ["g1", DEFAULT_ACCOUNT_POOL_ID]).toSorted()).toEqual([
      "default",
      "g1",
    ]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:b"]);
    expect(order("g1")).toEqual([]);
    expect(order("studio")).toEqual(["anthropic:a"]);
  });
});

describe("review fixes (D-1207 review, 7 Dec 2026)", () => {
  beforeEach(() => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["openai:b"]);
    pool("g1", ["anthropic:dead-g1"]);
    // Seeded with (b), as shipped, so the G1 account stays out of Default.
    reconcilePoolMembership({
      candidates: candidates("openai:b", "anthropic:dead-g1"),
      now: NOW,
      seedEveryAccount: false,
    });
  });

  it("P1-1: a reconnect that lands on a new id takes the old row's pools, never Default", () => {
    // The reconcile got there first and put the new id in Default: the inheritance undoes that.
    reconcilePoolMembership({ candidates: candidates("openai:b", "anthropic:dead-g1", "anthropic:new"), now: NOW + 1 });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toContain("anthropic:new");
    expect(inheritAccountPools("anthropic:dead-g1", "anthropic:new")).toEqual(["g1"]);
    expect(order("g1")).toEqual(["anthropic:dead-g1", "anthropic:new"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b"]);
  });

  it("P1-1: does nothing when the old row sits in no pool, so the usual placement applies", () => {
    expect(inheritAccountPools("anthropic:nowhere", "anthropic:new")).toEqual([]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b"]);
  });

  it("P2-3: only an account of the connecting provider takes the target", () => {
    writeAccountAddTarget("g1", NOW, "anthropic");
    reconcilePoolMembership({
      candidates: [
        { id: "openai:b", provider: "openai" },
        { id: "anthropic:dead-g1", provider: "anthropic" },
        { id: "xai:unrelated", provider: "xai" },
        { id: "anthropic:g1-new", provider: "anthropic" },
      ],
      now: NOW + 1,
    });
    expect(order("g1")).toEqual(["anthropic:dead-g1", "anthropic:g1-new"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b", "xai:unrelated"]);
  });

  it("P2-3: a platform-owned account (a Player One plan) never takes the target", () => {
    writeAccountAddTarget("g1", NOW);
    reconcilePoolMembership({
      candidates: [
        { id: "openai:b" },
        { id: "anthropic:dead-g1" },
        { id: "player-one-provider:plan-trial", platformOwned: true },
        { id: "anthropic:mine" },
      ],
      now: NOW + 1,
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["openai:b", "player-one-provider:plan-trial"]);
    expect(order("g1")).toEqual(["anthropic:dead-g1", "anthropic:mine"]);
  });

  it("P2-5: Default's list fences once Default exists; before any pool it does not", () => {
    expect(isPoolListFenced(undefined)).toBe(true);
    expect(isPoolListFenced(DEFAULT_ACCOUNT_POOL_ID)).toBe(true);
    expect(isPoolListFenced("g1")).toBe(true);
  });
});

describe("no pools yet", () => {
  it("P2-5: Default is no fence before its row exists", () => {
    expect(isPoolListFenced(undefined)).toBe(false);
    expect(isPoolListFenced("g1")).toBe(true);
  });
});

describe("stale-id pruning (D-1207 done-gate gap B)", () => {
  beforeEach(() => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a", "t1207-test:config", "openai:b"]);
    pool("g1", ["anthropic:g1", "deleted:ghost"]);
    reconcilePoolMembership({
      candidates: candidates("anthropic:a", "t1207-test:config", "openai:b", "anthropic:g1", "deleted:ghost"),
      now: NOW,
    });
  });

  it("prunes dead account ids from Default and named pools even when all live accounts are already pooled", () => {
    const result = reconcilePoolMembership({
      candidates: candidates("anthropic:a", "openai:b", "anthropic:g1"),
      now: NOW + 1,
    });
    expect(result.seeded).toBe(false);
    expect(result.placed).toEqual([]);
    expect(result.pruned).toEqual([
      { id: "t1207-test:config", poolId: DEFAULT_ACCOUNT_POOL_ID },
      { id: "deleted:ghost", poolId: "g1" },
    ]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);

    // Subsequent run is a clean no-op with no stale ids left.
    expect(
      reconcilePoolMembership({
        candidates: candidates("anthropic:a", "openai:b", "anthropic:g1"),
        now: NOW + 2,
      }),
    ).toEqual({ seeded: false, placed: [] });
  });

  it("does not prune stored ids when pruneStale is false (e.g. unreadable auth store)", () => {
    const result = reconcilePoolMembership({
      candidates: [],
      pruneStale: false,
      now: NOW + 1,
    });
    expect(result).toEqual({ seeded: false, placed: [] });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "t1207-test:config", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1", "deleted:ghost"]);
  });
});
