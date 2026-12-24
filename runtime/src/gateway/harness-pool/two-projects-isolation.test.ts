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
import { harnessAgentUseRefusal, harnessTeammateStartRefusal } from "../../agents/harness-permissions/index.js";
import { resolveActivePoolForContext, resolveInheritedPoolIdForChild } from "../../agents/routing/active-pool.js";
import { observePoolFence } from "../../agents/routing/pool-fence-seen.js";
import {
  clearAgentPool,
  DEFAULT_ACCOUNT_POOL_ID,
  deleteAccountPool,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { resolveStorePath, saveSessionStore, type SessionEntry } from "../../config/sessions.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { inheritSessionProjectId, setSessionProjectId } from "../../projects/store.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { applySessionsPatchToStore } from "../sessions-patch.js";
import type { HarnessCaller } from "./caller.js";
import {
  listedAccountsFromPool,
  resolveEffectiveHarnessPool,
  resolveHarnessScopeForSession,
  resolveHarnessScopeForStart,
} from "./effective-pool.js";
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

  it("matches the child session-time agent-use verdict at teammate start across every pool-inheritance case (no anyPool leak)", async () => {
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

    // Additional pools and projects to cover every row of the cases table.
    writeAccountPool({
      id: "pool-coder",
      name: "Coder Pool",
      isDefault: false,
      accountOrder: ["anthropic:coder-1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-a2",
      name: "Pool A2",
      isDefault: false,
      accountOrder: ["anthropic:a2-alt"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-lead",
      name: "Lead Pool",
      isDefault: false,
      accountOrder: ["anthropic:lead-1"],
      strategy: { kind: "inherit" },
    });

    const db = getPlayerOneDb();
    const now = Date.now();
    // Project with both pool-a (default) and pool-coder / pool-a2 / pool-lead allowed.
    seedProject("project-a-multi", "Company A Multi", "pool-a", ["pool-a", "pool-coder", "pool-a2", "pool-lead"]);
    // Project with an allowed list and NO default pool (Rule 4 picks first allowed pool).
    seedProject("project-a-allowed-only", "Company A Allowed Only", null, ["pool-a", "pool-a2"]);
    // Project with NO pool settings at all (null default, null allowed_pools_json).
    db.prepare(
      `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, ?, ?)`,
    ).run("project-unpooled", "Unpooled Project", now, now);

    const makeExtendedStore = (allowedProfiles: readonly string[]): AuthProfileStore => {
      const allowedSet = new Set(allowedProfiles);
      const base = makeDualProjectStore();
      const extraProfiles = {
        "anthropic:coder-1": oauthAnthropic("coder-1"),
        "anthropic:a2-alt": oauthAnthropic("a2-alt"),
        "anthropic:lead-1": oauthAnthropic("lead-1"),
      };
      const allProfileIds = [
        "anthropic:project-a-1",
        "anthropic:project-a-2",
        "anthropic:project-b-1",
        "anthropic:project-b-2",
        "anthropic:default-1",
        "anthropic:coder-1",
        "anthropic:a2-alt",
        "anthropic:lead-1",
      ];
      const agentUse: AuthProfileStore["agentUse"] = {};
      for (const id of allProfileIds) {
        agentUse[id] = { allowed: allowedSet.has(id), by: "operator", at: "2026-12-19T00:00:00.000Z" };
      }
      return {
        ...base,
        profiles: { ...base.profiles, ...extraProfiles },
        accountPlace: {
          ...base.accountPlace,
          "anthropic:coder-1": "routable",
          "anthropic:a2-alt": "routable",
          "anthropic:lead-1": "routable",
        },
        agentUse,
      };
    };

    const writeStarter = async (
      starterKey: string,
      entryFields: Partial<SessionEntry>,
      starterProjectId?: string,
    ): Promise<void> => {
      const starterAgent = resolveAgentIdFromSessionKey(starterKey);
      const storePath = resolveStorePath(undefined, { agentId: starterAgent });
      const entry: SessionEntry = {
        sessionId: `sid-${starterKey}`,
        updatedAt: Date.now(),
        ...entryFields,
      };
      await saveSessionStore(storePath, { [starterKey]: entry });
      if (starterProjectId) {
        setSessionProjectId(starterKey, starterProjectId);
      }
    };

    /**
     * Reproduce the real `acp-spawn.ts` + `sessions-patch.ts` child creation,
     * persist the child session row and project assignment when `sessions.patch` accepts,
     * or report the exact patch refusal without mutating `acp-spawn.ts` / `sessions-patch.ts`.
     */
    const spawnRealChild = async (params: {
      starterKey: string;
      starterEntry: Partial<SessionEntry>;
      childKey: string;
      explicitProjectId?: string;
      recordProjectBeforePatch?: boolean;
    }): Promise<
      | { ok: true; childEntry: SessionEntry; resolvedPoolId: string; ordinaryPoolId: string }
      | { ok: false; patchError: string }
    > => {
      const starterAgent = resolveAgentIdFromSessionKey(params.starterKey);
      const starterStorePath = resolveStorePath(undefined, { agentId: starterAgent });
      const childStorePath = resolveStorePath(undefined, { agentId: "claude-shared" });
      const childStore: Record<string, SessionEntry> = {};
      const starterProjectId = (
        db.prepare("SELECT project_id FROM session_projects WHERE session_key = ?").get(params.starterKey) as
          | { project_id: string }
          | undefined
      )?.project_id;
      const targetProjectId = params.explicitProjectId ?? starterProjectId;
      const inheritedPoolId = resolveInheritedPoolIdForChild({
        parentSessionPoolId: params.starterEntry.poolId,
        parentSessionPoolAssignedBy: params.starterEntry.poolAssignedBy,
        parentSessionPoolInheritedFromOperator: params.starterEntry.poolInheritedFromOperator,
        parentSessionPoolCoversChildren: params.starterEntry.poolCoversChildren,
        parentAgentId: starterAgent,
        parentProjectId: starterProjectId,
        ...(params.explicitProjectId ? { childProjectId: params.explicitProjectId } : {}),
      });
      const recordBeforePatch = params.recordProjectBeforePatch !== false;
      if (recordBeforePatch) {
        if (params.explicitProjectId) {
          setSessionProjectId(params.childKey, params.explicitProjectId);
        } else {
          inheritSessionProjectId(params.starterKey, params.childKey);
        }
      }
      const patchRes = await applySessionsPatchToStore({
        cfg: {},
        store: childStore,
        storeKey: params.childKey,
        patch: {
          key: params.childKey,
          failIfExists: true,
          initiatedBy: "agent",
          spawnedBy: params.starterKey,
          ...(inheritedPoolId ? { poolId: inheritedPoolId, poolAssignedBy: "inherited" as const } : {}),
        },
        loadGatewayModelCatalog: async () => [],
      });
      if (!patchRes.ok) {
        if (recordBeforePatch) {
          db.prepare("DELETE FROM session_projects WHERE session_key = ?").run(params.childKey);
        }
        return { ok: false, patchError: patchRes.error.message };
      }
      await saveSessionStore(childStorePath, childStore);
      if (!recordBeforePatch) {
        if (params.explicitProjectId) {
          setSessionProjectId(params.childKey, params.explicitProjectId);
        } else {
          inheritSessionProjectId(params.starterKey, params.childKey);
        }
      }
      // Keep starter store intact.
      expect(starterStorePath).toBeTruthy();
      const childEntry = childStore[params.childKey];
      const scope = resolveHarnessScopeForSession({ sessionKey: params.childKey, agentId: "claude-shared" });
      const effective = resolveEffectiveHarnessPool({ harness: "claude", scope });
      const ordinary = resolveActivePoolForContext({
        sessionPoolId: childEntry.poolId,
        sessionPoolAssignedBy: childEntry.poolAssignedBy,
        ...(childEntry.poolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
        agentId: "claude-shared",
        projectId: targetProjectId,
      });
      return {
        ok: true,
        childEntry,
        resolvedPoolId:
          effective.unreadable === false && effective.source !== "legacy" ? effective.poolId : effective.source,
        ordinaryPoolId: ordinary.poolId,
      };
    };

    type ParityRow = {
      name: string;
      starterKey: string;
      starterEntry: Partial<SessionEntry>;
      starterProjectId?: string;
      starterAgentPool?: string;
      childAgentPool?: string;
      allowedProfiles: string[];
      expectedPoolId: string;
      expectAllowed: boolean;
    };

    const rows: ParityRow[] = [
      {
        name: "Project A refused when only Project B pool has an allowed account",
        starterKey: "agent:lead-a1:main",
        starterEntry: {},
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-b-1", "anthropic:default-1"],
        expectedPoolId: "pool-a",
        expectAllowed: false,
      },
      {
        name: "Project A allowed when Project A pool has an allowed account",
        starterKey: "agent:lead-a2:main",
        starterEntry: {},
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-a-1"],
        expectedPoolId: "pool-a",
        expectAllowed: true,
      },
      {
        name: "Project with no pool settings: refused when only Project B has an allowed account",
        starterKey: "agent:lead-u1:main",
        starterEntry: {},
        starterProjectId: "project-unpooled",
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        expectAllowed: false,
      },
      {
        name: "Project with no pool settings: allowed when Default fallback pool has an allowed account",
        starterKey: "agent:lead-u2:main",
        starterEntry: {},
        starterProjectId: "project-unpooled",
        allowedProfiles: ["anthropic:default-1"],
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        expectAllowed: true,
      },
      {
        name: "Project with no pool settings + child agent has own pool: checks child agent pool (Rule 3) - refused",
        starterKey: "agent:lead-u3:main",
        starterEntry: {},
        starterProjectId: "project-unpooled",
        childAgentPool: "pool-coder",
        allowedProfiles: ["anthropic:default-1", "anthropic:project-b-1"],
        expectedPoolId: "pool-coder",
        expectAllowed: false,
      },
      {
        name: "Project with no pool settings + child agent has own pool: checks child agent pool (Rule 3) - allowed",
        starterKey: "agent:lead-u4:main",
        starterEntry: {},
        starterProjectId: "project-unpooled",
        childAgentPool: "pool-coder",
        allowedProfiles: ["anthropic:coder-1"],
        expectedPoolId: "pool-coder",
        expectAllowed: true,
      },
      {
        name: "Project A multi + child agent has own allowed pool, starter passes project default down: parity on pool-a (allowed even when pool-coder is off)",
        starterKey: "agent:lead-m1:main",
        starterEntry: {},
        starterProjectId: "project-a-multi",
        childAgentPool: "pool-coder",
        allowedProfiles: ["anthropic:project-a-1"],
        expectedPoolId: "pool-a",
        expectAllowed: true,
      },
      {
        name: "Project A multi + child agent has own allowed pool, starter passes project default down: parity on pool-a (refused when pool-a is off even if pool-coder is on)",
        starterKey: "agent:lead-m2:main",
        starterEntry: {},
        starterProjectId: "project-a-multi",
        childAgentPool: "pool-coder",
        allowedProfiles: ["anthropic:coder-1", "anthropic:project-b-1"],
        expectedPoolId: "pool-a",
        expectAllowed: false,
      },
      {
        name: "Starter with operator-approved covering pool (pool-b) in Project A: child runs on pool-b (Rule 1) - allowed",
        starterKey: "agent:lead-op1:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: true },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: "pool-b",
        expectAllowed: true,
      },
      {
        name: "Starter with operator-approved covering pool (pool-b) in Project A: child runs on pool-b (Rule 1) - refused",
        starterKey: "agent:lead-op2:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: true },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-a-1"],
        expectedPoolId: "pool-b",
        expectAllowed: false,
      },
      {
        name: "Starter with operator-inherited covering pool (grandchild Rule 1): child keeps pool-b",
        starterKey: "agent:lead-op3:main",
        starterEntry: {
          poolId: "pool-b",
          poolAssignedBy: "inherited",
          poolInheritedFromOperator: true,
          poolCoversChildren: true,
        },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: "pool-b",
        expectAllowed: true,
      },
      {
        name: "Starter with non-operator session pool outside Project A allowed pools: ignored, child runs on pool-a",
        starterKey: "agent:lead-out1:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "inherited" },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: "pool-a",
        expectAllowed: false,
      },
      {
        name: "Project with allowed list and no default pool: child runs on first allowed pool (pool-a)",
        starterKey: "agent:lead-ao1:main",
        starterEntry: {},
        starterProjectId: "project-a-allowed-only",
        allowedProfiles: ["anthropic:a2-alt", "anthropic:project-b-1"],
        expectedPoolId: "pool-a",
        expectAllowed: false,
      },
      {
        name: "Starter with chat-only operator pool (poolCoversChildren=false) in Project A: child falls back to pool-a - refused when only pool-b is on",
        starterKey: "agent:lead-nc1:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: false },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: "pool-a",
        expectAllowed: false,
      },
      {
        name: "Starter with chat-only operator pool (poolCoversChildren=false) in Project A: child falls back to pool-a - allowed when pool-a is on",
        starterKey: "agent:lead-nc2:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: false },
        starterProjectId: "project-a",
        allowedProfiles: ["anthropic:project-a-1"],
        expectedPoolId: "pool-a",
        expectAllowed: true,
      },
      {
        name: "Starter with non-operator session pool (pool-a2) allowed in Project A multi: child inherits pool-a2 (Rule 2)",
        starterKey: "agent:lead-s2:main",
        starterEntry: { poolId: "pool-a2", poolAssignedBy: "agent" },
        starterProjectId: "project-a-multi",
        allowedProfiles: ["anthropic:a2-alt"],
        expectedPoolId: "pool-a2",
        expectAllowed: true,
      },
      {
        name: "Starter agent has own allowed pool (pool-lead) in Project A multi: child inherits pool-lead (Rule 2)",
        starterKey: "agent:lead-ap1:main",
        starterEntry: {},
        starterProjectId: "project-a-multi",
        starterAgentPool: "pool-lead",
        allowedProfiles: ["anthropic:lead-1"],
        expectedPoolId: "pool-lead",
        expectAllowed: true,
      },
      {
        name: "Starter with no session_projects row (defaults to Default Project): refused when only Project B pool is on",
        starterKey: "agent:lead-np1:main",
        starterEntry: {},
        allowedProfiles: ["anthropic:project-b-1"],
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        expectAllowed: false,
      },
      {
        name: "Starter with no session_projects row (defaults to Default Project): allowed when Default Pool is on",
        starterKey: "agent:lead-np2:main",
        starterEntry: {},
        allowedProfiles: ["anthropic:default-1"],
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        expectAllowed: true,
      },
    ];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      clearAgentPool("claude-shared");
      const starterAgent = resolveAgentIdFromSessionKey(row.starterKey);
      clearAgentPool(starterAgent);
      if (row.starterAgentPool) {
        writeAgentPool(starterAgent, row.starterAgentPool);
      }
      if (row.childAgentPool) {
        writeAgentPool("claude-shared", row.childAgentPool);
      }
      await writeStarter(row.starterKey, row.starterEntry, row.starterProjectId);

      saveAuthProfileStore(makeExtendedStore(row.allowedProfiles));
      clearRuntimeAuthProfileStoreSnapshots();

      const earlyRefusal = await harnessTeammateStartRefusal(
        { starterKey: row.starterKey, runId: undefined, cfg: {}, agentId: "claude-shared" },
        { drives: () => true, mayStartHarness: async () => true },
      );

      const childKey = `agent:claude-shared:acp:parity-${i}`;
      const spawned = await spawnRealChild({
        starterKey: row.starterKey,
        starterEntry: row.starterEntry,
        childKey,
      });
      expect(spawned.ok, `${row.name}: real spawn patch must succeed`).toBe(true);
      if (!spawned.ok) {
        continue;
      }
      const { resolvedPoolId } = spawned;
      const sessionRefusal = await harnessAgentUseRefusal({
        sessionKey: childKey,
        origin: { origin: "operator", passedOn: true },
      });

      expect(resolvedPoolId, row.name).toBe(row.expectedPoolId);
      if (row.expectAllowed) {
        expect(earlyRefusal, `${row.name}: early check must allow`).toBeNull();
        expect(sessionRefusal, `${row.name}: session-time check must allow`).toBeUndefined();
      } else {
        expect(earlyRefusal, `${row.name}: early check must refuse`).toMatchObject({ status: "forbidden" });
        expect(sessionRefusal, `${row.name}: session-time check must refuse`).toBeDefined();
      }
      // Exact parity invariant: early allowed <=> session-time allowed.
      expect(earlyRefusal === null, `${row.name}: early/session parity`).toBe(sessionRefusal === undefined);
    }

    // Direct non-inherited check in Project A multi (no starter session): agent's own allowed pool wins at Rule 3.
    clearAgentPool("claude-shared");
    writeAgentPool("claude-shared", "pool-coder");
    saveAuthProfileStore(makeExtendedStore(["anthropic:coder-1"]));
    clearRuntimeAuthProfileStoreSnapshots();
    expect(
      await harnessAgentUseRefusal({
        agentId: "claude-shared",
        projectId: "project-a-multi",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toBeUndefined();
    saveAuthProfileStore(makeExtendedStore(["anthropic:project-a-1", "anthropic:project-b-1"]));
    clearRuntimeAuthProfileStoreSnapshots();
    expect(
      await harnessAgentUseRefusal({
        agentId: "claude-shared",
        projectId: "project-a-multi",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toContain("Let my agents use it");

    // Explicit cross-project start on the real spawn path:
    // A child started into a DIFFERENT project inherits NO pool from its starter (neither operator-covered,
    // operator without cover, inherited/agent-assigned, nor starter's agent/project pool) and resolves purely
    // on its own project's pools, with early check and real session creation agreeing on every row.
    type CrossProjectRow = {
      name: string;
      starterKey: string;
      starterEntry: Partial<SessionEntry>;
      starterAgentPool?: string;
      childAgentPool?: string;
      targetProjectId: string;
      expectedPoolId: string;
      offAllowedProfiles: string[];
      onAllowedProfiles: string[];
    };

    const crossProjectRows: CrossProjectRow[] = [
      {
        name: "(a) operator+cover starter in Project B naming Project A -> child pays from pool-a, no cover inherited",
        starterKey: "agent:lead-xp-op-a:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: true },
        targetProjectId: "project-a",
        expectedPoolId: "pool-a",
        offAllowedProfiles: ["anthropic:project-b-1", "anthropic:default-1"],
        onAllowedProfiles: ["anthropic:project-a-1"],
      },
      {
        name: "(a) operator-inherited+cover starter in Project B naming Project A -> child pays from pool-a, no cover inherited",
        starterKey: "agent:lead-xp-opinh-a:main",
        starterEntry: {
          poolId: "pool-b",
          poolAssignedBy: "inherited",
          poolInheritedFromOperator: true,
          poolCoversChildren: true,
        },
        targetProjectId: "project-a",
        expectedPoolId: "pool-a",
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:project-a-1"],
      },
      {
        name: "(a) operator+cover starter in Project B naming unpooled Project U -> child pays from Default (not pool-b)",
        starterKey: "agent:lead-xp-op-u:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: true },
        targetProjectId: "project-unpooled",
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:default-1"],
      },
      {
        name: "(b) operator without cover starter in Project B naming Project A -> child succeeds on pool-a (no cross_payer refusal)",
        starterKey: "agent:lead-xp-nc-a:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: false },
        targetProjectId: "project-a",
        expectedPoolId: "pool-a",
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:project-a-1"],
      },
      {
        name: "(b) operator without cover starter in Project B naming Project A Multi with child agent pool -> child uses own allowed pool-coder",
        starterKey: "agent:lead-xp-nc-am:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: false },
        childAgentPool: "pool-coder",
        targetProjectId: "project-a-multi",
        expectedPoolId: "pool-coder",
        offAllowedProfiles: ["anthropic:project-a-1", "anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:coder-1"],
      },
      {
        name: "(b) operator without cover starter in Project B naming unpooled Project U (starter has agent pool) -> child uses Default, never starter agent pool",
        starterKey: "agent:lead-xp-nc-u:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: false },
        starterAgentPool: "pool-lead",
        targetProjectId: "project-unpooled",
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        offAllowedProfiles: ["anthropic:lead-1", "anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:default-1"],
      },
      {
        name: "(c) inherited/agent starter pool in Project B naming Project A -> child succeeds on pool-a",
        starterKey: "agent:lead-xp-inh-a:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "inherited" },
        targetProjectId: "project-a",
        expectedPoolId: "pool-a",
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:project-a-1"],
      },
      {
        name: "(c) inherited starter pool in Project B naming unpooled Project U -> neither ordinary nor harness child takes starter pool-b",
        starterKey: "agent:lead-xp-inh-u:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "inherited" },
        targetProjectId: "project-unpooled",
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:default-1"],
      },
      {
        name: "(c) agent-assigned starter pool in Project B naming unpooled Project U with child agent pool -> child uses own pool-coder, never pool-b",
        starterKey: "agent:lead-xp-ag-u:main",
        starterEntry: { poolId: "pool-b", poolAssignedBy: "agent" },
        childAgentPool: "pool-coder",
        targetProjectId: "project-unpooled",
        expectedPoolId: "pool-coder",
        offAllowedProfiles: ["anthropic:project-b-1", "anthropic:default-1"],
        onAllowedProfiles: ["anthropic:coder-1"],
      },
      {
        name: "(d) plain starter in Project B naming Project A -> child succeeds on pool-a (fixes cross-project refusal)",
        starterKey: "agent:lead-xp-none-a:main",
        starterEntry: {},
        targetProjectId: "project-a",
        expectedPoolId: "pool-a",
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:project-a-1"],
      },
      {
        name: "(d) plain starter in Project B naming Project A Multi with child agent pool -> child uses own allowed pool-coder",
        starterKey: "agent:lead-xp-none-am:main",
        starterEntry: {},
        childAgentPool: "pool-coder",
        targetProjectId: "project-a-multi",
        expectedPoolId: "pool-coder",
        offAllowedProfiles: ["anthropic:project-a-1", "anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:coder-1"],
      },
      {
        name: "(d) plain starter in Project B naming unpooled Project U -> child resolves on Default fallback",
        starterKey: "agent:lead-xp-none-u:main",
        starterEntry: {},
        targetProjectId: "project-unpooled",
        expectedPoolId: DEFAULT_ACCOUNT_POOL_ID,
        offAllowedProfiles: ["anthropic:project-b-1"],
        onAllowedProfiles: ["anthropic:default-1"],
      },
    ];

    for (let i = 0; i < crossProjectRows.length; i++) {
      const row = crossProjectRows[i];
      clearAgentPool("claude-shared");
      const starterAgent = resolveAgentIdFromSessionKey(row.starterKey);
      clearAgentPool(starterAgent);
      if (row.starterAgentPool) {
        writeAgentPool(starterAgent, row.starterAgentPool);
      }
      if (row.childAgentPool) {
        writeAgentPool("claude-shared", row.childAgentPool);
      }
      await writeStarter(row.starterKey, row.starterEntry, "project-b");

      for (const [phase, allowedProfiles, expectAllowed] of [
        ["off", row.offAllowedProfiles, false],
        ["on", row.onAllowedProfiles, true],
      ] as const) {
        const label = `${row.name} [${phase}]`;
        saveAuthProfileStore(makeExtendedStore(allowedProfiles));
        clearRuntimeAuthProfileStoreSnapshots();

        const early = await harnessTeammateStartRefusal(
          {
            starterKey: row.starterKey,
            runId: undefined,
            cfg: {},
            agentId: "claude-shared",
            resolveProject: () => ({ ok: true, projectId: row.targetProjectId }),
          },
          { drives: () => true, mayStartHarness: async () => true },
        );
        const childKey = `agent:claude-shared:acp:xproj-${i}-${phase}`;
        const spawned = await spawnRealChild({
          starterKey: row.starterKey,
          starterEntry: row.starterEntry,
          childKey,
          explicitProjectId: row.targetProjectId,
        });
        expect(spawned.ok, `${label}: real spawn patch must succeed`).toBe(true);
        if (!spawned.ok) {
          continue;
        }
        expect(spawned.childEntry.poolId, `${label}: child row must not inherit starter pool`).toBeUndefined();
        expect(
          spawned.childEntry.poolInheritedFromOperator,
          `${label}: child row must not inherit operator cover across projects`,
        ).toBeUndefined();
        expect(spawned.resolvedPoolId, `${label}: harness child pool`).toBe(row.expectedPoolId);
        expect(spawned.ordinaryPoolId, `${label}: ordinary child pool`).toBe(row.expectedPoolId);
        const session = await harnessAgentUseRefusal({
          sessionKey: childKey,
          origin: { origin: "operator", passedOn: true },
        });
        expect(early === null, `${label}: early check verdict`).toBe(expectAllowed);
        expect(session === undefined, `${label}: session-time check verdict`).toBe(expectAllowed);
        expect(early === null, `${label}: early/session parity`).toBe(session === undefined);
      }
    }

    // Explicit cross-project start still fails closed when the starter's own session_projects read fails.
    const xprojScopeStarter = "agent:lead-xp-unreadable:main";
    await writeStarter(
      xprojScopeStarter,
      { poolId: "pool-b", poolAssignedBy: "operator", poolCoversChildren: true },
      "project-b",
    );
    clearAgentPool("claude-shared");
    expect(
      resolveHarnessScopeForStart({
        starterSessionKey: xprojScopeStarter,
        agentId: "claude-shared",
        projectId: "project-a",
      }),
    ).toEqual({
      projectId: "project-a",
      agentId: "claude-shared",
    });

    // Starter with legitimately no stored session row resolves without throwing.
    setSessionProjectId("agent:lead-no-row:main", "project-a");
    expect(
      resolveHarnessScopeForStart({
        starterSessionKey: "agent:lead-no-row:main",
        agentId: "claude-shared",
      }),
    ).toEqual({
      sessionPoolId: "pool-a",
      sessionPoolAssignedBy: "inherited",
      projectId: "project-a",
      agentId: "claude-shared",
    });

    // Unreadable starter session row throws (never silently falls back to the project's pool),
    // so `readHarnessAgentUseFacts` catches and refuses fail-closed.
    expect(() =>
      resolveHarnessScopeForStart(
        { starterSessionKey: "agent:lead-a1:main", agentId: "claude-shared" },
        {
          loadSessionEntry: () => {
            throw new Error("starter session store unreadable");
          },
        },
      ),
    ).toThrow("starter session store unreadable");

    // Direct projectless call (no session, no starter, no project) checks Default Project, never another pool.
    saveAuthProfileStore(makeExtendedStore(["anthropic:project-b-1"]));
    clearRuntimeAuthProfileStoreSnapshots();
    expect(
      await harnessAgentUseRefusal({
        agentId: "claude-shared",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toContain("Let my agents use it");
    saveAuthProfileStore(makeExtendedStore(["anthropic:default-1"]));
    clearRuntimeAuthProfileStoreSnapshots();
    expect(
      await harnessAgentUseRefusal({
        agentId: "claude-shared",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toBeUndefined();

    // Unreadable project policy fails closed and refuses (never falls back to anyPool).
    db.prepare(`UPDATE projects SET allowed_pools_json = '{not-valid-json' WHERE id = ?`).run("project-a");
    saveAuthProfileStore(makeExtendedStore(["anthropic:project-a-1", "anthropic:project-b-1", "anthropic:default-1"]));
    clearRuntimeAuthProfileStoreSnapshots();
    const unreadableRefusal = await harnessTeammateStartRefusal(
      { starterKey: "agent:lead-a1:main", runId: undefined, cfg: {}, agentId: "claude-shared" },
      { drives: () => true, mayStartHarness: async () => true },
    );
    expect(unreadableRefusal).toMatchObject({ status: "forbidden" });
    expect(unreadableRefusal?.error).toContain("Could not read the account pool or project pool setting");

    // Unreadable starter session_projects fails closed even when an explicit project is named.
    db.exec("DROP TABLE session_projects");
    expect(() =>
      resolveHarnessScopeForStart({
        starterSessionKey: xprojScopeStarter,
        agentId: "claude-shared",
        projectId: "project-b",
      }),
    ).toThrow();
    const unreadableStarterProjRefusal = await harnessTeammateStartRefusal(
      {
        starterKey: xprojScopeStarter,
        runId: undefined,
        cfg: {},
        agentId: "claude-shared",
        resolveProject: () => ({ ok: true, projectId: "project-b" }),
      },
      { drives: () => true, mayStartHarness: async () => true },
    );
    expect(unreadableStarterProjRefusal).toMatchObject({ status: "forbidden" });
    expect(unreadableStarterProjRefusal?.error).toContain("Could not read the account pool or project pool setting");
  });

  it("stops a starter pool from crossing into another project with no pool settings for both ordinary and harness children", async () => {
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
    const now = Date.now();
    db.prepare(
      `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, ?, ?)`,
    ).run("project-unpooled-cross", "Unpooled Cross Target", now, now);

    const starterKey = "agent:lead-b-unpooled:main";
    const starterEntry: SessionEntry = {
      sessionId: "sid-lead-b-unpooled",
      updatedAt: now,
      poolId: "pool-b",
      poolAssignedBy: "inherited",
    };
    const starterStorePath = resolveStorePath(undefined, { agentId: "lead-b-unpooled" });
    await saveSessionStore(starterStorePath, { [starterKey]: starterEntry });
    setSessionProjectId(starterKey, "project-b");

    // Same-project unpooled ordinary chat STILL keeps an inherited pool, while cross-project does NOT.
    const inheritedCross = resolveInheritedPoolIdForChild({
      parentSessionPoolId: starterEntry.poolId,
      parentSessionPoolAssignedBy: starterEntry.poolAssignedBy,
      parentSessionPoolCoversChildren: starterEntry.poolCoversChildren,
      parentAgentId: "lead-b-unpooled",
      parentProjectId: "project-b",
      childProjectId: "project-unpooled-cross",
    });
    expect(inheritedCross).toBeUndefined();

    // Real creation path for an ordinary child in project-unpooled-cross:
    const ordChildKey = "agent:general:subagent:cross-unpooled-ord";
    setSessionProjectId(ordChildKey, "project-unpooled-cross");
    const ordStore: Record<string, SessionEntry> = {};
    const ordPatch = await applySessionsPatchToStore({
      cfg: {},
      store: ordStore,
      storeKey: ordChildKey,
      patch: {
        key: ordChildKey,
        failIfExists: true,
        initiatedBy: "agent",
        spawnedBy: starterKey,
        ...(inheritedCross ? { poolId: inheritedCross, poolAssignedBy: "inherited" as const } : {}),
      },
      loadGatewayModelCatalog: async () => [],
    });
    expect(ordPatch.ok).toBe(true);
    expect(ordStore[ordChildKey]?.poolId).toBeUndefined();
    const ordResolved = resolveActivePoolForContext({
      sessionPoolId: ordStore[ordChildKey]?.poolId,
      sessionPoolAssignedBy: ordStore[ordChildKey]?.poolAssignedBy,
      agentId: "general",
      projectId: "project-unpooled-cross",
    });
    expect(ordResolved.poolId).toBe(DEFAULT_ACCOUNT_POOL_ID);

    // Real creation path for a harness child in project-unpooled-cross:
    const harnChildKey = "agent:claude-shared:acp:cross-unpooled-harn";
    setSessionProjectId(harnChildKey, "project-unpooled-cross");
    const harnStore: Record<string, SessionEntry> = {};
    const harnPatch = await applySessionsPatchToStore({
      cfg: {},
      store: harnStore,
      storeKey: harnChildKey,
      patch: {
        key: harnChildKey,
        failIfExists: true,
        initiatedBy: "agent",
        spawnedBy: starterKey,
        ...(inheritedCross ? { poolId: inheritedCross, poolAssignedBy: "inherited" as const } : {}),
      },
      loadGatewayModelCatalog: async () => [],
    });
    expect(harnPatch.ok).toBe(true);
    expect(harnStore[harnChildKey]?.poolId).toBeUndefined();
    const harnScope = resolveHarnessScopeForStart({
      starterSessionKey: starterKey,
      agentId: "claude-shared",
      projectId: "project-unpooled-cross",
    });
    expect(harnScope).toEqual({ projectId: "project-unpooled-cross", agentId: "claude-shared" });
    const harnEff = resolveEffectiveHarnessPool({ harness: "claude", scope: harnScope });
    expect(harnEff).toMatchObject({ unreadable: false, source: "harness", poolId: DEFAULT_ACCOUNT_POOL_ID });
  });
});
