/**
 * A project whose saved pools aren't on this Arc (an import brings such ids) is repaired by an agent: `assign_pool` for
 * the project, raised as a card through the real registry and host, approved, on real stores.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../../config/io.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  getPermissionRequest,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, getProject } from "../../projects/store.js";
import { captureEnv } from "../../test-utils/env.js";
import { resolveActivePoolForContext } from "../routing/active-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { runRoutingPoolAction } from "./routing-pools.js";

const ENV = ["HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_DIR"];
const SESSION = "agent:main:aa:repair-chat";

describe("an agent repairs a project whose pools aren't on this Arc", () => {
  let env: ReturnType<typeof captureEnv>;
  let dir = "";
  let projectId = "";

  beforeEach(() => {
    env = captureEnv(ENV);
    dir = mkdtempSync(path.join(tmpdir(), "missing-project-pool-"));
    process.env.HOME = dir;
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_AGENT_DIR = dir;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(dir, "1p.json");
    writeFileSync(
      process.env.PLAYER_ONE_CONFIG_PATH,
      JSON.stringify({ agents: { list: [{ id: "main", default: true, workspace: path.join(dir, "ws-main") }] } }),
    );
    clearConfigCache();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(dir, "1p.db"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    for (const [id, name] of [
      [DEFAULT_ACCOUNT_POOL_ID, "Default Pool"],
      ["market", "Market Pool"],
    ] as const) {
      writeAccountPool({
        id,
        name,
        isDefault: id === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [],
        strategy: { kind: "inherit" },
      });
    }
    projectId = createProject({ name: "Corner Shop", defaultPoolId: "gone", allowedPools: ["gone", "market"] }).id;
    resetPermissionRequestsForTests();
    configurePermissionRequests(
      createPermissionRequestHost({
        appendSystemEntry: vi.fn(async () => ({ ok: true })),
        deliverSystemSessionInput: vi.fn(async () => ({ ok: true })),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      }),
    );
  });

  afterEach(() => {
    resetPermissionRequestsForTests();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    env.restore();
    clearConfigCache();
    rmSync(dir, { recursive: true, force: true });
  });

  type Pools = { poolId?: string | null; allowedPools?: string[] | null };

  const ask = (pools: Pools) =>
    runRoutingPoolAction(
      "assign_pool",
      { scope: "project", projectId, reason: "Its pool isn't on this Arc.", ...pools },
      {
        sessionKey: SESSION,
        agentId: "main",
        operatorDeviceTurn: { sessionKey: SESSION, origin: { origin: "operator", passedOn: false } },
      },
    );

  /** The agent asks, and the operator approves the card. */
  async function askAndApprove(pools: Pools): Promise<void> {
    const asked = await ask(pools);
    expect(asked).toMatchObject({ status: "pending", scope: "project", projectId });
    const id = String(asked.requestId);
    expect(getPermissionRequest(id)?.status).toBe("pending");
    // Asking alone changes nothing.
    expect(getProject(projectId)).toMatchObject({ defaultPoolId: "gone", allowedPools: ["gone", "market"] });
    const answered = await resolvePermissionRequest({
      id,
      decision: "approve",
      resolvedBy: "operator",
      resolvedAsOperator: true,
    });
    expect(answered).toMatchObject({ ok: true });
  }

  const paying = () => {
    const { poolId, exists } = resolveActivePoolForContext({ projectId });
    return { poolId, exists };
  };

  it("takes the missing pool off when the default pool and the allowed pools are set in one go", async () => {
    expect(paying()).toEqual({ poolId: "gone", exists: false });
    await askAndApprove({ poolId: "market", allowedPools: ["market"] });
    expect(getProject(projectId)).toMatchObject({ defaultPoolId: "market", allowedPools: ["market"] });
    expect(paying()).toEqual({ poolId: "market", exists: true });
  });

  it("asks for the default pool too when only the allowed pools are set, with no card and nothing changed", async () => {
    const refused = await ask({ allowedPools: ["market"] });
    expect(refused).toMatchObject({
      status: "error",
      error: "project_pool_missing",
      projectId,
      missingPoolId: "gone",
    });
    expect(String(refused.message)).toContain("Ask again with poolId too");
    expect(listPermissionRequests()).toEqual([]);
    expect(getProject(projectId)).toMatchObject({ defaultPoolId: "gone", allowedPools: ["gone", "market"] });
    expect(paying()).toEqual({ poolId: "gone", exists: false });
  });
});
