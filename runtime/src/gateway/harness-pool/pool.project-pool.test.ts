import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { sessionPlacements } from "../../agents/auth-profiles/placement-recent.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveCompactionAccount } from "../../agents/compaction-account.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { readSessionProjectId } from "../../projects/pool-read.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { createAccountWalk } from "../protocol-proxy-account-walk.js";
import { buildGatewaySessionRow } from "../session-utils.js";
import { loadSessionEntry } from "../session-utils.lookup.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { harnessPoolRoutingAccount } from "./plan-account.js";
import { openHarnessPool } from "./pool.js";
import { readHarnessEndpointModels } from "./served-models.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

function oauthAnthropic(token: string) {
  return {
    type: "oauth" as const,
    provider: "anthropic",
    access: token,
    refresh: `refresh-${token}`,
    expires: Date.now() + 3_600_000,
  };
}

function makeRealMaiLikeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      // Example Org (g1) accounts
      "anthropic:default": oauthAnthropic("g1-direct"),
      "anthropic:via:cliproxy:a2": oauthAnthropic("g1-a2"),
      // 1p Default Pool accounts
      "anthropic:via:cliproxy:a5": oauthAnthropic("1p-a5"),
      "anthropic:via:cliproxy:a4": oauthAnthropic("1p-a4"),
      "anthropic:via:cliproxy:a3": oauthAnthropic("1p-a3"),
      "anthropic:via:cliproxy:a7": oauthAnthropic("1p-a7"),
      "anthropic:via:cliproxy:a1": oauthAnthropic("1p-a1"),
      // Dedicated codex account only in Default Pool (not in g1)
      "openai-codex:via:cliproxy:a6": {
        type: "oauth",
        provider: "openai-codex",
        access: "codex-a6",
        refresh: "refresh-codex-a6",
        expires: Date.now() + 3_600_000,
      },
    },
    accountPlace: {
      "anthropic:default": "routable",
      "anthropic:via:cliproxy:a2": "routable",
      "anthropic:via:cliproxy:a5": "routable",
      "anthropic:via:cliproxy:a4": "routable",
      "anthropic:via:cliproxy:a3": "routable",
      "anthropic:via:cliproxy:a7": "routable",
      "anthropic:via:cliproxy:a1": "routable",
      "openai-codex:via:cliproxy:a6": "routable",
    },
  };
}

function seedProject(id: string, name: string, defaultPoolId: string | null, allowedPools: string[] | null = null) {
  const db = getPlayerOneDb();
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, name, defaultPoolId, allowedPools ? JSON.stringify(allowedPools) : null, now, now);
}

