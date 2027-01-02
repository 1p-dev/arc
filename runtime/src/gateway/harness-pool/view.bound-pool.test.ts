import { beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";
import type { HarnessPoolViewDeps } from "./view.js";

// A harness bound to an Account Pool (`poolId`) serves that pool's accounts, so the page and the harness_pools tool
// list that pool's members, not the harness's own stored list (D-1214: on mai the Claude Code list showed Local's G1
// sign-ins, stored there by an order edit, while the harness walked Claude Code Pool). Another project's pool's
// accounts stay out of `addable` under the same rule (`other-pools.ts`).

const NOW = 1_800_000_000_000;

const pools = vi.hoisted(() => new Map<string, AccountPool>());
const failing = vi.hoisted(() => ({ read: false }));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...real,
    isPoolListFenced: (id: string | undefined) => real.isHardPoolFenceId(id) || pools.has(real.DEFAULT_ACCOUNT_POOL_ID),
    listAccountPools: () => {
      if (failing.read) {
        throw new Error("routing.db unreadable");
      }
      return [...pools.values()];
    },
    readAccountPool: (id: string) => {
      if (failing.read) {
        throw new Error("routing.db unreadable");
      }
      return pools.get(id.trim().toLowerCase());
    },
  };
});

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  readProviderFamilyHarnessesWithPlugin: ({ provider }: { provider: string }) =>
    provider === "anthropic" ? ["claude"] : [],
}));

const { readAccountsOfOtherPools } = await import("./other-pools.js");
const { addableAccounts } = await import("./view-list.js");
const { readHarnessPoolView } = await import("./view.js");

const oauth = (name: string) => ({
  type: "oauth",
  provider: "anthropic",
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + 3_600_000,
  metadata: { displayName: name },
});

const apiKey = (provider: string, name: string) => ({
  type: "api_key",
  provider,
  key: `sk-fixture-${name}`, // secret-scan-ok: test fixture
  metadata: { displayName: name },
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      a1: oauth("1p one"),
      a3: oauth("1p three"),
      a2: oauth("D2 G1"),
      a9: oauth("D1 G1"),
      a8: oauth("D3 G1"),
      d1: apiKey("openai", "1p default key"),
      a6: oauth("Shared knowingly"),
      u1: apiKey("openai", "Unowned key"),
    },
  } as unknown as AuthProfileStore;
}

function deps(
  record: HarnessPoolRecord,
  from: () => AuthProfileStore = store,
  over: Partial<HarnessPoolViewDeps> = {},
): HarnessPoolViewDeps {
  return {
    now: NOW,
    store: from,
    findRule: () => undefined,
    ruleModels: () => [],
    providerOfEntry: () => "anthropic",
    sessions: async () => [],
    seatKeysOf: () => [],
    hasLiveTurn: () => false,
    readList: (harness, s) =>
      harnessPoolList({
        harness,
        record,
        store: s,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
        belongsElsewhere: readAccountsOfOtherPools(record.poolId),
      }),
    readRecord: () => record,
    ...over,
  };
}

