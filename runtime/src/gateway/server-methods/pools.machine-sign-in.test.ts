/**
 * T-1214: Machine sign-ins (`type: "machine"`) belong to their machine, not to any account pool.
 *
 * Uses only pre-existing runtime exports against real `auth-profiles.json`, `routing.db`, and `1p.db` so that
 * reverting the source changes makes every behavioral test here fail cleanly on its assertion (non-vacuous red at base).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { readOwnSignInAccountFacts } from "../../acp/control-plane/harness-endpoint.runtime.js";
import { reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { readPoolMembershipMarker, writeAccountAddTarget } from "../../agents/routing/pool-membership.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { GOOGLE_ANTIGRAVITY_PROVIDER, machineSignInProfileId } from "../../canon/machine-sign-in.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { poolsHandlers } from "./pools.js";
import type { GatewayClient } from "./types.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

const NODE_WIN = "node-win-01";
const NODE_WSL = "node-wsl-01";
const MACHINE_WIN = "workstation-win";
const MACHINE_WSL = "workstation-wsl";
const AGY_LOCAL_ID = machineSignInProfileId(NODE_WIN, GOOGLE_ANTIGRAVITY_PROVIDER);
const AGY_PC_ID = machineSignInProfileId(NODE_WSL, GOOGLE_ANTIGRAVITY_PROVIDER);

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

type RpcResult = {
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
};

async function invoke(method: keyof typeof poolsHandlers, params: Record<string, unknown> = {}): Promise<RpcResult> {
  let result: RpcResult = { ok: false };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: payload as Record<string, unknown> | undefined,
        error: error as RpcResult["error"],
      };
    },
    client: OPERATOR_CLIENT,
    context: {} as never,
    req: { id: "1", method, params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

describe("machine sign-ins belong to their machine, not an account pool (T-1214)", () => {
  let stateDir = "";
  let agentDir = "";
  const saved: Record<string, string | undefined> = {};

  function writeProfiles(profiles: Record<string, unknown>) {
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
  }

  async function seedSidekickMachines() {
    const now = Date.now();
    const provenance = { createdBy: "test", createdAt: now, updatedBy: "test", updatedAt: now };
    await changeMachine(MACHINE_WIN, () => ({
      write: { name: MACHINE_WIN, kind: "sidekick", nodeId: NODE_WIN, setup: [], notes: "", provenance },
      result: undefined,
    }));
    await changeMachine(MACHINE_WSL, () => ({
      write: { name: MACHINE_WSL, kind: "sidekick", nodeId: NODE_WSL, setup: [], notes: "", provenance },
      result: undefined,
    }));
  }

  beforeEach(async () => {
    for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
      saved[key] = process.env[key];
    }
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1214-machine-pools-"));
    agentDir = path.join(stateDir, "agents", "default", "agent");
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    await seedSidekickMachines();
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it("removes a machine sign-in from its last pool without disconnecting it, and both agy-local and agy-pc still resolve", async () => {
    const now = Date.now();
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
      [AGY_PC_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WSL,
        status: "signed-in",
        statusAt: now,
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", AGY_LOCAL_ID, AGY_PC_ID],
      strategy: { kind: "inherit" },
    });

    // Removing agy-local's machine sign-in from its only pool must succeed (at base it refused with pool_remove_last_pool).
    const removeLocal = await invoke("pools.removeAccount", {
      profileId: AGY_LOCAL_ID,
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    expect(removeLocal).toMatchObject({ ok: true, payload: { removedFrom: [DEFAULT_ACCOUNT_POOL_ID] } });

    const removePc = await invoke("pools.removeAccount", {
      profileId: AGY_PC_ID,
      poolId: DEFAULT_ACCOUNT_POOL_ID,
    });
    expect(removePc).toMatchObject({ ok: true, payload: { removedFrom: [DEFAULT_ACCOUNT_POOL_ID] } });

    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);

    // Credentials remain connected in auth-profiles.json and resolve for both agy-local and agy-pc.
    const store = loadAuthProfileStore();
    expect(store.profiles[AGY_LOCAL_ID]).toMatchObject({ type: "machine", nodeId: NODE_WIN, status: "signed-in" });
    expect(store.profiles[AGY_PC_ID]).toMatchObject({ type: "machine", nodeId: NODE_WSL, status: "signed-in" });

    const localFacts = await readOwnSignInAccountFacts({ harness: "antigravity", machine: MACHINE_WIN, now });
    expect(localFacts).toMatchObject({
      profileId: AGY_LOCAL_ID,
      computerName: MACHINE_WIN,
      account: { status: "signed-in", parked: false, removed: false },
    });

    const pcFacts = await readOwnSignInAccountFacts({ harness: "antigravity", machine: MACHINE_WSL, now });
    expect(pcFacts).toMatchObject({
      profileId: AGY_PC_ID,
      computerName: MACHINE_WSL,
      account: { status: "signed-in", parked: false, removed: false },
    });
  });

  it("omits machine sign-ins from pools.list accountOrder and accountCount even before clean-up runs", async () => {
    const now = Date.now();
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", AGY_LOCAL_ID],
      strategy: { kind: "inherit" },
    });

    const listed = await invoke("pools.list");
    expect(listed.ok).toBe(true);
    const pools = listed.payload?.pools as Array<{ id: string; accountOrder: string[]; accountCount: number }>;
    const def = pools.find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID);
    expect(def?.accountOrder).toEqual(["anthropic:a"]);
    expect(def?.accountCount).toBe(1);
  });

  it("one-time clean-up strips pre-existing machine rows from every pool without disconnecting them, and new machine sign-ins join no pool", async () => {
    const now = Date.now();
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", AGY_LOCAL_ID],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:g1", AGY_LOCAL_ID],
      strategy: { kind: "inherit" },
    });

    // First reconcile seeds membership marker and runs one-time machine clean-up.
    reconcileAccountPoolMembership({ stateDir });
    expect(readPoolMembershipMarker()).toBeDefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1"]);
    expect(loadAuthProfileStore().profiles[AGY_LOCAL_ID]).toMatchObject({ type: "machine", status: "signed-in" });

    // Post-seed placement branch: set an add target on G1, then add a new machine sign-in AND a new ordinary account.
    // The machine sign-in joins no pool and does not consume G1's add target; the ordinary account takes G1.
    writeAccountAddTarget("g1", now);
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      "anthropic:g1": { type: "api_key", provider: "anthropic", key: "test-g1" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
      [AGY_PC_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WSL,
        status: "signed-in",
        statusAt: now,
      },
      "openai:new": { type: "api_key", provider: "openai", key: "test-oai" }, // secret-scan-ok -- inert test fixture
    });
    reconcileAccountPoolMembership({ stateDir });

    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:g1", "openai:new"]);
    const pcFacts = await readOwnSignInAccountFacts({ harness: "antigravity", machine: MACHINE_WSL, now });
    expect(pcFacts?.account).toMatchObject({ status: "signed-in", parked: false, removed: false });
  });

  it("exempts machine rows from pools.delete/update orphan refusals and refuses storing machine rows on create/update", async () => {
    const now = Date.now();
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "machine-only",
      name: "Machine Only",
      isDefault: false,
      accountOrder: [AGY_LOCAL_ID],
      strategy: { kind: "inherit" },
    });

    const del = await invoke("pools.delete", { id: "machine-only" });
    expect(del.ok).toBe(true);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);

    const created = await invoke("pools.create", {
      name: "Studio",
      accountOrder: ["anthropic:a", AGY_LOCAL_ID],
    });
    expect(created.ok).toBe(true);
    expect(readAccountPool("studio")?.accountOrder).toEqual(["anthropic:a"]);

    const updated = await invoke("pools.update", {
      id: "studio",
      accountOrder: ["anthropic:a", AGY_LOCAL_ID],
    });
    expect(updated.ok).toBe(true);
    expect(readAccountPool("studio")?.accountOrder).toEqual(["anthropic:a"]);
  });

  it("keeps one-time machine clean-up and account membership unchanged while preserving explicit harnessSignInRefs", async () => {
    const now = Date.now();
    writeProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok -- inert test fixture
      [AGY_LOCAL_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WIN,
        status: "signed-in",
        statusAt: now,
      },
      [AGY_PC_ID]: {
        type: "machine",
        provider: GOOGLE_ANTIGRAVITY_PROVIDER,
        nodeId: NODE_WSL,
        status: "signed-in",
        statusAt: now,
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", AGY_LOCAL_ID],
      harnessSignInRefs: [AGY_PC_ID],
      strategy: { kind: "inherit" },
    });

    // One-time clean-up removes machine rows from accountOrder without touching harnessSignInRefs or disconnecting anything.
    reconcileAccountPoolMembership({ stateDir });
    const afterCleanup = readAccountPool(DEFAULT_ACCOUNT_POOL_ID);
    expect(afterCleanup?.accountOrder).toEqual(["anthropic:a"]);
    expect(afterCleanup?.harnessSignInRefs).toEqual([AGY_PC_ID]);

    // Removing the explicit harnessSignInRef never disconnects the machine sign-in in auth-profiles.json.
    const cleared = await invoke("pools.update", {
      id: DEFAULT_ACCOUNT_POOL_ID,
      harnessSignInRefs: null,
    });
    expect(cleared.ok).toBe(true);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.harnessSignInRefs).toBeUndefined();
    expect(loadAuthProfileStore().profiles[AGY_PC_ID]).toMatchObject({ type: "machine", status: "signed-in" });
    expect(loadAuthProfileStore().profiles[AGY_LOCAL_ID]).toMatchObject({ type: "machine", status: "signed-in" });
  });
});
