import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, listAccountPools, writeAccountPool } from "../../agents/routing/pools-store.js";
import { recordRemovedAccounts } from "../../agents/routing/removed-accounts.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import type { HarnessPoolViewDeps } from "./view.js";

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  readProviderFamilyHarnessesWithPlugin: ({ provider }: { provider: string }) =>
    provider === "anthropic" ? ["claude"] : [],
}));

const { readEffectiveHarnessListedAccounts, resolveEffectiveHarnessPool } = await import("./effective-pool.js");
const { readHarnessPoolRecord, readHarnessPoolRecordStrict, writeHarnessPoolRecord } = await import("./list-store.js");
const { harnessPoolList } = await import("./list.js");
const { readAccountsOfOtherPools } = await import("./other-pools.js");
const { isLegacyHarnessListCustomized, resolveHarnessBoundPool } = await import("./pool-binding.js");
const { openHarnessPool } = await import("./pool.js");
const { readHarnessPoolView } = await import("./view.js");

const NOW = 1_800_000_000_000;
const REMOVED_ID = "anthropic:removed-account";

function oauthProfile(provider: string, access: string) {
  return {
    type: "oauth" as const,
    provider,
    access,
    refresh: `r-${access}`,
    expires: NOW + 3_600_000,
  };
}

function apiKeyProfile(provider: string, key: string) {
  return {
    type: "api_key" as const,
    provider,
    key, // secret-scan-ok: unit test fixture
  };
}

function viewDeps(store: AuthProfileStore): HarnessPoolViewDeps {
  return {
    now: NOW,
    store: () => store,
    findRule: () => undefined,
    ruleModels: () => [],
    providerOfEntry: () => "anthropic",
    sessions: async () => [],
    seatKeysOf: () => [],
    hasLiveTurn: () => false,
    readList: (harness, s) =>
      harnessPoolList({
        harness,
        record: readHarnessPoolRecord(harness),
        store: s,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
        belongsElsewhere: readAccountsOfOtherPools(undefined),
      }),
    readRecord: readHarnessPoolRecord,
    readRecordStrict: readHarnessPoolRecordStrict,
  };
}