describe("a harness bound to an Account Pool, as the page reads it", () => {
  beforeEach(() => {
    failing.read = false;
    pools.clear();
    pools.set("default", {
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["d1", "a6"],
      strategy: { kind: "inherit" },
    });
    pools.set("claude-code-pool", {
      id: "claude-code-pool",
      name: "Claude Code Pool",
      isDefault: false,
      accountOrder: ["a3", "a1"],
      strategy: { kind: "inherit" },
    });
    pools.set("g1", {
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["a2", "a9", "a8", "a6"],
      strategy: { kind: "inherit" },
    });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lists the bound pool's members in its order, never the stored list's other accounts, and keeps another pool's accounts out of addable",
    async () => {
      // mai's stored list after the 11:12 order edit: 1p's accounts and Local's, bound to Claude Code Pool.
      const record: HarnessPoolRecord = {
        accounts: [{ profileId: "a1" }, { profileId: "a3" }, { profileId: "a2" }, { profileId: "a9" }],
        poolId: "claude-code-pool",
      };
      const view = await readHarnessPoolView("claude", deps(record));

      expect(view.poolId).toBe("claude-code-pool");
      expect(view.list.map((account) => account.profileId)).toEqual(["a3", "a1"]);
      // None of them joined by itself: they are the pool's members.
      expect(view.list.some((account) => account.joined)).toBe(false);
      expect(view.pools[0]?.accounts.map((account) => account.profileId).toSorted()).toEqual(["a1", "a3"]);
      // Local's G1 sign-ins (a2, a9, a8) belong to another pool and are not offered as addable; Default's own (d1),
      // knowingly shared (a6) and unowned (u1) accounts stay offered, matching auto-join.
      expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["a6", "d1", "u1"]);
    },
  );

  it("reverses the addable fence for another pool's harness and keeps a bound pool's own unlisted account addable", async () => {
    const g1Record: HarnessPoolRecord = { accounts: [], poolId: "g1" };
    const g1View = await readHarnessPoolView("claude", deps(g1Record));

    expect(g1View.list.map((account) => account.profileId)).toEqual(["a2", "a9", "a8", "a6"]);
    // 1p's Claude Code Pool accounts (a1, a3) are not offered to a G1-bound harness.
    expect(g1View.addable.map((account) => account.profileId).toSorted()).toEqual(["d1", "u1"]);

    // Direct helper check: the bound pool's own unlisted account (a3) stays offered, another pool's (a2, a9, a8) do not.
    const listedOnlyA1 = [
      {
        profileId: "a1",
        provider: "anthropic",
        phrase: "in_your_plan" as const,
        canBill: false,
        family: true,
      },
    ];
    const offered = addableAccounts(store(), listedOnlyA1, () => true, readAccountsOfOtherPools("claude-code-pool"));
    expect(offered.map((account) => account.profileId).toSorted()).toEqual(["a3", "a6", "d1", "u1"]);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "keeps a member that is off in Arc in the list, as off, and never offers it as one to add",
    async () => {
      const record: HarnessPoolRecord = { accounts: [], poolId: "claude-code-pool" };
      const offInArc = () => ({
        ...store(),
        arcUse: { a1: { allowed: false, by: "operator", at: "2026-12-17T10:00:00.000Z" } },
      });
      const view = await readHarnessPoolView("claude", deps(record, offInArc));

      expect(view.list.map((account) => [account.profileId, account.state])).toEqual([
        ["a3", "ready"],
        ["a1", "parked"],
      ]);
      expect(view.addable.map((account) => account.profileId)).not.toContain("a1");
      expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["a6", "d1", "u1"]);
      // The pool never walks it.
      expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["a3"]);
    },
  );

  it("lists its own list as before when bound to Default, and keeps named-only pools' accounts out of addable", async () => {
    const record: HarnessPoolRecord = { accounts: [{ profileId: "a1" }], poolId: "default" };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.poolId).toBe("default");
    // The harness's own list, read by its own rules (`deps.readList`), with Default's and unowned accounts still addable.
    expect(view.list.map((account) => account.profileId)).toEqual(
      harnessPoolList({
        harness: "claude",
        record,
        store: store(),
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
        belongsElsewhere: readAccountsOfOtherPools("default"),
      }).map((account) => account.profileId),
    );
    expect(view.list.map((account) => account.profileId)[0]).toBe("a1");
    expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["d1", "u1"]);
  });

  it("lists nothing, omits Default Pool, and sets poolUnreadable when looking up its pool throws", async () => {
    const cases: Array<[string, HarnessPoolRecord]> = [
      ["named pool", { accounts: [{ profileId: "a2" }], poolId: "claude-code-pool" }],
      ["default pool", { accounts: [{ profileId: "a2" }], poolId: "default" }],
      ["unbound harness", { accounts: [{ profileId: "a2" }] }],
    ];
    failing.read = true;
    try {
      for (const [label, record] of cases) {
        const view = await readHarnessPoolView("claude", deps(record));
        expect(view.storedSettings, label).toEqual({ state: "ok" });
        expect(view.poolUnreadable, label).toBe(true);
        expect(view.poolId, label).toBeUndefined();
        expect(view.poolName, label).toBeUndefined();
        expect(view.list, label).toEqual([]);
        expect(view.readyAccounts, label).toEqual([]);
        expect(view.addable, label).toEqual([]);
      }
    } finally {
      failing.read = false;
    }
  });

  it("offers no addable accounts and leaves poolUnreadable unset when the stored record is unreadable", async () => {
    for (const status of ["unavailable", "malformed"] as const) {
      const view = await readHarnessPoolView(
        "claude",
        deps({ accounts: [] }, store, {
          readRecord: undefined,
          readRecordStrict: () => ({ status, error: `store ${status}` }),
        }),
      );
      expect(view.poolId).toBeUndefined();
      expect(view.poolName).toBeUndefined();
      expect(view.poolUnreadable).toBeUndefined();
      expect(view.addable).toEqual([]);
    }
  });

  it("still lists the harness's own list and addable accounts when no pool is bound and pools do not fence", async () => {
    pools.clear();
    const record: HarnessPoolRecord = { accounts: [{ profileId: "a2" }] };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.list[0]?.profileId).toBe("a2");
    expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["d1", "u1"]);
  });

  it("keeps another pool's accounts out of addable and fails closed when bound to a named pool with no Default row", async () => {
    pools.delete("default");
    const record: HarnessPoolRecord = { accounts: [], poolId: "claude-code-pool" };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.list.map((account) => account.profileId)).toEqual(["a3", "a1"]);
    // Without a Default row, a6 belongs only to g1, so every g1 member stays out of addable.
    expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["d1", "u1"]);

    failing.read = true;
    try {
      const failed = await readHarnessPoolView("claude", deps(record));
      expect(failed.list).toEqual([]);
      expect(failed.addable).toEqual([]);
    } finally {
      failing.read = false;
    }
  });

  it("keeps the bound pool's own unlisted members addable through readHarnessPoolView when chat is disabled on the pool", async () => {
    pools.set("claude-code-pool", {
      id: "claude-code-pool",
      name: "Claude Code Pool",
      isDefault: false,
      accountOrder: ["a3", "a1"],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });
    const record: HarnessPoolRecord = { accounts: [], poolId: "claude-code-pool" };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.list).toEqual([]);
    // The bound pool's own members (a1, a3) stay addable alongside Default's and unowned accounts; g1's (a2, a8, a9) stay out.
    expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["a1", "a3", "a6", "d1", "u1"]);
  });
});
