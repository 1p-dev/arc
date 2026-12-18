import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { harnessPoolList, type HarnessPoolRecord } from "./list.js";
import type { HarnessPoolViewDeps } from "./view.js";

// A harness bound to an Account Pool (`poolId`) serves that pool's accounts, so the page and the harness_pools tool
// list that pool's members, not the harness's own stored list (D-1214: on mai the Claude Code list showed Local's G1
// sign-ins, stored there by an order edit, while the harness walked Claude Code Pool).

const NOW = 1_800_000_000_000;

const pools = vi.hoisted(() => new Map<string, AccountPool>());
const failing = vi.hoisted(() => ({ read: false }));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...real,
    readAccountPool: (id: string) => {
      if (failing.read) {
        throw new Error("routing.db unreadable");
      }
      return pools.get(id.trim().toLowerCase());
    },
  };
});

const { readHarnessPoolView } = await import("./view.js");

const oauth = (name: string) => ({
  type: "oauth",
  provider: "anthropic",
  access: `tok-${name}`,
  refresh: "r",
  expires: NOW + 3_600_000,
  metadata: { displayName: name },
});

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: { a1: oauth("1p one"), a3: oauth("1p three"), a2: oauth("D2 G1"), a9: oauth("D1 G1") },
  } as unknown as AuthProfileStore;
}

function deps(record: HarnessPoolRecord, from: () => AuthProfileStore = store): HarnessPoolViewDeps {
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
      harnessPoolList({ harness, record, store: s, familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []) }),
    readRecord: () => record,
  };
}

describe("a harness bound to an Account Pool, as the page reads it", () => {
  pools.set("claude-code-pool", {
    id: "claude-code-pool",
    name: "Claude Code Pool",
    isDefault: false,
    accountOrder: ["a3", "a1"],
    strategy: { kind: "inherit" },
  });

  it("lists the bound pool's members in its order, never the stored list's other accounts", async () => {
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
    // Local's sign-ins are not in the list; they show only as accounts that could be added.
    expect(view.addable.map((account) => account.profileId).toSorted()).toEqual(["a2", "a9"]);
  });

  it("keeps a member that is off in Arc in the list, as off, and never offers it as one to add", async () => {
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
    // The pool never walks it.
    expect(view.pools[0]?.accounts.map((account) => account.profileId)).toEqual(["a3"]);
  });

  it("lists its own list as before when bound to Default, not every account Default holds", async () => {
    const record: HarnessPoolRecord = { accounts: [{ profileId: "a1" }], poolId: "default" };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.poolId).toBe("default");
    // The harness's own list, read by its own rules (`deps.readList`), with Default's other accounts still addable.
    expect(view.list.map((account) => account.profileId)).toEqual(
      harnessPoolList({
        harness: "claude",
        record,
        store: store(),
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }).map((account) => account.profileId),
    );
    expect(view.list.map((account) => account.profileId)[0]).toBe("a1");
  });

  it("lists nothing, not the stored list, when its named pool cannot be read", async () => {
    const record: HarnessPoolRecord = { accounts: [{ profileId: "a2" }], poolId: "claude-code-pool" };
    failing.read = true;
    try {
      const view = await readHarnessPoolView("claude", deps(record));
      expect(view.list).toEqual([]);
    } finally {
      failing.read = false;
    }
  });

  it("still lists the harness's own list when no pool is bound", async () => {
    const record: HarnessPoolRecord = { accounts: [{ profileId: "a2" }] };
    const view = await readHarnessPoolView("claude", deps(record));

    expect(view.list[0]?.profileId).toBe("a2");
  });
});
