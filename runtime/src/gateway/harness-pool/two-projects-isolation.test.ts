import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { resolveHarnessAgentTarget } from "../../agents/agent-harness/start-target.js";
import { setAgentHarness } from "../../agents/agent-harness/store.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { sessionPlacements } from "../../agents/auth-profiles/placement-recent.js";
import { isPoolMembershipCandidate } from "../../agents/auth-profiles/pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { harnessAgentUseRefusal } from "../../agents/harness-permissions/index.js";
import { resolveActivePoolForContext } from "../../agents/routing/active-pool.js";
import { observePoolFence } from "../../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, deleteAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { HarnessCaller } from "./caller.js";
import { listedAccountsFromPool, resolveEffectiveHarnessPool } from "./effective-pool.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { openHarnessPool } from "./pool.js";
import { signInHomeStore } from "./sign-in-home-store.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin, googleAntigravityPlugin]);

const SHARED_NODE_ID = "node-shared-workstation";
const SHARED_MACHINE_NAME = "shared-workstation";

function oauthAnthropic(label: string) {
  return {
    type: "oauth" as const,
    provider: "anthropic",
    access: `access-${label}`,
    refresh: `refresh-${label}`,
    expires: Date.now() + 3_600_000,
  };
}

function makeDualProjectStore(
  usageStats?: AuthProfileStore["usageStats"],
  agentUse?: AuthProfileStore["agentUse"],
): AuthProfileStore {
  const homeAProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-a");
  const homeBProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-b");
  const defaultHomeProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER);
  return {
    version: 1,
    profiles: {
      "anthropic:project-a-1": oauthAnthropic("a1"),
      "anthropic:project-a-2": oauthAnthropic("a2"),
      "anthropic:project-b-1": oauthAnthropic("b1"),
      "anthropic:project-b-2": oauthAnthropic("b2"),
      "anthropic:default-1": oauthAnthropic("default-1"),
      [homeAProfile]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: SHARED_NODE_ID,
        home: "home-a",
        status: "signed-in",
        statusAt: 1_700_000_000_000,
      },
      [homeBProfile]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: SHARED_NODE_ID,
        home: "home-b",
        status: "signed-in",
        statusAt: 1_700_000_000_000,
      },
      [defaultHomeProfile]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: SHARED_NODE_ID,
        status: "signed-in",
        statusAt: 1_700_000_000_000,
      },
    },
    accountPlace: {
      "anthropic:project-a-1": "routable",
      "anthropic:project-a-2": "routable",
      "anthropic:project-b-1": "routable",
      "anthropic:project-b-2": "routable",
      "anthropic:default-1": "routable",
    },
    ...(usageStats ? { usageStats } : {}),
    ...(agentUse ? { agentUse } : {}),
  };
}

function seedProject(id: string, name: string, defaultPoolId: string | null, allowedPools: readonly string[]) {
  const db = getPlayerOneDb();
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, name, defaultPoolId, JSON.stringify(allowedPools), now, now);
}

