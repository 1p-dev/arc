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
  it("ships with (a): every connected account joins Default once (the switch Frank decides)", () => {
    expect(SEED_EVERY_ACCOUNT).toBe(true);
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
    expect([...removeProfileFromNamedAccountPools("anthropic:a", ["g1", DEFAULT_ACCOUNT_POOL_ID])].sort()).toEqual([
      "default",
      "g1",
    ]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:b"]);
    expect(order("g1")).toEqual([]);
    expect(order("studio")).toEqual(["anthropic:a"]);
  });
});
