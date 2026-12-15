import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_ADD_TARGET_TTL_MS,
  cleanupMachineSignInsFromPoolsOnce,
  clearAccountAddTargetForPool,
  matchesConfirmedPools,
  normalizeAddTargetProviderId,
  POOL_DISCONNECT_CONFIRM_CODE,
  poolDisconnectConfirmError,
  poolsContainingProfiles,
  readAccountAddTarget,
  readMachineSignInPoolCleanupMarker,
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
import { openRoutingStoreHandle, setRoutingDbPathForTests } from "./store.js";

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

  it("honours a router-scoped Add target (cliproxy) for router copies without letting them steal direct targets (T-1215)", () => {
    // Direct upstream target (`anthropic`) must never be consumed by a router copy.
    writeAccountAddTarget("g1", NOW, "anthropic");
    reconcilePoolMembership({
      candidates: [
        { id: "anthropic:a", provider: "anthropic" },
        { id: "anthropic:via:cliproxy:a9", provider: "anthropic", routerCopy: true, routerAdapter: "cliproxy" },
        { id: "openai-codex:via:cliproxy:a2", provider: "openai-codex", routerCopy: true, routerAdapter: "cliproxy" },
        { id: "openai:mine", provider: "openai" },
      ],
      now: NOW + 1,
    });
    expect(order("g1")).toEqual([]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:mine"]);
    expect(readAccountAddTarget(NOW + 2)?.providerId).toBe("anthropic");

    // Router-scoped target (`cliproxy`) places matching newly synced router copies into G1 and consumes the target.
    writeAccountAddTarget("g1", NOW + 10, "cliproxy", { excludeIds: ["openai-codex:via:cliproxy:a2"] });
    reconcilePoolMembership({
      candidates: [
        { id: "anthropic:a", provider: "anthropic" },
        { id: "openai:mine", provider: "openai" },
        { id: "anthropic:via:cliproxy:a9", provider: "anthropic", routerCopy: true, routerAdapter: "cliproxy" },
        { id: "openai-codex:via:cliproxy:a2", provider: "openai-codex", routerCopy: true, routerAdapter: "cliproxy" },
      ],
      now: NOW + 11,
    });
    expect(order("g1")).toEqual(["anthropic:via:cliproxy:a9"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:mine"]);
    // Excluded pre-existing router copy stays unrouted (neither Default nor G1).
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).not.toContain("openai-codex:via:cliproxy:a2");
    expect(order("g1")).not.toContain("openai-codex:via:cliproxy:a2");
    expect(readAccountAddTarget(NOW + 12)).toBeUndefined();
  });

  it("keeps a pre-existing unrouted router copy excluded from a later router Add target via excludeIds (T-1215)", () => {
    writeAccountAddTarget("g1", NOW, "cliproxy", { excludeIds: ["anthropic:via:cliproxy:a7"] });
    reconcilePoolMembership({
      candidates: [
        { id: "anthropic:a", provider: "anthropic" },
        { id: "anthropic:via:cliproxy:a7", provider: "anthropic", routerCopy: true, routerAdapter: "cliproxy" },
        { id: "anthropic:via:cliproxy:a8", provider: "anthropic", routerCopy: true, routerAdapter: "cliproxy" },
      ],
      now: NOW + 1,
    });
    expect(order("g1")).toEqual(["anthropic:via:cliproxy:a8"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a"]);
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

describe("T-1208: add target matches every provider card whose id differs from its stored provider", () => {
  const CARD_TO_STORED: ReadonlyArray<readonly [cardId: string, storedProvider: string]> = [
    ["claude-code", "anthropic"],
    ["anthropic-api", "anthropic"],
    ["anthropic-oauth", "anthropic"],
    ["anthropic-api-key", "anthropic"],
    ["codex", "openai-codex"],
    ["openai-api", "openai"],
    ["openai-api-key", "openai"],
    ["google-api", "google"],
    ["google-api-key", "google"],
    ["xai-api", "xai"],
    ["xai-oauth", "xai"],
    ["xai-api-key", "xai"],
    ["github-copilot-token", "github-copilot"],
    // Non-diverging or already auth-normalized cards checked explicitly.
    ["google-gemini-cli", "google-gemini-cli"],
    ["google-antigravity", "google-antigravity"],
    ["kimi", "kimi"],
    ["kimi-code", "kimi"],
    ["kimi-coding", "kimi"],
    ["volcengine-plan", "volcengine"],
  ];

  beforeEach(() => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["seed:existing"]);
    pool("g1", []);
    reconcilePoolMembership({ candidates: candidates("seed:existing"), now: NOW });
  });

  for (const [cardId, storedProvider] of CARD_TO_STORED) {
    it(`lands a ${storedProvider} account in G1 when started from card "${cardId}"`, () => {
      expect(normalizeAddTargetProviderId(cardId)).toBe(storedProvider);
      // Pre-existing unrouted router copy is excluded from the new Add target (as `pools.setAddTarget` does) and
      // stays unrouted on this multi-pool install; the newly connected account takes G1.
      const preExistingRouterCopy = `${storedProvider}:via:cliproxy:a1`;
      const written = writeAccountAddTarget("g1", NOW, cardId, { excludeIds: [preExistingRouterCopy] });
      expect(written?.providerId).toBe(storedProvider);

      const otherProvider = storedProvider === "openai" ? "xai" : "openai";
      const result = reconcilePoolMembership({
        candidates: [
          { id: "seed:existing", provider: "seed" },
          { id: `${otherProvider}:unrelated`, provider: otherProvider },
          { id: preExistingRouterCopy, provider: storedProvider, routerCopy: true },
          { id: `${storedProvider}:plan-trial`, provider: storedProvider, platformOwned: true },
          { id: `${storedProvider}:new`, provider: storedProvider },
        ],
        now: NOW + 1,
      });
      expect(result.placed).toContainEqual({ id: `${storedProvider}:new`, poolId: "g1" });
      expect(order("g1")).toEqual([`${storedProvider}:new`]);
      expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual([
        "seed:existing",
        `${otherProvider}:unrelated`,
        `${storedProvider}:plan-trial`,
      ]);
      expect(order(DEFAULT_ACCOUNT_POOL_ID)).not.toContain(preExistingRouterCopy);
      expect(readAccountAddTarget(NOW + 2)).toBeUndefined();
    });
  }

  it("still matches a pre-existing raw card id already stored in routing_settings", () => {
    const handle = openRoutingStoreHandle();
    handle?.db
      .prepare(
        `INSERT INTO routing_settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run("accountAddTarget", JSON.stringify({ poolId: "g1", expiresAt: NOW + 60_000, providerId: "claude-code" }));

    const result = reconcilePoolMembership({
      candidates: [
        { id: "seed:existing", provider: "seed" },
        { id: "anthropic:default", provider: "anthropic" },
      ],
      now: NOW + 1,
    });
    expect(result.placed).toEqual([{ id: "anthropic:default", poolId: "g1" }]);
    expect(order("g1")).toEqual(["anthropic:default"]);
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["seed:existing"]);
  });
});

describe("T-1208: pool disconnect confirmation helpers", () => {
  it("reads live pools and enforces exact pool-set matching", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, ["anthropic:a"]);
    pool("g1", ["anthropic:a", "openai:b"]);

    const live = poolsContainingProfiles(["anthropic:a"]);
    expect(live).toEqual([
      { id: "default", name: "Default Pool" },
      { id: "g1", name: "G1" },
    ]);
    expect(poolsContainingProfiles(["xai:unpooled"])).toEqual([]);

    expect(matchesConfirmedPools([], undefined)).toBe(true);
    expect(matchesConfirmedPools(live, undefined)).toBe(false);
    expect(matchesConfirmedPools(live, ["default"])).toBe(false);
    expect(matchesConfirmedPools(live, ["default", "g1", "studio"])).toBe(false);
    expect(matchesConfirmedPools(live, ["g1", "default"])).toBe(true);

    const err = poolDisconnectConfirmError(live);
    expect(err.code).toBe(POOL_DISCONNECT_CONFIRM_CODE);
    expect(err.details.pools).toEqual(live);
    expect(err.message).toContain("Default Pool, G1");
  });
});

describe("T-1214: one-time machine sign-in pool cleanup", () => {
  it("strips machine profile IDs from every pool once, writes the marker, and is idempotent on re-run", () => {
    pool(DEFAULT_ACCOUNT_POOL_ID, [
      "anthropic:a",
      "google-antigravity:pc-win",
      "openai:b",
      "google-antigravity:pc-wsl",
    ]);
    pool("g1", ["anthropic:g1", "google-antigravity:pc-win"]);

    expect(readMachineSignInPoolCleanupMarker()).toBeUndefined();
    const first = cleanupMachineSignInsFromPoolsOnce({
      machineProfileIds: ["google-antigravity:pc-win", "google-antigravity:pc-wsl"],
      now: NOW,
    });
    expect(first).toEqual({
      cleaned: true,
      removed: [
        { id: "google-antigravity:pc-win", poolId: DEFAULT_ACCOUNT_POOL_ID },
        { id: "google-antigravity:pc-wsl", poolId: DEFAULT_ACCOUNT_POOL_ID },
        { id: "google-antigravity:pc-win", poolId: "g1" },
      ],
    });
    expect(order(DEFAULT_ACCOUNT_POOL_ID)).toEqual(["anthropic:a", "openai:b"]);
    expect(order("g1")).toEqual(["anthropic:g1"]);
    expect(readMachineSignInPoolCleanupMarker()).toEqual({ version: 1, cleanedAt: NOW, removedCount: 3 });

    const second = cleanupMachineSignInsFromPoolsOnce({
      machineProfileIds: ["google-antigravity:pc-win", "google-antigravity:pc-wsl"],
      now: NOW + 1000,
    });
    expect(second).toEqual({ cleaned: false, removed: [] });
    expect(readMachineSignInPoolCleanupMarker()?.cleanedAt).toBe(NOW);
  });
});