describe("two projects on one computer: strict bidirectional pool and sign-in isolation", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(async () => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    stateDir = mkdtempSync(join(tmpdir(), "two-projects-isolation-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    closeRoutingStore();
    forgetStickyAccountsForTests();
    (sessionPlacements as unknown as { placed: Map<string, number[]> }).placed.clear();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:default-1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-a",
      name: "Pool A",
      isDefault: false,
      accountOrder: ["anthropic:project-a-1", "anthropic:project-a-2"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-b",
      name: "Pool B",
      isDefault: false,
      accountOrder: ["anthropic:project-b-1", "anthropic:project-b-2"],
      strategy: { kind: "inherit" },
    });
    writeHarnessPoolRecord("claude", {
      accounts: [{ profileId: "anthropic:default-1" }],
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    seedProject("project-a", "Company A", "pool-a", ["pool-a"]);
    seedProject("project-b", "Company B", "pool-b", ["pool-b"]);
    observePoolFence();

    await changeMachine(SHARED_MACHINE_NAME, () => ({
      write: {
        name: SHARED_MACHINE_NAME,
        kind: "sidekick",
        nodeId: SHARED_NODE_ID,
        setup: [],
        notes: "",
        provenance: {
          createdBy: "operator",
          createdAt: 1_700_000_000_000,
          updatedBy: "operator",
          updatedAt: 1_700_000_000_000,
        },
      },
      result: undefined,
    }));

    await setAgentHarness({
      agentId: "coder-a",
      harness: "antigravity",
      machine: SHARED_MACHINE_NAME,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: "home-a",
    });
    await setAgentHarness({
      agentId: "coder-b",
      harness: "antigravity",
      machine: SHARED_MACHINE_NAME,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: "home-b",
    });
  });

  afterEach(() => {
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    forgetStickyAccountsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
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

  it("isolates routed accounts in both directions (A never sees B or Default; B never sees A or Default) and evicts cross-project pins", () => {
    const store = makeDualProjectStore();
    const directions = [
      {
        projectId: "project-a",
        poolId: "pool-a",
        ownAccounts: ["anthropic:project-a-1", "anthropic:project-a-2"],
        foreignAccount: "anthropic:project-b-1",
      },
      {
        projectId: "project-b",
        poolId: "pool-b",
        ownAccounts: ["anthropic:project-b-1", "anthropic:project-b-2"],
        foreignAccount: "anthropic:project-a-1",
      },
    ] as const;

    for (const dir of directions) {
      const caller: HarnessCaller = {
        keyId: `ak_${dir.projectId}`,
        sessionKey: `agent:claude:acp:${dir.projectId}-1`,
        harness: "claude",
        agentId: "claude",
        projectId: dir.projectId,
        accounts: { anthropic: dir.foreignAccount },
      };
      const opened = openHarnessPool({
        apiKeyId: caller.keyId,
        provider: "anthropic",
        caller,
        store: () => store,
      });
      expect(opened.walkOptions.poolId).toBe(dir.poolId);
      expect(opened.walkOptions.listed).toEqual(dir.ownAccounts);
      expect(opened.walkOptions.preferredProfile).not.toBe(dir.foreignAccount);
      expect(dir.ownAccounts).toContain(opened.walkOptions.preferredProfile);

      const chatPool = resolveActivePoolForContext({ agentId: "general", projectId: dir.projectId });
      expect(chatPool).toMatchObject({ poolId: dir.poolId, source: "project", exists: true });
      const authOrder = resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        poolId: chatPool.poolId,
        routableFor: "chat",
      });
      expect(authOrder).toEqual(dir.ownAccounts);
    }
  });

  it("fails closed in both directions when a project's pool is missing (deleted), never falling through to Default, the other pool, or the harness list", () => {
    const store = makeDualProjectStore();

    for (const [victimProject, victimPool, survivorPool] of [
      ["project-a", "pool-a", "pool-b"],
      ["project-b", "pool-b", "pool-a"],
    ] as const) {
      // Recreate both pools first so each direction starts clean.
      writeAccountPool({
        id: "pool-a",
        name: "Pool A",
        isDefault: false,
        accountOrder: ["anthropic:project-a-1", "anthropic:project-a-2"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "pool-b",
        name: "Pool B",
        isDefault: false,
        accountOrder: ["anthropic:project-b-1", "anthropic:project-b-2"],
        strategy: { kind: "inherit" },
      });

      deleteAccountPool(victimPool);

      const eff = resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { projectId: victimProject, agentId: "claude" },
        store,
      });
      expect(eff).toMatchObject({ unreadable: false, source: "project", poolId: victimPool });
      if (!eff.unreadable && eff.source !== "legacy") {
        expect(eff.pool.accountOrder).toEqual([]);
      }

      const opened = openHarnessPool({
        apiKeyId: `ak_missing_${victimProject}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_missing_${victimProject}`,
          sessionKey: `agent:claude:acp:missing-${victimProject}`,
          harness: "claude",
          agentId: "claude",
          projectId: victimProject,
        },
        store: () => store,
      });
      expect(opened.walkOptions.poolId).toBe(victimPool);
      expect(opened.walkOptions.listed).toEqual([]);

      const chat = resolveActivePoolForContext({ agentId: "general", projectId: victimProject });
      expect(chat).toMatchObject({ poolId: victimPool, source: "project", exists: false });
      expect(chat.pool?.accountOrder).toEqual([]);
      expect(
        resolveAuthProfileOrder({ store, provider: "anthropic", poolId: victimPool, routableFor: "chat" }),
      ).toEqual([]);

      // The other project's pool stays unaffected.
      const survivorEff = resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { projectId: survivorPool === "pool-b" ? "project-b" : "project-a", agentId: "claude" },
        store,
      });
      expect(survivorEff).toMatchObject({ unreadable: false, source: "project", poolId: survivorPool });
    }
  });

  it("fails closed in both directions when a project's pool is empty", () => {
    const store = makeDualProjectStore();

    for (const [victimProject, victimPool, otherProject, otherAccounts] of [
      ["project-a", "pool-a", "project-b", ["anthropic:project-b-1", "anthropic:project-b-2"]],
      ["project-b", "pool-b", "project-a", ["anthropic:project-a-1", "anthropic:project-a-2"]],
    ] as const) {
      writeAccountPool({
        id: "pool-a",
        name: "Pool A",
        isDefault: false,
        accountOrder: victimPool === "pool-a" ? [] : ["anthropic:project-a-1", "anthropic:project-a-2"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "pool-b",
        name: "Pool B",
        isDefault: false,
        accountOrder: victimPool === "pool-b" ? [] : ["anthropic:project-b-1", "anthropic:project-b-2"],
        strategy: { kind: "inherit" },
      });

      const opened = openHarnessPool({
        apiKeyId: `ak_empty_${victimProject}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_empty_${victimProject}`,
          sessionKey: `agent:claude:acp:empty-${victimProject}`,
          harness: "claude",
          agentId: "claude",
          projectId: victimProject,
        },
        store: () => store,
      });
      expect(opened.walkOptions.poolId).toBe(victimPool);
      expect(opened.walkOptions.listed).toEqual([]);
      expect(
        resolveAuthProfileOrder({ store, provider: "anthropic", poolId: victimPool, routableFor: "chat" }),
      ).toEqual([]);

      // Other project keeps serving its own accounts.
      const otherOpened = openHarnessPool({
        apiKeyId: `ak_other_${otherProject}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_other_${otherProject}`,
          sessionKey: `agent:claude:acp:other-${otherProject}`,
          harness: "claude",
          agentId: "claude",
          projectId: otherProject,
        },
        store: () => store,
      });
      expect(otherOpened.walkOptions.listed).toEqual(otherAccounts);
    }
  });

  it("fails closed in both directions when project or pool storage is unreadable", () => {
    const store = makeDualProjectStore();

    for (const [projectId, poolId] of [
      ["project-a", "pool-a"],
      ["project-b", "pool-b"],
    ] as const) {
      // Case 1: project policy table unreadable.
      const unreadableProjectHarness = resolveEffectiveHarnessPool(
        { harness: "claude", scope: { projectId, agentId: "claude" }, store },
        { readProjectPoolPolicyStrict: () => ({ status: "unavailable", error: "db unreadable" }) },
      );
      expect(unreadableProjectHarness).toEqual({ unreadable: true, source: "project" });

      const unreadableProjectChat = resolveActivePoolForContext(
        { agentId: "general", projectId },
        { readProjectDefaultPoolStrict: () => ({ status: "unavailable", error: "db unreadable" }) },
      );
      expect(unreadableProjectChat.storeUnavailableFenced).toBe(true);
      expect(unreadableProjectChat.pool?.accountOrder).toEqual([]);

      // Case 2: routing pool row read throws.
      const unreadablePoolHarness = resolveEffectiveHarnessPool(
        { harness: "claude", scope: { projectId, agentId: "claude" }, store },
        {
          readPool: () => {
            throw new Error("routing.db read fault");
          },
        },
      );
      expect(unreadablePoolHarness).toEqual({ unreadable: true, source: "project", poolId });

      const unreadablePoolChat = resolveActivePoolForContext(
        { agentId: "general", projectId },
        {
          readPool: () => {
            throw new Error("routing.db read fault");
          },
        },
      );
      expect(unreadablePoolChat.exists).toBe(false);
      expect(unreadablePoolChat.pool?.accountOrder).toEqual([]);
    }

    // Case 3: real SQLite failure — corrupt projects table (drop table) causes openHarnessPool to fail closed with listed: [].
    const db = getPlayerOneDb();
    db.exec("DROP TABLE projects");
    for (const projectId of ["project-a", "project-b"] as const) {
      const opened = openHarnessPool({
        apiKeyId: `ak_corrupt_${projectId}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_corrupt_${projectId}`,
          sessionKey: `agent:claude:acp:corrupt-${projectId}`,
          harness: "claude",
          agentId: "claude",
          projectId,
        },
        store: () => store,
      });
      expect(opened.walkOptions.listed).toEqual([]);
      expect(opened.walkOptions.probeStatedRest).toBe(false);

      const chat = resolveActivePoolForContext({ agentId: "general", projectId });
      expect(chat.storeUnavailableFenced).toBe(true);
      expect(chat.pool?.accountOrder).toEqual([]);
    }
  });

  it("keeps cooling accounts fenced per project in both directions, waiting on own reset without borrowing the other pool or Default", () => {
    const now = Date.now();
    const resetSoon = now + 20 * 60_000;
    const resetLater = now + 50 * 60_000;

    for (const [coolingProject, coolingPool, coolingAccounts, readyProject, readyAccounts] of [
      [
        "project-a",
        "pool-a",
        ["anthropic:project-a-1", "anthropic:project-a-2"],
        "project-b",
        ["anthropic:project-b-1", "anthropic:project-b-2"],
      ],
      [
        "project-b",
        "pool-b",
        ["anthropic:project-b-1", "anthropic:project-b-2"],
        "project-a",
        ["anthropic:project-a-1", "anthropic:project-a-2"],
      ],
    ] as const) {
      const store = makeDualProjectStore({
        [coolingAccounts[0]]: { usageCooldownUntil: resetLater, usageCooldownReason: "5h-limit" },
        [coolingAccounts[1]]: { usageCooldownUntil: resetSoon, usageCooldownReason: "5h-limit" },
      });

      const coolingOpened = openHarnessPool({
        apiKeyId: `ak_cool_${coolingProject}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_cool_${coolingProject}`,
          sessionKey: `agent:claude:acp:cool-${coolingProject}`,
          harness: "claude",
          agentId: "claude",
          projectId: coolingProject,
        },
        store: () => store,
      });
      expect(coolingOpened.walkOptions.poolId).toBe(coolingPool);
      expect(coolingOpened.walkOptions.listed).toEqual(coolingAccounts);
      // Every account in the victim pool is resting -> pool limit points to its own earliest reset, never spilling.
      const end = coolingOpened.limitAtEnd("limit", true);
      expect(end).toEqual({
        limit: { provider: "anthropic", scope: "pool", until: resetSoon, reason: "5h-limit" },
      });

      // Ordinary chat auth order inside the cooling pool stays strictly within its own accounts (soonest back first).
      const chatOrder = resolveAuthProfileOrder({
        store,
        provider: "anthropic",
        poolId: coolingPool,
        routableFor: "chat",
        now,
      });
      expect(chatOrder).toEqual([coolingAccounts[1], coolingAccounts[0]]);

      // The other project keeps serving its ready accounts unaffected.
      const readyOpened = openHarnessPool({
        apiKeyId: `ak_ready_${readyProject}`,
        provider: "anthropic",
        caller: {
          keyId: `ak_ready_${readyProject}`,
          sessionKey: `agent:claude:acp:ready-${readyProject}`,
          harness: "claude",
          agentId: "claude",
          projectId: readyProject,
        },
        store: () => store,
      });
      expect(readyOpened.walkOptions.listed).toEqual(readyAccounts);
      expect(readyOpened.limitAtEnd("none", true)).toBeUndefined();
    }
  });

  it("isolates two fixed sign-in homes on one shared computer in both directions and keeps machine credentials out of routed pools today", async () => {
    const homeAProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-a");
    const homeBProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-b");
    const defaultHomeProfile = machineSignInProfileId(SHARED_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER);

    // Distinct targets and store specs for the two homes on the same shared computer.
    const targetA = resolveHarnessAgentTarget({ agentId: "coder-a" });
    const targetB = resolveHarnessAgentTarget({ agentId: "coder-b" });
    expect(targetA.kind).toBe("target");
    expect(targetB.kind).toBe("target");
    if (targetA.kind !== "target" || targetB.kind !== "target") {
      return;
    }
    expect(targetA.target.machine).toEqual({ name: SHARED_MACHINE_NAME, nodeId: SHARED_NODE_ID });
    expect(targetB.target.machine).toEqual({ name: SHARED_MACHINE_NAME, nodeId: SHARED_NODE_ID });
    expect(targetA.target.row.signInHome).toBe("home-a");
    expect(targetB.target.row.signInHome).toBe("home-b");
    expect(signInHomeStore("home-a").storeId).toBe("home:home-a");
    expect(signInHomeStore("home-b").storeId).toBe("home:home-b");

    const sessionTargetA = createSessionTarget({
      sessionKey: "agent:coder-a:acp:run-a",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: SHARED_MACHINE_NAME, nodeId: SHARED_NODE_ID },
      signIn: { home: "home-a" },
      recordedAt: 1_700_000_000_100,
    });
    const sessionTargetB = createSessionTarget({
      sessionKey: "agent:coder-b:acp:run-b",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: SHARED_MACHINE_NAME, nodeId: SHARED_NODE_ID },
      signIn: { home: "home-b" },
      recordedAt: 1_700_000_000_200,
    });
    expect(sessionTargetA.ok && sessionTargetB.ok).toBe(true);
    if (!sessionTargetA.ok || !sessionTargetB.ok) {
      return;
    }
    expect(sessionTargetA.target.kind === "harness" && sessionTargetA.target.signIn?.profileId).toBe(homeAProfile);
    expect(sessionTargetB.target.kind === "harness" && sessionTargetB.target.signIn?.profileId).toBe(homeBProfile);

    // Bidirectional fixed sign-in refusal: disabling or removing home A refuses coder-a without falling back to
    // home B or the default home on the same computer, and vice versa.
    for (const [blockedAgent, blockedProfile, allowedAgent, allowedProfile] of [
      ["coder-a", homeAProfile, "coder-b", homeBProfile],
      ["coder-b", homeBProfile, "coder-a", homeAProfile],
    ] as const) {
      const store = makeDualProjectStore(undefined, {
        [blockedProfile]: { allowed: false, by: "operator", at: "2026-12-19T00:00:00.000Z" },
        [allowedProfile]: { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
        [defaultHomeProfile]: { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      });
      saveAuthProfileStore(store);
      clearRuntimeAuthProfileStoreSnapshots();

      const blockedRefusal = await harnessAgentUseRefusal({
        agentId: blockedAgent,
        origin: { origin: "operator", passedOn: true },
      });
      const allowedRefusal = await harnessAgentUseRefusal({
        agentId: allowedAgent,
        origin: { origin: "operator", passedOn: true },
      });
      expect(blockedRefusal).toBeDefined();
      expect(blockedRefusal).toContain(blockedAgent === "coder-a" ? "~/home-a" : "~/home-b");
      expect(allowedRefusal).toBeUndefined();

      // Even if the victim's machine profile is deleted from the auth store, it still fails closed and refuses
      // instead of falling through to the sibling home or the default home.
      const missingStore = makeDualProjectStore(undefined, {
        [allowedProfile]: { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
        [defaultHomeProfile]: { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      });
      delete missingStore.profiles[blockedProfile];
      saveAuthProfileStore(missingStore);
      clearRuntimeAuthProfileStoreSnapshots();

      const missingRefusal = await harnessAgentUseRefusal({
        agentId: blockedAgent,
        origin: { origin: "operator", passedOn: true },
      });
      expect(missingRefusal).toBeDefined();
      expect(missingRefusal).toContain(blockedAgent === "coder-a" ? "~/home-a" : "~/home-b");
    }

    // Today's pool membership contract excludes type: "machine" sign-ins from routed account pools.
    const store = makeDualProjectStore();
    expect(isPoolMembershipCandidate(store, homeAProfile)).toBe(false);
    expect(isPoolMembershipCandidate(store, homeBProfile)).toBe(false);
    const listed = listedAccountsFromPool({
      pool: {
        id: "pool-a",
        name: "Pool A",
        isDefault: false,
        accountOrder: [homeAProfile, "anthropic:project-a-1"],
        strategy: { kind: "inherit" },
      },
      harness: "claude",
      store,
    });
    expect(listed.map((item) => item.profileId)).toEqual(["anthropic:project-a-1"]);
  });

  it("scopes the early pooled agent-use check strictly to the session's own pool (never another project's enabled account)", async () => {
    await setAgentHarness({
      agentId: "claude-shared",
      harness: "claude",
      machine: null,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: null,
    });

    const db = getPlayerOneDb();
    const sessionA = "agent:claude-shared:acp:proj-a-1";
    const sessionB = "agent:claude-shared:acp:proj-b-1";
    db.prepare(`INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)`).run(
      sessionA,
      "project-a",
      Date.now(),
    );
    db.prepare(`INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)`).run(
      sessionB,
      "project-b",
      Date.now(),
    );

    // Project A's accounts have agent-use OFF; Project B's and Default's accounts have agent-use ON.
    const store = makeDualProjectStore(undefined, {
      "anthropic:project-a-1": { allowed: false, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      "anthropic:project-a-2": { allowed: false, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      "anthropic:project-b-1": { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      "anthropic:project-b-2": { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      "anthropic:default-1": { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
    });
    saveAuthProfileStore(store);
    clearRuntimeAuthProfileStoreSnapshots();

    const refusalA = await harnessAgentUseRefusal({
      sessionKey: sessionA,
      origin: { origin: "operator", passedOn: true },
    });
    const refusalB = await harnessAgentUseRefusal({
      sessionKey: sessionB,
      origin: { origin: "operator", passedOn: true },
    });
    expect(refusalA).toBeDefined();
    expect(refusalA).toContain("Let my agents use it");
    expect(refusalB).toBeUndefined();
  });
});
