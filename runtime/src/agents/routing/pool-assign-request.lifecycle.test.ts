import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PoolAssignRequestChange } from "../../canon/permission-requests-pool-assign.js";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { createApiKey, revokeApiKey } from "../../gateway/api-keys-store.js";
import { PermissionRequestStaleError } from "../../permission-requests/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, getProject, updateProject } from "../../projects/store.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { applyPoolAssignRequest } from "./pool-assign-request.js";
import {
  isPoolFenceSeen,
  isRoutingStoreAvailable,
  isRoutingStorePoolsLost,
  resetRoutingDbDegradedWarnForTests,
} from "./pool-fence-seen.js";
import { readPoolMembershipMarker, reconcilePoolMembership } from "./pool-membership.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  readAccountPoolWithRevision,
  readAgentPool,
  writeAccountPool,
  writeAgentPool,
} from "./pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./store.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

function writeTestAuthStore(agentDir: string): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      "anthropic:acct-a": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-a",
        refresh: "ref-a",
        expires: Date.now() + 3_600_000,
      },
      "anthropic:acct-b": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-b",
        refresh: "ref-b",
        expires: Date.now() + 3_600_000,
      },
      "openai:acct-c": {
        type: "api_key",
        provider: "openai",
        key: "sk-test-c",
      },
    },
  };
  writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
  return store;
}