describe("T-1210: harness sessions honour session, project and agent pools (fail closed)", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    stateDir = mkdtempSync(join(tmpdir(), "t1210-harness-pool-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    closeRoutingStore();
    forgetStickyAccountsForTests();
    // Drain any in-memory recent placement burst counts between cases.
    (sessionPlacements as unknown as { placed: Map<string, number[]> }).placed.clear();

    // Seed real mai-like pools: Default Pool (a5, a4, a3, a7, a1, a6) and g1 (anthropic:default, a2).
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [
        "anthropic:via:cliproxy:a5",
        "anthropic:via:cliproxy:a4",
        "anthropic:via:cliproxy:a3",
        "anthropic:via:cliproxy:a7",
        "anthropic:via:cliproxy:a1",
        "openai-codex:via:cliproxy:a6",
      ],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:default", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    writeHarnessPoolRecord("claude", {
      accounts: [],
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    seedProject("local-one", "Example Org", "g1", ["g1"]);
    seedProject("one-p", "1p", null, null);
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    forgetStickyAccountsForTests();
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

  it("serves Example Org Claude sessions strictly from g1, spreads across both g1 accounts, and drops stale 1p pins", () => {
    const store = makeRealMaiLikeStore();
    const caller1: HarnessCaller = {
      keyId: "ak_local_1",
      sessionKey: "agent:claude:acp:local-1",
      harness: "claude",
      agentId: "claude",
      projectId: "local-one",
      // Simulate the pre-fix bug: stale pin on 1p's a7 must be evicted immediately.
      accounts: { anthropic: "anthropic:via:cliproxy:a7" },
    };
    const caller2: HarnessCaller = {
      keyId: "ak_local_2",
      sessionKey: "agent:claude:acp:local-2",
      harness: "claude",
      agentId: "claude",
      projectId: "local-one",
    };

    const pool1 = openHarnessPool({
      apiKeyId: caller1.keyId,
      provider: "anthropic",
      caller: caller1,
      store: () => store,
    });
    const pool2 = openHarnessPool({
      apiKeyId: caller2.keyId,
      provider: "anthropic",
      caller: caller2,
      store: () => store,
    });

    expect(pool1.walkOptions.poolId).toBe("g1");
    expect(pool1.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);
    expect(pool2.walkOptions.poolId).toBe("g1");
    expect(pool2.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

    // Spread puts the two sessions on the two distinct g1 accounts, never a7 or any 1p account.
    expect(new Set([pool1.walkOptions.preferredProfile, pool2.walkOptions.preferredProfile])).toEqual(
      new Set(["anthropic:default", "anthropic:via:cliproxy:a2"]),
    );
  });

  it("fails over within g1, and when every g1 account is at limit waits instead of spilling to Default or env keys", async () => {
    const now = Date.now();
    const reset1 = now + 30 * 60_000;
    const reset2 = now + 60 * 60_000;
    const store = makeRealMaiLikeStore();

    // 1. Only anthropic:default cooling -> fails over to anthropic:via:cliproxy:a2 within g1.
    store.usageStats = {
      "anthropic:default": {
        usageCooldownUntil: reset1,
        usageCooldownReason: "5h-limit",
      },
    };
    const caller: HarnessCaller = {
      keyId: "ak_local_failover",
      sessionKey: "agent:claude:acp:local-failover",
      harness: "claude",
      agentId: "claude",
      projectId: "local-one",
    };
    const partialPool = openHarnessPool({
      apiKeyId: caller.keyId,
      provider: "anthropic",
      caller,
      store: () => store,
    });
    expect(partialPool.walkOptions.preferredProfile).toBe("anthropic:via:cliproxy:a2");

    // 2. Both g1 accounts at limit while Default (a5..a1) is healthy and ANTHROPIC_API_KEY is set -> MUST wait, NEVER spill.
    store.usageStats["anthropic:via:cliproxy:a2"] = {
      usageCooldownUntil: reset2,
      usageCooldownReason: "5h-limit",
    };
    forgetStickyAccountsForTests();

    const prevEnvKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-should-never-spill"; // secret-scan-ok: test fixture
    try {
      const exhaustedPool = openHarnessPool({
        apiKeyId: caller.keyId,
        provider: "anthropic",
        caller,
        store: () => store,
      });
      expect(exhaustedPool.walkOptions.poolId).toBe("g1");
      expect(exhaustedPool.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

      const walk = createAccountWalk({
        provider: "anthropic",
        model: {
          provider: "anthropic",
          api: "anthropic-messages",
          baseUrl: "https://api.anthropic.com",
        },
        modelId: "claude-opus-5-5",
        store,
        ...exhaustedPool.walkOptions,
      });
      const attempt = await walk.next();
      expect(attempt).toBeUndefined();

      const end = exhaustedPool.limitAtEnd("none", true);
      expect(end).toEqual({
        limit: {
          provider: "anthropic",
          scope: "pool",
          until: reset1,
          reason: "5h-limit",
        },
      });
    } finally {
      if (prevEnvKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY;
      } else {
        process.env.ANTHROPIC_API_KEY = prevEnvKey;
      }
    }
  });

  it("fails closed when a project's bound pool is deleted/missing or has chat disabled (review-956 P1-3)", async () => {
    const store = makeRealMaiLikeStore();
    seedProject("deleted-pool-proj", "Deleted Pool Proj", "missing-pool", ["missing-pool"]);

    const caller: HarnessCaller = {
      keyId: "ak_missing",
      sessionKey: "agent:claude:acp:missing-1",
      harness: "claude",
      agentId: "claude",
      projectId: "deleted-pool-proj",
    };
    const pool = openHarnessPool({
      apiKeyId: caller.keyId,
      provider: "anthropic",
      caller,
      store: () => store,
    });
    expect(pool.walkOptions.poolId).toBe("missing-pool");
    expect(pool.walkOptions.listed).toEqual([]);

    const walk = createAccountWalk({
      provider: "anthropic",
      model: {
        provider: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
      },
      modelId: "claude-opus-5-5",
      store,
      ...pool.walkOptions,
    });
    expect(await walk.next()).toBeUndefined();

    // Chat disabled on g1 also fails closed with empty list.
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:default", "anthropic:via:cliproxy:a2"],
      disabledKinds: { chat: true },
      strategy: { kind: "inherit" },
    });
    const disabledPool = openHarnessPool({
      apiKeyId: "ak_disabled",
      provider: "anthropic",
      caller: { ...caller, keyId: "ak_disabled", projectId: "local-one" },
      store: () => store,
    });
    expect(disabledPool.walkOptions.poolId).toBe("g1");
    expect(disabledPool.walkOptions.listed).toEqual([]);
  });

  it("supports two Claude agents on different pools, respects session > project > agent > harness order, and keeps 1p unchanged", () => {
    const store = makeRealMaiLikeStore();
    writeAccountPool({
      id: "pool-x",
      name: "Pool X",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a5", "anthropic:via:cliproxy:a4"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-y",
      name: "Pool Y",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("claude-x", "pool-x");
    writeAgentPool("claude-y", "pool-y");

    // Two Claude harness agents in project with no defaultPoolId -> each uses its own agent_pools binding.
    const poolX = openHarnessPool({
      apiKeyId: "ak_x",
      provider: "anthropic",
      caller: {
        keyId: "ak_x",
        sessionKey: "agent:claude-x:acp:1",
        harness: "claude",
        agentId: "claude-x",
        projectId: "one-p",
      },
      store: () => store,
    });
    const poolY = openHarnessPool({
      apiKeyId: "ak_y",
      provider: "anthropic",
      caller: {
        keyId: "ak_y",
        sessionKey: "agent:claude-y:acp:1",
        harness: "claude",
        agentId: "claude-y",
        projectId: "one-p",
      },
      store: () => store,
    });
    expect(poolX.walkOptions.poolId).toBe("pool-x");
    expect(poolX.walkOptions.listed).toEqual(["anthropic:via:cliproxy:a5", "anthropic:via:cliproxy:a4"]);
    expect(poolY.walkOptions.poolId).toBe("pool-y");
    expect(poolY.walkOptions.listed).toEqual(["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a1"]);

    // Project pool beats agent pool for harnesses: claude-x inside Example Org stays in g1.
    const projectWins = openHarnessPool({
      apiKeyId: "ak_proj_wins",
      provider: "anthropic",
      caller: {
        keyId: "ak_proj_wins",
        sessionKey: "agent:claude-x:acp:local",
        harness: "claude",
        agentId: "claude-x",
        projectId: "local-one",
      },
      store: () => store,
    });
    expect(projectWins.walkOptions.poolId).toBe("g1");
    expect(projectWins.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

    // Explicit session pool beats project pool.
    const sessionWins = openHarnessPool({
      apiKeyId: "ak_sess_wins",
      provider: "anthropic",
      caller: {
        keyId: "ak_sess_wins",
        sessionKey: "agent:claude-x:acp:explicit",
        harness: "claude",
        agentId: "claude-x",
        projectId: "local-one",
        sessionPoolId: "pool-y",
        sessionPoolAssignedBy: "operator",
      },
      store: () => store,
    });
    expect(sessionWins.walkOptions.poolId).toBe("pool-y");
    expect(sessionWins.walkOptions.listed).toEqual(["anthropic:via:cliproxy:a3", "anthropic:via:cliproxy:a1"]);

    // Existing 1p agent (arc-coder) with no session/project/agent pool stays unchanged on harnessPool:claude (Default Pool).
    const arcCoder = openHarnessPool({
      apiKeyId: "ak_arc_coder",
      provider: "anthropic",
      caller: {
        keyId: "ak_arc_coder",
        sessionKey: "agent:arc-coder:acp:1",
        harness: "claude",
        agentId: "arc-coder",
        projectId: "one-p",
      },
      store: () => store,
    });
    expect(arcCoder.walkOptions.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(arcCoder.walkOptions.listed).toEqual([
      "anthropic:via:cliproxy:a5",
      "anthropic:via:cliproxy:a4",
      "anthropic:via:cliproxy:a3",
      "anthropic:via:cliproxy:a7",
      "anthropic:via:cliproxy:a1",
    ]);
  });

  it("drives plan-account and served-models from the resolved pool instead of the install-wide harness list", async () => {
    const store = makeRealMaiLikeStore();
    // g1 has only anthropic accounts; Default Pool has openai-codex:via:cliproxy:a6 too.
    const g1Codex = harnessPoolRoutingAccount({
      harness: "claude",
      pinned: "openai-codex/gpt-6.2-sol",
      poolScope: { projectId: "local-one", agentId: "claude" },
      store,
      familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : p === "openai-codex" ? ["codex"] : []),
    });
    expect(g1Codex).toBe("no-account");

    const defaultCodex = harnessPoolRoutingAccount({
      harness: "claude",
      pinned: "openai-codex/gpt-6.2-sol",
      poolScope: { projectId: "one-p", agentId: "arc-coder" },
      store,
      familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : p === "openai-codex" ? ["codex"] : []),
    });
    expect(defaultCodex).toBe("routes");

    // Multi-provider profile: Example Org skips openai-codex (not in g1) and selects anthropic as main.
    const served = await readHarnessEndpointModels({
      harness: "claude",
      poolScope: { projectId: "local-one", agentId: "claude" },
      store,
      familyHarnessesOf: (p) => (p === "anthropic" ? ["claude"] : p === "openai-codex" ? ["codex"] : []),
      readCandidates: () => ({
        profile: "mixed",
        providers: ["openai-codex", "anthropic"],
        models: [
          { provider: "openai-codex", id: "gpt-6.2-sol" },
          { provider: "anthropic", id: "claude-opus-5-5" },
        ],
      }),
      listServed: async () => [
        { model: { provider: "openai-codex", id: "gpt-6.2-sol", api: "openai-responses" } },
        { model: { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" } },
      ],
    });
    expect(served.provider).toBe("anthropic");
    expect(served.main).toBe("claude-opus-5-5");
  });

  it("names on the chat's row the account that served last, after a move to another provider and back", async () => {
    const store = makeRealMaiLikeStore();
    const sessionKey = "agent:claude:acp:there-and-back";
    const claude = "anthropic:via:cliproxy:a5";
    const codex = "openai-codex:via:cliproxy:a6";
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
    try {
      const { storePath } = loadSessionEntry(sessionKey);
      await SessionStore.mutate(storePath, sessionKey, () => ({ sessionId: "s-there-and-back", updatedAt: 1 }));
      const seat: SeatKeyRow = {
        keyId: "ak_there_and_back",
        claimId: `harness-session:${sessionKey}`,
        resource: "harness:claude",
        sessionKey,
        agentId: "claude",
        projectId: "one-p",
        vaultItemId: "",
        createdAt: 1,
        expiresAt: 2,
      };
      const open = (provider: string) =>
        openHarnessPool({
          apiKeyId: seat.keyId,
          provider,
          caller: resolveHarnessCaller(seat.keyId, {
            seatOf: () => seat,
            entryOf: (key) => loadSessionEntry(key).entry,
          }),
          store: () => store,
        });
      const shown = () =>
        buildGatewaySessionRow({
          cfg: {},
          storePath,
          store: {},
          key: sessionKey,
          entry: loadSessionEntry(sessionKey).entry,
          includeRelationships: false,
          includeTranscriptUsageFallback: false,
        }).providerAccount?.profileId;

      await open("anthropic").served(claude);
      await vi.waitFor(() => expect(shown()).toBe(claude));
      await open("openai-codex").served(codex);
      await vi.waitFor(() => expect(shown()).toBe(codex));

      const back = open("anthropic");
      expect(back.walkOptions.preferredProfile).toBe(claude);
      await back.served(claude);
      await vi.waitFor(() => expect(shown()).toBe(claude));
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });

  it("pays the next request of an ordinary agent's running harness chat from the pool the operator changes it to", async () => {
    const store = makeRealMaiLikeStore();
    const sessionKey = "agent:scout:aa:pool-changed";
    const oldAccount = "anthropic:via:cliproxy:a5";
    const target = createSessionTarget({
      sessionKey,
      agentId: "scout",
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
    });
    if (!target.ok) {
      throw new Error(target.error);
    }
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
    try {
      const { storePath } = loadSessionEntry(sessionKey);
      const row = () => loadSessionEntry(sessionKey).entry;
      await SessionStore.mutate(storePath, sessionKey, () => ({
        sessionId: "s-pool-changed",
        updatedAt: 1,
        sessionTarget: target.target,
      }));
      // One key for the whole session: nothing about it changes with the pool.
      const seat: SeatKeyRow = {
        keyId: "ak_pool_changed",
        claimId: `harness-session:${sessionKey}`,
        resource: "harness:claude",
        sessionKey,
        agentId: "scout",
        projectId: "one-p",
        vaultItemId: "",
        createdAt: 1,
        expiresAt: 9e12,
      };
      const nextRequest = () =>
        openHarnessPool({
          apiKeyId: seat.keyId,
          provider: "anthropic",
          caller: resolveHarnessCaller(seat.keyId, { seatOf: () => seat, entryOf: row }),
          store: () => store,
        });
      const changePool = async (poolId: string | null) => {
        const applied = await applySessionsPatchToStore({
          cfg: {},
          store: { [sessionKey]: row()! },
          storeKey: sessionKey,
          patch: { key: sessionKey, poolId },
        });
        if (!applied.ok) {
          throw new Error(applied.error.message);
        }
        await SessionStore.mutate(storePath, sessionKey, () => applied.entry, { preserveLoadState: false });
      };

      const before = nextRequest();
      expect(before.walkOptions.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      await before.served(oldAccount);
      await vi.waitFor(() => expect(row()?.harnessAccounts?.anthropic?.profileId).toBe(oldAccount));

      await changePool("g1");
      const g1 = ["anthropic:default", "anthropic:via:cliproxy:a2"];
      const after = nextRequest();
      expect(after.walkOptions.poolId).toBe("g1");
      expect(after.walkOptions.listed).toEqual(g1);
      // The account it was on isn't in the new pool, so it is left, in memory and on the row.
      expect(g1).toContain(after.walkOptions.preferredProfile);
      await vi.waitFor(() => expect(row()?.harnessAccounts?.anthropic?.profileId).not.toBe(oldAccount));

      // A pool that is gone serves nothing, and another pick gets the chat going again.
      await changePool("gone");
      expect(nextRequest().walkOptions).toMatchObject({ poolId: "gone", listed: [] });
      await changePool(null);
      const cleared = nextRequest();
      expect(cleared.walkOptions.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      expect(cleared.walkOptions.listed).toContain(oldAccount);
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });

  it("keeps idle compaction and harness compaction strictly on the session's own account inside its pool", () => {
    const store = makeRealMaiLikeStore();
    const entry: SessionEntry = {
      sessionId: "sess-g1-compact",
      updatedAt: Date.now(),
      poolId: "g1",
      harnessAccounts: {
        anthropic: { profileId: "anthropic:default", at: Date.now(), conversation: "conv-1" },
      },
    };

    // 1. Harness compaction request carrying conversation id stays pinned to anthropic:default inside g1.
    const harnessPool = openHarnessPool({
      apiKeyId: "ak_compact",
      provider: "anthropic",
      caller: {
        keyId: "ak_compact",
        sessionKey: "agent:claude:acp:compact-1",
        harness: "claude",
        agentId: "claude",
        projectId: "local-one",
        accounts: { anthropic: "anthropic:default" },
        accountConversations: { anthropic: "conv-1" },
      },
      request: {
        headers: {},
        body: { metadata: { user_id: "user_abc_account__session_conv-1" } },
      },
      store: () => store,
    });
    expect(harnessPool.walkOptions.poolId).toBe("g1");
    expect(harnessPool.walkOptions.preferredProfile).toBe("anthropic:default");

    // 2. Separate / idle compaction path stays on anthropic:default when healthy, and skips when it is resting
    //    (never switching to sibling anthropic:via:cliproxy:a2 in g1 or to 1p's a7).
    const authStorePath = join(stateDir, "auth-profiles.json");
    writeFileSync(authStorePath, JSON.stringify(store));
    const healthy = resolveCompactionAccount({
      cfg: {},
      entry,
      provider: "anthropic",
      agentDir: stateDir,
      poolId: "g1",
    });
    expect(healthy).toEqual({ profileId: "anthropic:default" });

    // Cool anthropic:default while a2 (in g1) and a7 (in Default) stay healthy -> MUST skip, never switch accounts.
    const cooledStore: AuthProfileStore = {
      ...store,
      usageStats: {
        "anthropic:default": {
          usageCooldownUntil: Date.now() + 30 * 60_000,
          usageCooldownReason: "5h-limit",
        },
      },
    };
    writeFileSync(authStorePath, JSON.stringify(cooledStore));
    const cooled = resolveCompactionAccount({
      cfg: {},
      entry,
      provider: "anthropic",
      agentDir: stateDir,
      poolId: "g1",
    });
    expect(cooled).toEqual({ skip: "account_unavailable" });
  });

  it("ignores inherited or agent session pools outside the project's allowedPools, while keeping operator picks (P1)", () => {
    const store = makeRealMaiLikeStore();
    writeAccountPool({
      id: "onep",
      name: "1p Dedicated",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a7"],
      strategy: { kind: "inherit" },
    });

    // Parent pool `onep` inherited into Example Org (allowedPools: ["g1"]) MUST NOT cross payers -> falls to g1.
    const inheritedOutside = openHarnessPool({
      apiKeyId: "ak_inh_outside",
      provider: "anthropic",
      caller: {
        keyId: "ak_inh_outside",
        sessionKey: "agent:claude:acp:inh-outside",
        harness: "claude",
        agentId: "claude",
        projectId: "local-one",
        sessionPoolId: "onep",
        sessionPoolAssignedBy: "inherited",
      },
      store: () => store,
    });
    expect(inheritedOutside.walkOptions.poolId).toBe("g1");
    expect(inheritedOutside.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

    // Agent-assigned session pool outside Example Org's allowedPools ALSO falls back to g1.
    const agentOutside = openHarnessPool({
      apiKeyId: "ak_agent_outside",
      provider: "anthropic",
      caller: {
        keyId: "ak_agent_outside",
        sessionKey: "agent:claude:acp:agent-outside",
        harness: "claude",
        agentId: "claude",
        projectId: "local-one",
        sessionPoolId: "onep",
        sessionPoolAssignedBy: "agent",
      },
      store: () => store,
    });
    expect(agentOutside.walkOptions.poolId).toBe("g1");
    expect(agentOutside.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

    // Explicit operator session pick outside allowedPools still holds.
    const operatorOutside = openHarnessPool({
      apiKeyId: "ak_op_outside",
      provider: "anthropic",
      caller: {
        keyId: "ak_op_outside",
        sessionKey: "agent:claude:acp:op-outside",
        harness: "claude",
        agentId: "claude",
        projectId: "local-one",
        sessionPoolId: "onep",
        sessionPoolAssignedBy: "operator",
      },
      store: () => store,
    });
    expect(operatorOutside.walkOptions.poolId).toBe("onep");
    expect(operatorOutside.walkOptions.listed).toEqual(["anthropic:via:cliproxy:a7"]);

    // Inherited session pool INSIDE the project's allowedPools is honoured.
    writeAccountPool({
      id: "g1-alt",
      name: "G1 Alt",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    seedProject("local-multi", "Local Multi", "g1", ["g1", "g1-alt"]);
    const inheritedInside = openHarnessPool({
      apiKeyId: "ak_inh_inside",
      provider: "anthropic",
      caller: {
        keyId: "ak_inh_inside",
        sessionKey: "agent:claude:acp:inh-inside",
        harness: "claude",
        agentId: "claude",
        projectId: "local-multi",
        sessionPoolId: "g1-alt",
        sessionPoolAssignedBy: "inherited",
      },
      store: () => store,
    });
    expect(inheritedInside.walkOptions.poolId).toBe("g1-alt");
    expect(inheritedInside.walkOptions.listed).toEqual(["anthropic:via:cliproxy:a2"]);
  });

  it("follows live session_projects over stale seat.projectId when a chat moves into or out of Example Org (P2)", () => {
    const store = makeRealMaiLikeStore();
    const db = getPlayerOneDb();
    const sessionKey = "agent:claude:acp:moved-chat";
    const staleSeat: SeatKeyRow = {
      keyId: "ak_moved",
      claimId: `harness-session:${sessionKey}`,
      resource: "harness:claude",
      sessionKey,
      agentId: "claude",
      projectId: "one-p",
      vaultItemId: "",
      createdAt: 1,
      expiresAt: 9e12,
    };

    // Chat moved into Example Org in session_projects while seat.projectId still says one-p -> serves strictly from g1.
    db.prepare("INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)").run(
      sessionKey,
      "local-one",
      new Date().toISOString(),
    );
    const callerInLocal = resolveHarnessCaller("ak_moved", {
      seatOf: () => staleSeat,
      entryOf: () => ({ sessionId: "s-moved", updatedAt: Date.now(), acp: { agent: "claude" } as never }),
      projectOf: readSessionProjectId,
    });
    expect(callerInLocal?.projectId).toBe("local-one");
    const poolInLocal = openHarnessPool({
      apiKeyId: "ak_moved",
      provider: "anthropic",
      caller: callerInLocal,
      store: () => store,
    });
    expect(poolInLocal.walkOptions.poolId).toBe("g1");
    expect(poolInLocal.walkOptions.listed).toEqual(["anthropic:default", "anthropic:via:cliproxy:a2"]);

    // Move back out of Example Org to one-p while seat still says local-one -> stops billing g1, returns to Default Pool.
    db.prepare("INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)").run(
      sessionKey,
      "one-p",
      new Date().toISOString(),
    );
    const callerInOneP = resolveHarnessCaller("ak_moved", {
      seatOf: () => ({ ...staleSeat, projectId: "local-one" }),
      entryOf: () => ({ sessionId: "s-moved", updatedAt: Date.now(), acp: { agent: "claude" } as never }),
      projectOf: readSessionProjectId,
    });
    expect(callerInOneP?.projectId).toBe("one-p");
    const poolInOneP = openHarnessPool({
      apiKeyId: "ak_moved",
      provider: "anthropic",
      caller: callerInOneP,
      store: () => store,
    });
    expect(poolInOneP.walkOptions.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(poolInOneP.walkOptions.listed).toEqual([
      "anthropic:via:cliproxy:a5",
      "anthropic:via:cliproxy:a4",
      "anthropic:via:cliproxy:a3",
      "anthropic:via:cliproxy:a7",
      "anthropic:via:cliproxy:a1",
    ]);
  });
});
