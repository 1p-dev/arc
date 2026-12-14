import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { poolsHandlers } from "../../gateway/server-methods/pools.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject } from "../../projects/store.js";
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
  writeAccountPool,
} from "./pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./store.js";

process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

async function invokePools(method: keyof typeof poolsHandlers, params: Record<string, unknown>) {
  let result: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = { ok, payload, error };
    },
    client: OPERATOR_CLIENT,
    context: {} as never,
    req: { id: "1", method, params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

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
      "anthropic:g1": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-g1",
        refresh: "ref-g1",
        expires: Date.now() + 3_600_000,
      },
    },
  };
  writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(store), "utf8");
  return store;
}

describe("project pool assignment after routing.db loss (P1 regression)", () => {
  let tempDir = "";
  let prevAgentDir: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "p1-project-pool-loss-"));
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_AGENT_DIR = tempDir;
    clearRuntimeAuthProfileStoreSnapshots();
    resetRoutingDbDegradedWarnForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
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
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    resetRoutingDbDegradedWarnForTests();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = "";
    }
  });

  function setupFencedInstallThenLoseRoutingDb() {
    writeTestAuthStore(tempDir);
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
      accountOrder: ["anthropic:g1"],
      strategy: { kind: "inherit" },
    });
    expect(isPoolFenceSeen()).toBe(true);
    const project = createProject({ name: "Example Org" });

    // Simulate routing.db loss and empty recreation on a fenced install.
    const dbPath = path.join(tempDir, "routing.db");
    closeRoutingStore();
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    setRoutingDbPathForTests(dbPath);
    expect(isRoutingStoreAvailable()).toBe(false);
    expect(isRoutingStorePoolsLost()).toBe(true);
    return project;
  }

  it("holds pre-loss accounts out of Default when pools.assignProject runs during routing.db loss (control)", async () => {
    const project = setupFencedInstallThenLoseRoutingDb();

    const res = await invokePools("pools.assignProject", {
      projectId: project.id,
      defaultPoolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    expect(res.ok).toBe(true);
    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolMembershipMarker()).toBeDefined();

    expect(
      reconcilePoolMembership({
        candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }],
      }),
    ).toEqual({ seeded: false, placed: [] });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder ?? []).toEqual([]);
  });

  it("holds pre-loss accounts out of Default when an approved project pool-assign card runs during routing.db loss", async () => {
    const project = setupFencedInstallThenLoseRoutingDb();

    await applyPoolAssignRequest({
      kind: "pool-assign",
      poolId: DEFAULT_ACCOUNT_POOL_ID,
      poolName: DEFAULT_ACCOUNT_POOL_NAME,
      payerSummary: `${DEFAULT_ACCOUNT_POOL_NAME} (instance default accounts)`,
      targetKind: "project",
      targetId: project.id,
      coversChildren: true,
      projectId: project.id,
      projectName: project.name,
      defaultPoolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    expect(isRoutingStoreAvailable()).toBe(true);
    expect(readPoolMembershipMarker()).toBeDefined();

    expect(
      reconcilePoolMembership({
        candidates: [{ id: "anthropic:acct-a" }, { id: "anthropic:g1" }],
      }),
    ).toEqual({ seeded: false, placed: [] });
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder ?? []).toEqual([]);
  });
});