describe("applyPoolAssignRequest lifecycle (create, update, delete, agent-unassign)", () => {
  let tempDir = "";
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "p1-pool-lifecycle-"));
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_AGENT_DIR = tempDir;
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
    setSessionsDbPathForTests(path.join(tempDir, "sessions.db"));
    writeTestAuthStore(tempDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closePlayerOneDb();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  it("creates a pool on approval and rejects stale duplicate pool-create", async () => {
    const createChange = {
      kind: "pool-assign",
      poolId: "studio",
      poolName: "Studio Pool",
      payerSummary: "Studio Pool (studio)",
      targetKind: "pool-create",
      targetId: "studio",
      coversChildren: true,
      accountOrder: ["anthropic:acct-b"],
      placement: "fill",
      allowedHarnesses: ["arc", "claude"],
    } as unknown as PoolAssignRequestChange;

    await applyPoolAssignRequest(createChange);
    const created = readAccountPool("studio");
    expect(created).toBeDefined();
    expect(created?.name).toBe("Studio Pool");
    expect(created?.accountOrder).toEqual(["anthropic:acct-b"]);
    expect(created?.placement).toBe("fill");
    expect(created?.allowedHarnesses).toEqual(["arc", "claude"]);

    // Approving the same create card again fails stale instead of overwriting.
    await expect(applyPoolAssignRequest(createChange)).rejects.toBeInstanceOf(PermissionRequestStaleError);
  });

  it("creates a pool with an empty harness sign-in list, apart from one that never had a list", async () => {
    const create = (poolId: string, extra: Record<string, unknown> = {}) =>
      applyPoolAssignRequest({
        kind: "pool-assign",
        poolId,
        poolName: poolId,
        payerSummary: poolId,
        targetKind: "pool-create",
        targetId: poolId,
        coversChildren: true,
        ...extra,
      } as unknown as PoolAssignRequestChange);
    await create("emptied", { harnessSignInRefs: [] });
    await create("unlisted");
    expect(readAccountPool("emptied")?.harnessSignInRefs).toEqual([]);
    expect(readAccountPool("unlisted")?.harnessSignInRefs).toBeUndefined();
  });

  it("updates a pool with expectedRevision, refuses stale revision and refuses orphaning an account", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    const entry = readAccountPoolWithRevision("studio");
    expect(entry?.revision).toBeTruthy();

    // Removing acct-b (only in studio) fails stale so no account is left in zero pools.
    await expect(
      applyPoolAssignRequest({
        kind: "pool-assign",
        poolId: "studio",
        poolName: "Studio Pool",
        payerSummary: "Studio Pool (studio)",
        targetKind: "pool-update",
        targetId: "studio",
        coversChildren: true,
        expectedRevision: entry?.revision ?? null,
        accountOrder: ["anthropic:acct-a"],
      } as unknown as PoolAssignRequestChange),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")?.accountOrder).toEqual(["anthropic:acct-a", "anthropic:acct-b"]);

    // Removing acct-a (also in default) and renaming succeeds with matching revision.
    await applyPoolAssignRequest({
      kind: "pool-assign",
      poolId: "studio",
      poolName: "Studio Pool",
      payerSummary: "Studio Pool (studio)",
      targetKind: "pool-update",
      targetId: "studio",
      coversChildren: true,
      expectedRevision: entry?.revision ?? null,
      nextPoolName: "Studio Renamed",
      accountOrder: ["anthropic:acct-b"],
      placement: "reserve",
    } as unknown as PoolAssignRequestChange);
    const updated = readAccountPool("studio");
    expect(updated?.name).toBe("Studio Renamed");
    expect(updated?.accountOrder).toEqual(["anthropic:acct-b"]);
    expect(updated?.placement).toBe("reserve");

    // Reusing the old revision fails stale.
    await expect(
      applyPoolAssignRequest({
        kind: "pool-assign",
        poolId: "studio",
        poolName: "Studio Renamed",
        payerSummary: "Studio Renamed (studio)",
        targetKind: "pool-update",
        targetId: "studio",
        coversChildren: true,
        expectedRevision: entry?.revision ?? null,
        placement: "spread",
      } as unknown as PoolAssignRequestChange),
    ).rejects.toBeInstanceOf(PermissionRequestStaleError);
  });

  it("asks again when an account came to bill since the card was raised, and the new order puts it first", async () => {
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    const store = writeTestAuthStore(tempDir);
    store.profiles["anthropic:acct-b"] = { type: "api_key", provider: "anthropic", key: "fixture-b" }; // secret-scan-ok -- test fixture
    const allow = (extra: Partial<PoolAssignRequestChange> = {}) =>
      applyPoolAssignRequest(
        {
          kind: "pool-assign",
          poolId: "studio",
          poolName: "Studio Pool",
          payerSummary: "Studio Pool (studio)",
          targetKind: "pool-update",
          targetId: "studio",
          coversChildren: true,
          expectedRevision: readAccountPoolWithRevision("studio")?.revision ?? null,
          accountOrder: ["anthropic:acct-b", "anthropic:acct-a"],
          ...extra,
        } as unknown as PoolAssignRequestChange,
        { readAuthStore: () => store },
      );
    await expect(allow()).rejects.toThrow("bills changed since it was asked");
    expect(readAccountPool("studio")?.accountOrder).toEqual(["anthropic:acct-a", "anthropic:acct-b"]);

    await allow({ billsFirst: ["anthropic:acct-b"] });
    expect(readAccountPool("studio")?.accountOrder).toEqual(["anthropic:acct-b", "anthropic:acct-a"]);

    // The same when it is an account the change adds, or one that stays when a plan account is taken out.
    const withKey = { accountOrder: ["anthropic:acct-b", "anthropic:acct-a", "openai:acct-c"] };
    await expect(allow(withKey)).rejects.toThrow("bills changed since it was asked");
    await allow({ ...withKey, billsAdded: ["openai:acct-c"] });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    const without = { accountOrder: ["anthropic:acct-b", "openai:acct-c"] };
    await expect(allow(without)).rejects.toThrow("bills changed since it was asked");
    await allow({ ...without, billsStay: ["anthropic:acct-b"] });
    expect(readAccountPool("studio")?.accountOrder).toEqual(without.accountOrder);
  });

  it("deletes an unused pool cleanly, and fails stale at apply if a project, agent, chat (idle or not), API key, or sole-pool account uses it", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "studio",
      name: "Studio Pool",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    const deleteCard = {
      kind: "pool-assign",
      poolId: "studio",
      poolName: "Studio Pool",
      payerSummary: "Studio Pool (studio)",
      targetKind: "pool-delete",
      targetId: "studio",
      coversChildren: true,
      accountOrder: ["anthropic:acct-b"],
    } as unknown as PoolAssignRequestChange;

    // 1. Project referencing studio (even when keeping another pool) blocks apply as stale.
    const project = createProject({ name: "Studio Project" });
    updateProject(project.id, { defaultPoolId: "studio", allowedPools: ["studio", DEFAULT_ACCOUNT_POOL_ID] });
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    expect(getProject(project.id)?.defaultPoolId).toBe("studio");
    updateProject(project.id, { defaultPoolId: DEFAULT_ACCOUNT_POOL_ID, allowedPools: [DEFAULT_ACCOUNT_POOL_ID] });

    // 2. Agent assigned to studio blocks apply as stale.
    writeAgentPool("coder", "studio");
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    expect(readAgentPool("coder")).toBe("studio");
    writeAgentPool("coder", DEFAULT_ACCOUNT_POOL_ID);

    // 3. A chat the operator picked studio for blocks apply as stale, also once its turn has ended, until it is moved.
    const storePath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:aa:live-1";
    const session = { sessionId: "sess-1", updatedAt: 1_000, poolId: "studio", poolAssignedBy: "operator" as const };
    dbUpsertEntry(storePath, sessionKey, session);
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    const idle = { ...session, endedAt: 2_000, status: "done" as const };
    dbUpsertEntry(storePath, sessionKey, idle);
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    dbUpsertEntry(storePath, sessionKey, { ...idle, poolId: DEFAULT_ACCOUNT_POOL_ID });

    // 4. Live API key bound to studio blocks apply as stale (a revoked one does not).
    const key = createApiKey({ name: "Prod Key", poolId: "studio" });
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    revokeApiKey(key.record.id);

    // 5. Account sitting only in studio blocks apply as stale (no silent move to Default).
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    await expect(applyPoolAssignRequest(deleteCard)).rejects.toBeInstanceOf(PermissionRequestStaleError);
    expect(readAccountPool("studio")).toBeDefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:acct-a"]);

    // Once acct-b is also in Default Pool and nothing else uses studio, plain delete succeeds.
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a", "anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    await applyPoolAssignRequest(deleteCard);
    expect(readAccountPool("studio")).toBeUndefined();
  });

  it("holds pre-loss accounts out of Default when an approved pool-create card runs during routing.db loss", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:acct-a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:acct-b"],
      strategy: { kind: "inherit" },
    });
    expect(isPoolFenceSeen()).toBe(true);

    const dbPath = path.join(tempDir, "routing.db");
    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);
    expect(isRoutingStoreAvailable()).toBe(false);
    expect(isRoutingStorePoolsLost()).toBe(true);

    await applyPoolAssignRequest({
      kind: "pool-assign",
      poolId: "fresh-pool",
      poolName: "Fresh Pool",
      payerSummary: "Fresh Pool (fresh-pool)",
      targetKind: "pool-create",
      targetId: "fresh-pool",
      coversChildren: true,
      accountOrder: [],
    } as unknown as PoolAssignRequestChange);

    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolMembershipMarker()).toBeDefined();
    expect(
      reconcilePoolMembership({
        candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:acct-b" }],
      }),
    ).toEqual({ seeded: false, placed: [] });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder ?? []).toEqual([]);
  });
});
