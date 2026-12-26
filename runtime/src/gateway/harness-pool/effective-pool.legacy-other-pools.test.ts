import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";

// The readiness read of an unbound harness's own list (`readEffectiveHarnessListedAccounts`, source "legacy") is bound
// as the walk is (`pool.ts`): once pools fence, never another pool's stored entry, and a joined account only when
// Default holds it. Otherwise a start would be called routable and then refused (D-1214).

const world = vi.hoisted(() => ({
  pools: [] as AccountPool[],
}));

const pool = (id: string, accountOrder: string[]): AccountPool => ({
  id,
  name: id,
  isDefault: id === "default",
  accountOrder,
  strategy: { kind: "inherit" },
});

const row = (profileId: string, joined = false) => ({
  profileId,
  provider: "anthropic",
  phrase: "in_your_plan",
  canBill: false,
  family: true,
  ...(joined ? { joined: true as const } : {}),
});

vi.mock("./list-store.js", () => ({
  readHarnessPoolRecord: () => undefined,
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () => [row("a1"), row("a2"), row("a8", true), row("a5", true)],
  pluginFamilyReader: () => () => [],
}));
vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/pools-store.js")>()),
  isPoolListFenced: () => true,
  listAccountPools: () => world.pools,
  readAccountPool: (id: string) => world.pools.find((one) => one.id === id),
}));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { readEffectiveHarnessListedAccounts } = await import("./effective-pool.js");
const { UNREADABLE_ACCOUNT_POOL_ID } = await import("../../agents/routing/pools-store.js");

const store = { version: 1, profiles: {} } as unknown as AuthProfileStore;

describe("an unbound harness's own list, read for readiness", () => {
  it("leaves out another pool's stored entry and a joined account outside Default, as the walk does", () => {
    world.pools = [pool("default", ["a1", "a8"]), pool("g1", ["a2", "a9"])];
    const listed = readEffectiveHarnessListedAccounts(
      { harness: "claude", store },
      {
        // Stored list, no pool bound, and no Default to fall back to: the legacy list is read.
        readHarnessRecordStrict: () => ({
          status: "present",
          record: { accounts: [{ profileId: "a1" }, { profileId: "a2" }] },
        }),
        readPool: () => undefined,
      },
    );

    expect(listed.map((account) => account.profileId)).toEqual(["a1", "a8"]);
  });
});

describe("a session's pool that can't be read", () => {
  const read = (sessionPoolId: string) => () =>
    readEffectiveHarnessListedAccounts(
      { harness: "claude", store, scope: { sessionPoolId, sessionPoolAssignedBy: "operator" } },
      {
        readPool: () => {
          throw new Error("read failed");
        },
      },
    );

  it("is named in the error by its own id, and left out when only the stand-in id is known", () => {
    expect(read("studio")).toThrow("Harness pool binding unreadable (harness=claude, source=session, pool=studio)");
    expect(read(UNREADABLE_ACCOUNT_POOL_ID)).toThrow(
      "Harness pool binding unreadable (harness=claude, source=session)",
    );
  });
});
