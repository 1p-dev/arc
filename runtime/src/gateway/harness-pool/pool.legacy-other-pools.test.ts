import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";

// A harness with no pool bound walks its own stored list (`source: "legacy"`). Once pools fence (D-1207) that walk
// serves Default's side only: a stored entry that belongs to another pool, and through it to another project, is never
// walked (D-1214: mai's Claude Code list held Local's G1 sign-ins after an order edit stored them).

const world = vi.hoisted(() => ({
  stored: [] as string[],
  joined: [] as string[],
  pools: [] as AccountPool[],
}));

vi.mock("./list-store.js", () => ({
  readHarnessPoolRecord: () => undefined,
  readHarnessPoolRecordStrict: () => ({ status: "absent" as const }),
  readHarnessPoolList: () => [
    ...world.stored.map((profileId) => ({
      profileId,
      provider: "anthropic",
      phrase: "in_your_plan",
      canBill: false,
      family: true,
    })),
    ...world.joined.map((profileId) => ({
      profileId,
      provider: "anthropic",
      phrase: "in_your_plan",
      canBill: false,
      family: true,
      joined: true,
    })),
  ],
  pluginFamilyReader: () => () => [],
}));
vi.mock("./effective-pool.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./effective-pool.js")>()),
  resolveEffectiveHarnessPool: () => ({
    unreadable: false,
    source: "legacy",
    record: { accounts: world.stored.map((profileId) => ({ profileId })) },
  }),
}));
vi.mock("../../agents/routing/pools-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/routing/pools-store.js")>()),
  isPoolListFenced: () => true,
  listAccountPools: () => world.pools,
  readAccountPool: (id: string) => world.pools.find((pool) => pool.id === id),
}));
vi.mock("./limit-option.js", () => ({ readHarnessOnLimit: () => "fallover" }));
vi.mock("./place.js", () => ({ placeHarnessAccount: () => undefined }));
vi.mock("./session-pin.js", () => ({ recordSessionAccount: vi.fn(), clearSessionAccount: vi.fn() }));
vi.mock("./waiting.js", () => ({ recordSessionWaiting: vi.fn(), clearSessionWaiting: vi.fn() }));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }),
}));

const { openHarnessPool } = await import("./pool.js");

const CALLER = { keyId: "ak_1", sessionKey: "agent:coder:acp:one", harness: "claude" };

const pool = (id: string, accountOrder: string[]): AccountPool => ({
  id,
  name: id,
  isDefault: id === "default",
  accountOrder,
  strategy: { kind: "inherit" },
});

function store(): AuthProfileStore {
  const signIn = { type: "oauth", provider: "anthropic", expires: 0 } as const;
  return {
    version: 1,
    profiles: { a1: signIn, a2: signIn, a5: signIn, a8: signIn, a9: signIn },
  } as unknown as AuthProfileStore;
}

function listed(): readonly string[] | undefined {
  return openHarnessPool({
    apiKeyId: CALLER.keyId,
    provider: "anthropic",
    caller: CALLER,
    store,
    personsOwnChat: true,
  }).walkOptions.listed;
}

describe("a harness's own list, walked with no pool bound", () => {
  it("walks no stored entry of another pool, and no joined account outside Default", () => {
    world.pools = [pool("default", ["a1", "a8"]), pool("g1", ["a2", "a9"])];
    world.stored = ["a1", "a2", "a9"];
    world.joined = ["a8", "a5"];

    expect(listed()).toEqual(["a1", "a8"]);
  });

  it("still walks a stored entry that is in Default too, or in no pool", () => {
    world.pools = [pool("default", ["a1", "a2"]), pool("g1", ["a2", "a9"])];
    world.stored = ["a2", "a5"];
    world.joined = [];

    expect(listed()).toEqual(["a2", "a5"]);
  });
});
