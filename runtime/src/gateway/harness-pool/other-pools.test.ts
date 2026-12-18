import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "../../agents/routing/pools-store.js";

// Which accounts a harness's list may not reach (D-1214): those of a named pool that is neither Default nor the
// harness's bound one. Before pools fence nothing is; when they fence and cannot be read, every account is.

const world = vi.hoisted(() => ({
  fenced: true,
  pools: [] as AccountPool[],
  fail: false,
}));

vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../agents/routing/pools-store.js")>();
  return {
    ...real,
    isPoolListFenced: (poolId: string | undefined) => world.fenced || real.isHardPoolFenceId(poolId),
    listAccountPools: () => {
      if (world.fail) {
        throw new Error("routing.db unreadable");
      }
      return world.pools;
    },
  };
});

vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { readAccountsOfOtherPools } = await import("./other-pools.js");

const pool = (id: string, accountOrder: string[]): AccountPool => ({
  id,
  name: id,
  isDefault: id === "default",
  accountOrder,
  strategy: { kind: "inherit" },
});

describe("accounts of other pools", () => {
  beforeEach(() => {
    world.fenced = true;
    world.fail = false;
    world.pools = [
      pool("default", ["a6", "a8"]),
      pool("claude-code-pool", ["a1", "a3"]),
      pool("g1", ["a2", "a9", "a6"]),
    ];
  });

  it("are a named pool's own, not Default's, and not the bound pool's", () => {
    const elsewhere = readAccountsOfOtherPools("claude-code-pool");
    expect(["a1", "a2", "a3", "a6", "a8", "a9", "a-new"].filter(elsewhere)).toEqual(["a2", "a9"]);
    // Bound to Default, or to nothing, Claude Code's own are another pool's too.
    expect(["a1", "a2", "a3", "a6"].filter(readAccountsOfOtherPools(undefined))).toEqual(["a1", "a2", "a3"]);
    expect(["a1", "a2"].filter(readAccountsOfOtherPools("default"))).toEqual(["a1", "a2"]);
    // Bound to G1, 1p's are the other pool's.
    expect(["a1", "a2", "a6"].filter(readAccountsOfOtherPools("G1"))).toEqual(["a1"]);
  });

  it("are none before pools fence, as before pools existed", () => {
    world.fenced = false;
    expect(readAccountsOfOtherPools(undefined)("a2")).toBe(false);
  });

  it("are another pool's for a harness bound to a named pool, though Default's row does not fence yet", () => {
    world.fenced = false;
    expect(["a1", "a2", "a6"].filter(readAccountsOfOtherPools("claude-code-pool"))).toEqual(["a2"]);
    // When those pools cannot be read, a named binding fails closed.
    world.pools = [];
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
  });

  it("are every account when the pools fence and cannot be read", () => {
    world.fail = true;
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
    world.fail = false;
    world.pools = [];
    expect(readAccountsOfOtherPools("claude-code-pool")("a1")).toBe(true);
  });
});
