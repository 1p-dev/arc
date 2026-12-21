import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { sessionPlacements } from "../../agents/auth-profiles/placement-recent.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveActivePoolForContext } from "../../agents/routing/active-pool.js";
import { resolveLiveSessionPoolId } from "../../agents/routing/live-session-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool, writeAgentPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { clearConfigCache } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry, SessionTarget } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../../projects/pool-read.js";
import { readStoredSessionTarget, writeSessionTarget } from "../../sessions/session-target-store.js";
import { createSessionTarget, parseSessionTarget } from "../../sessions/session-target.js";
import { resolveEffectiveHarnessPool, resolveHarnessScopeForSession } from "./effective-pool.js";
import { writeHarnessPoolRecord } from "./list-store.js";
import { openHarnessPool } from "./pool.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

function oauthAnthropic(label: string) {
  return {
    type: "oauth" as const,
    provider: "anthropic",
    access: `access-${label}`,
    refresh: `refresh-${label}`,
    expires: Date.now() + 3_600_000,
  };
}

function makeStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:default-acct": oauthAnthropic("default"),
      "anthropic:session-acct": oauthAnthropic("session"),
      "anthropic:project-acct": oauthAnthropic("project"),
      "anthropic:agent-acct": oauthAnthropic("agent"),
      "anthropic:harness-acct": oauthAnthropic("harness"),
    },
    accountPlace: {
      "anthropic:default-acct": "routable",
      "anthropic:session-acct": "routable",
      "anthropic:project-acct": "routable",
      "anthropic:agent-acct": "routable",
      "anthropic:harness-acct": "routable",
    },
  };
}