describe("unbound harnessPool record with removed account", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    stateDir = mkdtempSync(join(tmpdir(), "harness-pool-removed-account-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    closeRoutingStore();
  });

  afterEach(() => {
    closeRoutingStore();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("fails closed and never migrates to Default when unbound accounts has only a removed account", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default-key": apiKeyProfile("openai", "sk-openai-fixture"),
      },
      accountPlace: { "openai:default-key": "routable" },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default-key"],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [{ profileId: REMOVED_ID }] };
    writeHarnessPoolRecord("claude", record);
    recordRemovedAccounts([REMOVED_ID], "operator", NOW - 1_000);

    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(true);

    const effective = resolveEffectiveHarnessPool({ harness: "claude", store });
    expect(effective.unreadable).toBe(false);
    expect(effective.source).toBe("legacy");

    expect(readEffectiveHarnessListedAccounts({ harness: "claude", store })).toEqual([]);

    const livePool = openHarnessPool({
      apiKeyId: "ak_removed_accounts_empty",
      provider: "anthropic",
      caller: {
        keyId: "ak_removed_accounts_empty",
        sessionKey: "agent:coder:acp:removed-accounts-empty",
        harness: "claude",
      },
      store: () => store,
      personsOwnChat: true,
    });
    expect(livePool.walkOptions.listed).toEqual([]);
    expect(livePool.walkOptions.poolId).toBeUndefined();

    const poolsBefore = listAccountPools().map((pool) => pool.id);
    const view = await readHarnessPoolView("claude", viewDeps(store));
    expect(view.poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(view.list).toEqual([]);
    expect(view.readyAccounts).toEqual([]);
    expect(readHarnessPoolRecord("claude")?.poolId).toBeUndefined();
    expect(listAccountPools().map((pool) => pool.id)).toEqual(poolsBefore);
  });

  it("keeps live accounts working without flipping to Default or migrating when unbound accounts has one removed and one live account", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:live-sub": oauthProfile("anthropic", "tok-live"),
        "openai:default-key": apiKeyProfile("openai", "sk-openai-fixture"),
      },
      accountPlace: { "openai:default-key": "routable" },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:live-sub", "openai:default-key"],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [{ profileId: REMOVED_ID }, { profileId: "anthropic:live-sub" }] };
    writeHarnessPoolRecord("claude", record);
    recordRemovedAccounts([REMOVED_ID], "operator", NOW - 1_000);

    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(true);

    const effective = resolveEffectiveHarnessPool({ harness: "claude", store });
    expect(effective.unreadable).toBe(false);
    expect(effective.source).toBe("legacy");

    expect(readEffectiveHarnessListedAccounts({ harness: "claude", store }).map((a) => a.profileId)).toEqual([
      "anthropic:live-sub",
    ]);

    const livePool = openHarnessPool({
      apiKeyId: "ak_removed_plus_live",
      provider: "anthropic",
      caller: {
        keyId: "ak_removed_plus_live",
        sessionKey: "agent:coder:acp:removed-plus-live",
        harness: "claude",
      },
      store: () => store,
      personsOwnChat: true,
    });
    expect(livePool.walkOptions.listed).toEqual(["anthropic:live-sub"]);
    expect(livePool.walkOptions.poolId).toBeUndefined();

    const poolsBefore = listAccountPools().map((pool) => pool.id);
    const view = await readHarnessPoolView("claude", viewDeps(store));
    expect(view.poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(view.list.map((a) => a.profileId)).toEqual(["anthropic:live-sub"]);
    expect(readHarnessPoolRecord("claude")?.poolId).toBeUndefined();
    expect(listAccountPools().map((pool) => pool.id)).toEqual(poolsBefore);
  });

  it("fails closed when unbound out names a removed account and no live account remains, and keeps live accounts when present without migrating", async () => {
    // 1. No live Claude accounts left -> fails closed (no accounts, never Default, no migration).
    const emptyClaudeStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default-key": apiKeyProfile("openai", "sk-openai-fixture"),
      },
      accountPlace: { "openai:default-key": "routable" },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default-key"],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [], out: [REMOVED_ID] };
    writeHarnessPoolRecord("claude", record);
    recordRemovedAccounts([REMOVED_ID], "operator", NOW - 1_000);

    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store: emptyClaudeStore,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(true);
    expect(resolveEffectiveHarnessPool({ harness: "claude", store: emptyClaudeStore }).source).toBe("legacy");
    expect(readEffectiveHarnessListedAccounts({ harness: "claude", store: emptyClaudeStore })).toEqual([]);

    const poolsBefore = listAccountPools().map((pool) => pool.id);
    const emptyView = await readHarnessPoolView("claude", viewDeps(emptyClaudeStore));
    expect(emptyView.poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(emptyView.list).toEqual([]);
    expect(readHarnessPoolRecord("claude")?.poolId).toBeUndefined();
    expect(listAccountPools().map((pool) => pool.id)).toEqual(poolsBefore);

    // 2. A live family account is present alongside out:[removed] -> live account still works, no Default, no migration.
    const liveClaudeStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:live-sub": oauthProfile("anthropic", "tok-live"),
        "openai:default-key": apiKeyProfile("openai", "sk-openai-fixture"),
      },
      accountPlace: { "openai:default-key": "routable" },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:live-sub", "openai:default-key"],
      strategy: { kind: "inherit" },
    });

    expect(resolveEffectiveHarnessPool({ harness: "claude", store: liveClaudeStore }).source).toBe("legacy");
    expect(
      readEffectiveHarnessListedAccounts({ harness: "claude", store: liveClaudeStore }).map((a) => a.profileId),
    ).toEqual(["anthropic:live-sub"]);

    const liveView = await readHarnessPoolView("claude", viewDeps(liveClaudeStore));
    expect(liveView.poolId).not.toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(liveView.list.map((a) => a.profileId)).toEqual(["anthropic:live-sub"]);
    expect(readHarnessPoolRecord("claude")?.poolId).toBeUndefined();
    expect(listAccountPools().map((pool) => pool.id)).toEqual(poolsBefore);
  });

  it("keeps existing behavior when accounts names a missing id with no removal record", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:default-key": apiKeyProfile("openai", "sk-openai-fixture"),
      },
      accountPlace: { "openai:default-key": "routable" },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:default-key"],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [{ profileId: REMOVED_ID }] };
    writeHarnessPoolRecord("claude", record);

    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(false);

    const effective = resolveEffectiveHarnessPool({ harness: "claude", store });
    expect(effective.unreadable).toBe(false);
    expect(effective.source).toBe("harness");
    if (!effective.unreadable && effective.source === "harness") {
      expect(effective.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      expect(effective.pool.accountOrder).toEqual(["openai:default-key"]);
    }

    const view = await readHarnessPoolView("claude", viewDeps(store));
    expect(view.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(readHarnessPoolRecord("claude")?.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
  });

  it("keeps existing behavior when out names a missing id with no removal record", async () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:live-sub": oauthProfile("anthropic", "tok-live"),
      },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:live-sub"],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [], out: [REMOVED_ID] };
    writeHarnessPoolRecord("claude", record);

    const effective = resolveEffectiveHarnessPool({ harness: "claude", store });
    expect(effective.unreadable).toBe(false);
    expect(effective.source).toBe("legacy");

    const listed = readEffectiveHarnessListedAccounts({ harness: "claude", store });
    expect(listed.map((account) => account.profileId)).toEqual(["anthropic:live-sub"]);

    const view = await readHarnessPoolView("claude", viewDeps(store));
    expect(view.poolId).toBe("claude-code-pool");
    expect(readHarnessPoolRecord("claude")?.poolId).toBe("claude-code-pool");
  });

  it("keeps existing behavior in per-agent store mode and when a removed account is reconnected", () => {
    const missingStore: AuthProfileStore = { version: 1, profiles: {} };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    const record = { accounts: [{ profileId: REMOVED_ID }] };
    writeHarnessPoolRecord("claude", record);
    recordRemovedAccounts([REMOVED_ID], "operator", NOW - 1_000);

    // Per-agent store mode: removal record is ignored, behaving as before.
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store: missingStore,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(false);
    expect(resolveHarnessBoundPool({ harness: "claude", store: missingStore, migrate: false }).poolId).toBe(
      DEFAULT_ACCOUNT_POOL_ID,
    );

    // Single-store mode with account stored again (reconnected): stale row does not fail closed.
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    const reconnectedStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [REMOVED_ID]: oauthProfile("anthropic", "tok-reconnected"),
      },
    };
    expect(
      isLegacyHarnessListCustomized({
        harness: "claude",
        record,
        store: reconnectedStore,
        familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : []),
      }),
    ).toBe(false);
    expect(resolveHarnessBoundPool({ harness: "claude", store: reconnectedStore, migrate: false }).poolId).toBe(
      DEFAULT_ACCOUNT_POOL_ID,
    );
  });
});