function seedProject(
  id: string,
  name: string,
  defaultPoolId: string | null,
  allowedPools: readonly string[] | null = null,
) {
  const db = getPlayerOneDb();
  const now = Date.now();
  db.prepare(
    `INSERT OR REPLACE INTO projects (id, name, default_pool_id, allowed_pools_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, name, defaultPoolId, allowedPools ? JSON.stringify(allowedPools) : null, now, now);
}

function linkSessionProject(sessionKey: string, projectId: string) {
  const db = getPlayerOneDb();
  db.prepare(
    `INSERT OR REPLACE INTO session_projects (session_key, project_id, updated_at)
     VALUES (?, ?, ?)`,
  ).run(sessionKey, projectId, Date.now());
}

describe("pool before session target and current pool resolution orders", () => {
  let stateDir: string;
  let storePath: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    stateDir = mkdtempSync(join(tmpdir(), "session-target-pool-order-"));
    const configPath = join(stateDir, "1p.json");
    writeFileSync(configPath, "{}", "utf8");
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    clearConfigCache();
    storePath = resolveStorePath(undefined, { agentId: "builder" });
    mkdirSync(dirname(storePath), { recursive: true });
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
    closeRoutingStore();
    forgetStickyAccountsForTests();
    (sessionPlacements as unknown as { placed: Map<string, number[]> }).placed.clear();

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:default-acct"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-session",
      name: "Session Pool",
      isDefault: false,
      accountOrder: ["anthropic:session-acct"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-project",
      name: "Project Pool",
      isDefault: false,
      accountOrder: ["anthropic:project-acct"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-agent",
      name: "Agent Pool",
      isDefault: false,
      accountOrder: ["anthropic:agent-acct"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "pool-harness",
      name: "Harness Pool",
      isDefault: false,
      accountOrder: ["anthropic:harness-acct"],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
    closeRoutingStore();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    forgetStickyAccountsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    clearConfigCache();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("resolves the same pool from the stored session row whether its SessionTarget is absent, native, or a harness", async () => {
    seedProject("proj-alpha", "Project Alpha", "pool-project", ["pool-project", "pool-session"]);
    const store = makeStore();

    const makeSessionWithTarget = async (sessionKey: string, sessionId: string, target: SessionTarget | undefined) => {
      const entry: SessionEntry = {
        sessionId,
        updatedAt: 1_700_000_000_000,
        poolId: "pool-session",
        poolAssignedBy: "operator",
      };
      await SessionStore.upsert(storePath, sessionKey, entry);
      linkSessionProject(sessionKey, "proj-alpha");
      if (target) {
        const write = await writeSessionTarget({
          sessionKey,
          expectedSessionId: sessionId,
          target,
          storePath,
        });
        expect(write.ok).toBe(true);
      }
      return SessionStore.get(storePath, sessionKey);
    };

    const absentKey = "agent:builder:aa:target-absent";
    const nativeKey = "agent:builder:aa:target-native";
    const gatewayHarnessKey = "agent:builder:acp:target-claude";
    const fixedSignInKey = "agent:builder:acp:target-antigravity";

    const nativeTarget = createSessionTarget({
      sessionKey: nativeKey,
      kind: "native",
      recordedAt: 1_700_000_000_100,
    });
    const claudeTarget = createSessionTarget({
      sessionKey: gatewayHarnessKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1_700_000_000_200,
    });
    const antigravityTarget = createSessionTarget({
      sessionKey: fixedSignInKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "workstation-1", nodeId: "node-workstation-1" },
      signIn: { home: "home-alpha" },
      recordedAt: 1_700_000_000_300,
    });
    expect(nativeTarget.ok && claudeTarget.ok && antigravityTarget.ok).toBe(true);
    if (!nativeTarget.ok || !claudeTarget.ok || !antigravityTarget.ok) {
      return;
    }

    const entries = [
      { key: absentKey, entry: await makeSessionWithTarget(absentKey, "sid-absent", undefined) },
      { key: nativeKey, entry: await makeSessionWithTarget(nativeKey, "sid-native", nativeTarget.target) },
      {
        key: gatewayHarnessKey,
        entry: await makeSessionWithTarget(gatewayHarnessKey, "sid-claude", claudeTarget.target),
      },
      {
        key: fixedSignInKey,
        entry: await makeSessionWithTarget(fixedSignInKey, "sid-antigravity", antigravityTarget.target),
      },
    ];

    expect(readStoredSessionTarget({ sessionKey: absentKey, storePath }).status).toBe("absent");
    expect(readStoredSessionTarget({ sessionKey: nativeKey, storePath })).toMatchObject({
      status: "valid",
      target: { kind: "native", harness: "arc" },
    });
    expect(readStoredSessionTarget({ sessionKey: gatewayHarnessKey, storePath })).toMatchObject({
      status: "valid",
      target: { kind: "harness", harness: "claude" },
    });
    expect(readStoredSessionTarget({ sessionKey: fixedSignInKey, storePath })).toMatchObject({
      status: "valid",
      target: { kind: "harness", harness: "antigravity" },
    });

    for (const { key, entry } of entries) {
      expect(entry?.poolId).toBe("pool-session");
      expect(entry?.poolAssignedBy).toBe("operator");

      // Omit pool/project/agent fields so resolveHarnessScopeForSession actually loads the stored session row.
      const scope = resolveHarnessScopeForSession({ sessionKey: key });
      expect(scope).toEqual({
        sessionPoolId: "pool-session",
        sessionPoolAssignedBy: "operator",
        projectId: "proj-alpha",
        agentId: "builder",
      });
      const harnessResolved = resolveEffectiveHarnessPool({ harness: "claude", scope, store });
      expect(harnessResolved).toMatchObject({
        unreadable: false,
        source: "session",
        poolId: "pool-session",
      });

      // Read the live session row directly for ordinary chat resolution as well.
      const liveChatPoolId = resolveLiveSessionPoolId({
        storePath,
        sessionKey: key,
        agentId: "builder",
      });
      expect(liveChatPoolId).toBe("pool-session");
    }
  });

  it("refuses any SessionTarget field that tries to name or widen a pool", () => {
    const baseNative = {
      version: 1,
      sessionKey: "agent:builder:aa:conv-1",
      agentId: "builder",
      kind: "native",
      harness: "arc",
      recordedAt: 1_700_000_000_100,
    };
    const baseHarness = {
      version: 1,
      sessionKey: "agent:builder:acp:conv-2",
      agentId: "builder",
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 1_700_000_000_200,
    };

    expect(parseSessionTarget({ ...baseNative, poolId: "pool-project" })).toMatchObject({
      ok: false,
      code: "unexpected_field",
    });
    expect(parseSessionTarget({ ...baseHarness, poolId: DEFAULT_ACCOUNT_POOL_ID })).toMatchObject({
      ok: false,
      code: "unexpected_field",
    });
    expect(parseSessionTarget({ ...baseHarness, allowedPools: [DEFAULT_ACCOUNT_POOL_ID] })).toMatchObject({
      ok: false,
      code: "unexpected_field",
    });
  });

  it("follows the unified 5-step pool rule identically for ordinary chats and endpoint harness sessions", () => {
    const store = makeStore();
    seedProject("proj-multi", "Multi Pool Project", "pool-project", ["pool-project", "pool-agent", "pool-session"]);
    seedProject("proj-fenced-only", "Project Pool Only", "pool-project", ["pool-project"]);
    seedProject("proj-no-settings", "No Pool Settings", null, null);
    writeAgentPool("builder", "pool-agent");
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "pool-harness" });

    // Rule 1: operator-picked session pool holds even outside project's allowedPools.
    expect(
      resolveActivePoolForContext({
        sessionPoolId: "pool-session",
        sessionPoolAssignedBy: "operator",
        agentId: "builder",
        projectId: "proj-fenced-only",
      }),
    ).toMatchObject({ poolId: "pool-session", source: "session_explicit", exists: true });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: {
          sessionPoolId: "pool-session",
          sessionPoolAssignedBy: "operator",
          agentId: "builder",
          projectId: "proj-fenced-only",
        },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "session", poolId: "pool-session" });

    // Rule 3 (inside allowedPools): agent pool beats project default in BOTH ordinary chats and harness sessions.
    expect(resolveActivePoolForContext({ agentId: "builder", projectId: "proj-multi" })).toMatchObject({
      poolId: "pool-agent",
      source: "agent",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "builder", projectId: "proj-multi" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "agent", poolId: "pool-agent" });

    // Rule 3 (outside allowedPools): agent pool is ignored and project default applies in BOTH.
    expect(resolveActivePoolForContext({ agentId: "builder", projectId: "proj-fenced-only" })).toMatchObject({
      poolId: "pool-project",
      source: "project",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "builder", projectId: "proj-fenced-only" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "project", poolId: "pool-project" });
    const opened = openHarnessPool({
      apiKeyId: "ak_fenced",
      provider: "anthropic",
      caller: {
        keyId: "ak_fenced",
        sessionKey: "agent:builder:acp:fenced-1",
        harness: "claude",
        agentId: "builder",
        projectId: "proj-fenced-only",
      },
      store: () => store,
    });
    expect(opened.walkOptions.poolId).toBe("pool-project");
    expect(opened.walkOptions.listed).toEqual(["anthropic:project-acct"]);

    // Rule 3 (project with no pool settings at all): agent pool applies in BOTH.
    expect(resolveActivePoolForContext({ agentId: "builder", projectId: "proj-no-settings" })).toMatchObject({
      poolId: "pool-agent",
      source: "agent",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "builder", projectId: "proj-no-settings" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "agent", poolId: "pool-agent" });

    // Rule 4: project default applies when agent has no binding.
    expect(resolveActivePoolForContext({ agentId: "unassigned-agent", projectId: "proj-fenced-only" })).toMatchObject({
      poolId: "pool-project",
      source: "project",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "unassigned-agent", projectId: "proj-fenced-only" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "project", poolId: "pool-project" });

    // Rule 5: project with no pool settings and no agent/session pool falls to Default Pool (chat) vs harness binding (harness).
    expect(resolveActivePoolForContext({ agentId: "unassigned-agent", projectId: "proj-no-settings" })).toMatchObject({
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      source: "default",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "unassigned-agent", projectId: "proj-no-settings" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "harness", poolId: "pool-harness" });
  });

  it("uses the first listed pool at Rule 4 when a project has allowedPools and no defaultPoolId, and fails closed if missing", () => {
    const store = makeStore();
    seedProject("proj-list-only", "List Only Project", null, ["pool-session", "pool-project"]);
    seedProject("proj-list-missing-first", "Missing First Project", null, ["pool-missing", "pool-project"]);
    writeAgentPool("builder", "pool-agent");
    writeAgentPool("allowed-builder", "pool-project");
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "pool-harness" });

    // No agent pool -> first listed pool in both ordinary chat and harness session.
    expect(resolveActivePoolForContext({ agentId: "unassigned-agent", projectId: "proj-list-only" })).toMatchObject({
      poolId: "pool-session",
      source: "project",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "unassigned-agent", projectId: "proj-list-only" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "project", poolId: "pool-session" });

    // Agent pool outside allowedPools -> ignored, first listed pool used in both.
    expect(resolveActivePoolForContext({ agentId: "builder", projectId: "proj-list-only" })).toMatchObject({
      poolId: "pool-session",
      source: "project",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "builder", projectId: "proj-list-only" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "project", poolId: "pool-session" });

    // Agent pool inside allowedPools still wins at Rule 3.
    expect(resolveActivePoolForContext({ agentId: "allowed-builder", projectId: "proj-list-only" })).toMatchObject({
      poolId: "pool-project",
      source: "agent",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "allowed-builder", projectId: "proj-list-only" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "agent", poolId: "pool-project" });

    // First listed pool missing -> fails closed, never falls through to second entry, Default Pool, or harness fallback.
    const chatMissing = resolveActivePoolForContext({
      agentId: "unassigned-agent",
      projectId: "proj-list-missing-first",
    });
    expect(chatMissing.poolId).toBe("pool-missing");
    expect(chatMissing.source).toBe("project");
    expect(chatMissing.exists).toBe(false);
    expect(chatMissing.pool?.accountOrder).toEqual([]);

    const harnessMissing = resolveEffectiveHarnessPool({
      harness: "claude",
      scope: { agentId: "unassigned-agent", projectId: "proj-list-missing-first" },
      store,
    });
    expect(harnessMissing).toMatchObject({
      unreadable: false,
      source: "project",
      poolId: "pool-missing",
    });
    if (!harnessMissing.unreadable && harnessMissing.source !== "legacy") {
      expect(harnessMissing.pool.accountOrder).toEqual([]);
    }
  });

  it("maps omitted projectId to Default Project for scoped harness sessions while keeping sessionless reads on harness fallback", () => {
    const store = makeStore();
    seedProject(DEFAULT_PROJECT_ID, "Default Project", "pool-project", ["pool-project"]);
    writeHarnessPoolRecord("claude", { accounts: [], poolId: "pool-harness" });

    // Scoped harness session with no projectId uses Default Project's pool, matching ordinary chats.
    expect(resolveActivePoolForContext({ agentId: "unassigned-agent" })).toMatchObject({
      poolId: "pool-project",
      source: "project",
      exists: true,
    });
    expect(
      resolveEffectiveHarnessPool({
        harness: "claude",
        scope: { agentId: "unassigned-agent" },
        store,
      }),
    ).toMatchObject({ unreadable: false, source: "project", poolId: "pool-project" });

    // Sessionless harness read (no scope at all) skips project lookup and keeps harness fallback.
    expect(resolveEffectiveHarnessPool({ harness: "claude", store })).toMatchObject({
      unreadable: false,
      source: "harness",
      poolId: "pool-harness",
    });
  });

  it("ignores an inherited or parent pool outside the project's allowed pools in both ordinary chats and harness sessions", () => {
    const store = makeStore();
    seedProject("proj-fenced", "Fenced Project", "pool-project", ["pool-project"]);

    const chatInherited = resolveActivePoolForContext({
      sessionPoolId: "pool-agent",
      sessionPoolAssignedBy: "inherited",
      agentId: "unassigned-agent",
      projectId: "proj-fenced",
    });
    const chatParentPool = resolveActivePoolForContext({
      parentPoolId: "pool-agent",
      agentId: "unassigned-agent",
      projectId: "proj-fenced",
    });
    const harnessInherited = resolveEffectiveHarnessPool({
      harness: "claude",
      scope: {
        sessionPoolId: "pool-agent",
        sessionPoolAssignedBy: "inherited",
        agentId: "unassigned-agent",
        projectId: "proj-fenced",
      },
      store,
    });
    expect(chatInherited).toMatchObject({ poolId: "pool-project", source: "project", exists: true });
    expect(chatParentPool).toMatchObject({ poolId: "pool-project", source: "project", exists: true });
    expect(harnessInherited).toMatchObject({ unreadable: false, poolId: "pool-project", source: "project" });
  });

  it("honours an operator-approved covering parent's pool on a child outside the project's allowed pools, but rejects covers-children=false and non-operator inherited pools", async () => {
    const store = makeStore();
    seedProject("proj-fenced", "Fenced Project", "pool-project", ["pool-project"]);

    // Child carrying server-verified poolInheritedFromOperator: true keeps the operator-approved pool in both chats and harnesses.
    const coveringChildKey = "agent:builder:aa:covering-child";
    await SessionStore.upsert(storePath, coveringChildKey, {
      sessionId: "sid-covering-child",
      updatedAt: 1_700_000_000_500,
      poolId: "pool-session",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
    });
    linkSessionProject(coveringChildKey, "proj-fenced");

    expect(resolveLiveSessionPoolId({ storePath, sessionKey: coveringChildKey, agentId: "unassigned-agent" })).toBe(
      "pool-session",
    );
    expect(
      resolveActivePoolForContext({
        sessionPoolId: "pool-session",
        sessionPoolAssignedBy: "inherited",
        sessionPoolInheritedFromOperator: true,
        agentId: "unassigned-agent",
        projectId: "proj-fenced",
      }),
    ).toMatchObject({ poolId: "pool-session", source: "session_inherited", exists: true });

    const coveringScope = resolveHarnessScopeForSession({ sessionKey: coveringChildKey });
    expect(coveringScope).toMatchObject({
      sessionPoolId: "pool-session",
      sessionPoolAssignedBy: "inherited",
      sessionPoolInheritedFromOperator: true,
      projectId: "proj-fenced",
    });
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope: coveringScope, store })).toMatchObject({
      unreadable: false,
      source: "session",
      poolId: "pool-session",
    });

    // Plain inherited pool (from an agent binding or another project, without operator-covering flag) is ignored in both.
    const plainChildKey = "agent:builder:aa:plain-inherited-child";
    await SessionStore.upsert(storePath, plainChildKey, {
      sessionId: "sid-plain-child",
      updatedAt: 1_700_000_000_600,
      poolId: "pool-session",
      poolAssignedBy: "inherited",
    });
    linkSessionProject(plainChildKey, "proj-fenced");

    expect(resolveLiveSessionPoolId({ storePath, sessionKey: plainChildKey, agentId: "unassigned-agent" })).toBe(
      "pool-project",
    );
    const plainScope = resolveHarnessScopeForSession({ sessionKey: plainChildKey });
    expect(resolveEffectiveHarnessPool({ harness: "claude", scope: plainScope, store })).toMatchObject({
      unreadable: false,
      source: "project",
      poolId: "pool-project",
    });
  });
});
