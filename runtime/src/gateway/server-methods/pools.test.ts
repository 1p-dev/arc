import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { describePoolPayer } from "../../agents/routing/active-pool.js";
import { setRouteEventSink } from "../../agents/routing/events.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  listAgentPools,
  readAgentPool,
  writeAccountPool,
} from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { registerMachineSignInProvider, unregisterMachineSignInProvider } from "../../canon/machine-sign-in.js";
import { setProviderExtensionInstalledResolver } from "../../canon/provider-extension-installed.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, getProject } from "../../projects/store.js";
import { createApiKey, resolveLiveApiKeyById, revokeApiKey } from "../api-keys-store.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import { poolsHandlers } from "./pools.js";
import type { GatewayClient } from "./types.js";

const mockAuthStore = vi.hoisted(() => ({
  current: {
    version: 1,
    profiles: {
      "anthropic:sub": {
        type: "oauth" as const,
        provider: "anthropic",
        access: "tok",
        refresh: "ref",
        expires: Date.now() + 3_600_000,
      },
      "openai:api": {
        type: "api_key" as const,
        provider: "openai",
        key: "sk-test",
      },
      "google-antigravity:pc-1": {
        type: "machine" as const,
        provider: "google-antigravity",
        nodeId: "pc-1",
        status: "signed-in" as const,
        statusAt: Date.now(),
      },
    },
    operatorDisabled: {
      "openai:api": { at: Date.now() },
    },
  },
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => mockAuthStore.current,
}));

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

async function invoke(
  method: keyof typeof poolsHandlers,
  params: Record<string, unknown> = {},
  client: GatewayClient | null = OPERATOR_CLIENT,
) {
  let result: { ok: boolean; payload?: Record<string, unknown>; error?: { code?: string; message?: string } } = {
    ok: false,
  };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: payload as Record<string, unknown> | undefined,
        error: error as { code?: string; message?: string } | undefined,
      };
    },
    client,
    context: {} as never,
    req: { id: "1", method, params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

describe("pools.* RPC handlers", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "p3-1-pools-rpc-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  });

  afterEach(() => {
    setRouteEventSink(null);
    setProviderExtensionInstalledResolver(undefined);
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "lists Default Pool with accountCount and readyCount excluding machine & disabled accounts",
    async () => {
      const res = await invoke("pools.list");
      expect(res.ok).toBe(true);
      expect(res.payload?.defaultPoolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
      const pools = res.payload?.pools as Array<{
        id: string;
        name: string;
        isDefault: boolean;
        accountCount: number;
        readyCount: number;
        accountOrder: string[];
      }>;
      expect(pools).toHaveLength(1);
      expect(pools[0]).toMatchObject({
        id: "default",
        name: "Default Pool",
        isDefault: true,
        accountCount: 2,
        readyCount: 1,
      });
      expect(pools[0]?.accountOrder).not.toContain("google-antigravity:pc-1");
    },
  );

  it("leaves an account whose extension is not installed out of readyCount but keeps it in accountCount", async () => {
    // The Claude subscription attachment is unmounted: its API-key mode stays, its sign-in mode is gone.
    setProviderExtensionInstalledResolver((provider, credType) =>
      provider === "anthropic" ? credType === undefined || credType === "api_key" : true,
    );
    const res = await invoke("pools.list");
    expect(res.ok).toBe(true);
    const pools = res.payload?.pools as Array<{ accountCount: number; readyCount: number; accountOrder: string[] }>;
    expect(pools[0]?.accountOrder).toContain("anthropic:sub");
    // `openai:api` is switched off by the operator, so the Claude sign-in was the one ready account.
    expect(pools[0]).toMatchObject({ accountCount: 2, readyCount: 0 });

    setProviderExtensionInstalledResolver(() => true);
    const remounted = await invoke("pools.list");
    const remountedPools = remounted.payload?.pools as Array<{ readyCount: number }> | undefined;
    expect(remountedPools?.[0]?.readyCount).toBe(1);
  });

  it("auto-generates Pool #2, Pool #3 names when blank/omitted and persists strategy + disabledKinds", async () => {
    const first = await invoke("pools.create", {
      accountOrder: ["anthropic:sub"],
      disabledKinds: { "image-generation": true },
      strategy: { kind: "auto", models: ["anthropic/claude-opus-5-5"] },
    });
    expect(first.ok).toBe(true);
    expect(first.payload?.pool).toMatchObject({
      id: "pool-2",
      name: "Pool #2",
      isDefault: false,
      accountOrder: ["anthropic:sub"],
      disabledKinds: { "image-generation": true },
      strategy: { kind: "auto", models: ["anthropic/claude-opus-5-5"] },
    });

    const second = await invoke("pools.create", { name: "   " });
    expect(second.ok).toBe(true);
    expect(second.payload?.pool).toMatchObject({
      id: "pool-3",
      name: "Pool #3",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
  });

  it("updates pools (including Default Pool accountOrder) and clears disabledKinds when set to {}", async () => {
    const created = await invoke("pools.create", {
      name: "Studio",
      accountOrder: ["anthropic:sub"],
      disabledKinds: { "pdf-reading": true },
    });
    expect(created.ok).toBe(true);

    const updated = await invoke("pools.update", {
      id: "studio",
      name: "Studio Main",
      accountOrder: ["openai:api", "anthropic:sub"],
      disabledKinds: {},
      strategy: { kind: "profile", profileId: "coding-fast" },
    });
    expect(updated.ok).toBe(true);
    expect(updated.payload?.pool).toMatchObject({
      id: "studio",
      name: "Studio Main",
      accountOrder: ["openai:api", "anthropic:sub"],
      strategy: { kind: "profile", profileId: "coding-fast" },
    });
    expect((updated.payload?.pool as Record<string, unknown> | undefined)?.disabledKinds).toBeUndefined();

    const defaultUpdated = await invoke("pools.update", {
      id: "default",
      accountOrder: ["openai:api", "anthropic:sub"],
    });
    expect(defaultUpdated.ok).toBe(true);
    expect(defaultUpdated.payload?.pool).toMatchObject({
      id: "default",
      isDefault: true,
      accountOrder: ["openai:api", "anthropic:sub"],
    });
  });

  it("supports placement on pools.create, pools.update (set, preserve, clear), and pools.list", async () => {
    const created = await invoke("pools.create", {
      name: "G1",
      accountOrder: ["anthropic:sub"],
      placement: "fill",
    });
    expect(created.ok).toBe(true);
    expect(created.payload?.pool).toMatchObject({ id: "g1", placement: "fill" });

    // pools.list includes placement.
    const listed = await invoke("pools.list");
    expect(listed.ok).toBe(true);
    const g1Row = (listed.payload?.pools as Array<{ id: string; placement?: string }> | undefined)?.find(
      (p) => p.id === "g1",
    );
    expect(g1Row?.placement).toBe("fill");

    // Updating another field preserves placement.
    const renamed = await invoke("pools.update", { id: "g1", name: "G1 Main" });
    expect(renamed.ok).toBe(true);
    expect(renamed.payload?.pool).toMatchObject({ id: "g1", name: "G1 Main", placement: "fill" });

    // Passing placement: null clears back to inherit.
    const cleared = await invoke("pools.update", { id: "g1", placement: null });
    expect(cleared.ok).toBe(true);
    expect((cleared.payload?.pool as Record<string, unknown> | undefined)?.placement).toBeUndefined();

    // Invalid placement is rejected on create and update.
    expect((await invoke("pools.create", { name: "Bad", placement: "random" })).ok).toBe(false);
    expect((await invoke("pools.update", { id: "g1", placement: "random" })).ok).toBe(false);
  });

  it("refuses deleting Default Pool and cleans up agent + project references when deleting a named pool", async () => {
    const refuseDefault = await invoke("pools.delete", { id: "default" });
    expect(refuseDefault.ok).toBe(false);
    expect(refuseDefault.error?.message).toMatch(/cannot be deleted/i);

    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:sub"],
      strategy: { kind: "inherit" },
    });
    const project = createProject({ name: "Client X Work" });
    const projAssign = await invoke("pools.assignProject", {
      projectId: project.id,
      allowedPools: ["default", "client-x"],
      defaultPoolId: "client-x",
    });
    expect(projAssign.ok).toBe(true);
    const agentAssign = await invoke("pools.assignAgent", { agentId: "coder", poolId: "client-x" });
    expect(agentAssign.ok).toBe(true);
    expect(readAgentPool("coder")).toBe("client-x");

    const del = await invoke("pools.delete", { id: "client-x" });
    expect(del.ok).toBe(true);
    expect(listAccountPools().some((p) => p.id === "client-x")).toBe(false);
    expect(readAgentPool("coder")).toBeUndefined();
    const refreshedProject = getProject(project.id);
    expect(refreshedProject?.defaultPoolId).toBeUndefined();
    expect(refreshedProject?.allowedPools).toEqual(["default"]);
  });

  it("validates pools.assignProject and pools.assignAgent inputs and supports clearing", async () => {
    const project = createProject({ name: "Alpha" });
    const badPool = await invoke("pools.assignProject", {
      projectId: project.id,
      allowedPools: ["does-not-exist"],
    });
    expect(badPool.ok).toBe(false);

    const assign = await invoke("pools.assignAgent", { agentId: "helper", poolId: "default" });
    expect(assign.ok).toBe(true);
    expect(readAgentPool("helper")).toBe("default");

    const clear = await invoke("pools.assignAgent", { agentId: "helper", poolId: null });
    expect(clear.ok).toBe(true);
    expect(readAgentPool("helper")).toBeUndefined();
  });

  function seedClientX() {
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:sub"],
      strategy: { kind: "inherit" },
    });
  }

  describe("what the pool chooser reads", () => {
    it("gives every pool the payer summary the cross-payer card uses", async () => {
      seedClientX();

      const res = await invoke("pools.list");

      expect(res.ok).toBe(true);
      const pools = res.payload?.pools as Array<AccountPool & { payerSummary: string }>;
      // Prove the arrangement: both a default and a named pool are listed, so the loop below compares two kinds.
      expect(pools.map((pool) => pool.id)).toEqual(expect.arrayContaining(["default", "client-x"]));
      for (const pool of pools) {
        expect(pool.payerSummary).toBe(describePoolPayer(pool));
      }
      const summaryOf = (id: string) => pools.find((pool) => pool.id === id)?.payerSummary;
      expect(summaryOf("client-x")).toBe("Client X (client-x)");
      expect(summaryOf("default")).toBe("Default Pool (instance default accounts)");
    });

    it("lists every agent's own pool beside the pools", async () => {
      seedClientX();
      expect((await invoke("pools.list")).payload?.agentPools).toEqual({});

      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: "client-x" })).ok).toBe(true);
      expect((await invoke("pools.assignAgent", { agentId: "designer", poolId: "default" })).ok).toBe(true);

      const res = await invoke("pools.list");
      expect(res.payload?.agentPools).toEqual({ coder: "client-x", designer: "default" });
      expect(res.payload?.agentPools).toEqual(listAgentPools());

      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: null })).ok).toBe(true);
      expect((await invoke("pools.list")).payload?.agentPools).toEqual({ designer: "default" });
    });
  });

  describe("the routing event after an assignment", () => {
    function captureRouteEvents(): string[] {
      const types: string[] = [];
      setRouteEventSink((event) => {
        types.push(event.type);
      });
      return types;
    }

    it("is sent once after pools.assignAgent sets an agent's pool, and once after it clears it", async () => {
      seedClientX();
      const events = captureRouteEvents();

      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: "client-x" })).ok).toBe(true);
      expect(events).toEqual(["route.table_updated"]);

      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: null })).ok).toBe(true);
      expect(events).toEqual(["route.table_updated", "route.table_updated"]);
    });

    it("is not sent when pools.assignAgent is refused", async () => {
      const events = captureRouteEvents();

      expect((await invoke("pools.assignAgent", { agentId: "  ", poolId: "default" })).ok).toBe(false);
      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: "does-not-exist" })).ok).toBe(false);
      expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: "not a pool id!" })).ok).toBe(false);

      expect(events).toEqual([]);
      expect(readAgentPool("coder")).toBeUndefined();
    });

    it("is sent once after pools.assignProject writes a project's pools", async () => {
      seedClientX();
      const project = createProject({ name: "Client X Work" });
      const events = captureRouteEvents();

      const res = await invoke("pools.assignProject", {
        projectId: project.id,
        allowedPools: ["default", "client-x"],
        defaultPoolId: "client-x",
      });

      expect(res.ok).toBe(true);
      expect(getProject(project.id)?.defaultPoolId).toBe("client-x");
      expect(events).toEqual(["route.table_updated"]);
    });

    it("is not sent when pools.assignProject is refused", async () => {
      const project = createProject({ name: "Alpha" });
      const events = captureRouteEvents();

      const unknownPool = await invoke("pools.assignProject", { projectId: project.id, allowedPools: ["nope"] });
      const unknownProject = await invoke("pools.assignProject", { projectId: "no-such-project", defaultPoolId: null });
      const noProject = await invoke("pools.assignProject", {});

      expect([unknownPool.ok, unknownProject.ok, noProject.ok]).toEqual([false, false, false]);
      expect(events).toEqual([]);
    });
  });

  describe("API key pool bindings in pools.list and pools.delete", () => {
    it("reports live bound apiKeyCount per pool in pools.list and leaves api_keys.pool_id intact on pools.delete", async () => {
      seedClientX();
      const liveA = createApiKey({ name: "client-x key A", poolId: "client-x" });
      createApiKey({ name: "client-x key B", poolId: "client-x" });
      const revoked = createApiKey({ name: "client-x revoked", poolId: "client-x" });
      revokeApiKey(revoked.record.id);
      createApiKey({ name: "default key", poolId: "default" });
      createApiKey({ name: "unbound key" });

      const listed = await invoke("pools.list");
      expect(listed.ok).toBe(true);
      const pools = listed.payload?.pools as Array<{ id: string; apiKeyCount: number }>;
      expect(pools.find((pool) => pool.id === "client-x")?.apiKeyCount).toBe(2);
      expect(pools.find((pool) => pool.id === "default")?.apiKeyCount).toBe(1);

      // Deleting the pool must NOT clear `api_keys.pool_id` (keys stay bound so they fail closed).
      const deleted = await invoke("pools.delete", { id: "client-x", moveOrphansTo: "default" });
      expect(deleted.ok).toBe(true);
      expect(resolveLiveApiKeyById(liveA.record.id)?.poolId).toBe("client-x");
    });
  });

  describe("harnessSignInRefs and allowedHarnesses on pools.*", () => {
    it("round-trips harnessSignInRefs and allowedHarnesses on create/update/list, keeping sign-ins out of accountOrder", async () => {
      const refA = "google-antigravity:pc-1";
      const refMissing = "google-antigravity:pc-removed~agy2";

      const created = await invoke("pools.create", {
        name: "Local Co",
        accountOrder: ["anthropic:sub", refA],
        harnessSignInRefs: [refA, refMissing],
        allowedHarnesses: ["arc", "antigravity"],
      });
      expect(created.ok).toBe(true);
      expect(created.payload?.pool).toMatchObject({
        id: "local-co",
        accountOrder: ["anthropic:sub"],
        harnessSignInRefs: [refA, refMissing],
        allowedHarnesses: ["arc", "antigravity"],
      });

      const listed = await invoke("pools.list");
      expect(listed.ok).toBe(true);
      const pools = listed.payload?.pools as Array<{
        id: string;
        accountOrder: string[];
        accountCount: number;
        harnessSignInRefs?: string[];
        allowedHarnesses?: string[];
        harnessSignIns?: Array<{
          profileId: string;
          provider: string;
          nodeId: string;
          home?: string;
          available: boolean;
          status: string;
          reason?: string;
        }>;
      }>;
      const localCo = pools.find((p) => p.id === "local-co");
      expect(localCo?.accountOrder).toEqual(["anthropic:sub"]);
      expect(localCo?.accountCount).toBe(1);
      expect(localCo?.harnessSignInRefs).toEqual([refA, refMissing]);
      expect(localCo?.allowedHarnesses).toEqual(["arc", "antigravity"]);
      expect(localCo).toMatchObject({
        allowedHarnessesPolicy: { mode: "restricted", harnesses: ["arc", "antigravity"] },
      });
      const defaultRow = pools.find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID);
      expect(defaultRow).toMatchObject({
        allowedHarnessesPolicy: { mode: "all-compatible" },
      });
      expect(defaultRow).not.toHaveProperty("allowedHarnesses");
      // Existing sign-in resolves as available; missing sign-in stays stored and reads as unavailable (never dropped or hiding pool).
      // Carries only id, provider, computer (nodeId), home, status, and available — no profile contents or tokens.
      expect(localCo?.harnessSignIns).toEqual([
        {
          profileId: refA,
          provider: "google-antigravity",
          nodeId: "pc-1",
          status: "signed-in",
          available: true,
        },
        {
          profileId: refMissing,
          provider: "google-antigravity",
          nodeId: "pc-removed",
          home: "agy2",
          status: "unavailable",
          available: false,
        },
      ]);

      // Updating unrelated fields without passing harnessSignInRefs or allowedHarnesses leaves both untouched (older UI compatibility).
      const renamed = await invoke("pools.update", { id: "local-co", name: "Local Co Renamed" });
      expect(renamed.ok).toBe(true);
      expect(renamed.payload?.pool).toMatchObject({
        name: "Local Co Renamed",
        harnessSignInRefs: [refA, refMissing],
        allowedHarnesses: ["arc", "antigravity"],
      });

      // A second pool can reference the same sign-in without duplicating credentials or accountOrder entries.
      const second = await invoke("pools.create", {
        name: "Second Co",
        harnessSignInRefs: [refA],
      });
      expect(second.ok).toBe(true);

      // Deleting another pool with moveOrphansTo: "default" keeps Default Pool's harnessSignInRefs and allowedHarnesses intact.
      const defaultUpdated = await invoke("pools.update", {
        id: DEFAULT_ACCOUNT_POOL_ID,
        harnessSignInRefs: [refA],
        allowedHarnesses: ["arc", "claude"],
      });
      expect(defaultUpdated.ok).toBe(true);
      const orphanPool = await invoke("pools.create", {
        name: "Orphan Source",
        accountOrder: ["openai:api"],
      });
      expect(orphanPool.ok).toBe(true);
      const deletedOrphanPool = await invoke("pools.delete", {
        id: "orphan-source",
        moveOrphansTo: DEFAULT_ACCOUNT_POOL_ID,
      });
      expect(deletedOrphanPool.ok).toBe(true);
      expect(listAccountPools().find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
        harnessSignInRefs: [refA],
        allowedHarnesses: ["arc", "claude"],
      });

      // Removing a reference or deleting a pool never disconnects the computer and never triggers pool_remove_last_pool.
      const cleared = await invoke("pools.update", {
        id: "local-co",
        harnessSignInRefs: [],
        allowedHarnesses: null,
      });
      expect(cleared.ok).toBe(true);
      expect(cleared.payload?.pool).not.toHaveProperty("harnessSignInRefs");
      expect(cleared.payload?.pool).not.toHaveProperty("allowedHarnesses");

      const deletedSecond = await invoke("pools.delete", { id: "second-co" });
      expect(deletedSecond.ok).toBe(true);
      expect(mockAuthStore.current.profiles[refA]).toMatchObject({ type: "machine", status: "signed-in" });
    });

    it("refuses invalid harnessSignInRefs, empty or unknown allowedHarnesses, and non-owner writes", async () => {
      const refA = "google-antigravity:pc-1";
      const badRefs = await invoke("pools.create", {
        name: "Bad Refs",
        harnessSignInRefs: ["anthropic:sub"],
      });
      expect(badRefs.ok).toBe(false);

      const badVia = await invoke("pools.create", {
        name: "Bad Via",
        harnessSignInRefs: ["google-antigravity:via:cliproxy:a1"],
      });
      expect(badVia.ok).toBe(false);

      const badEmptyAllowed = await invoke("pools.create", {
        name: "Empty Allowed",
        allowedHarnesses: [],
      });
      expect(badEmptyAllowed.ok).toBe(false);
      expect(badEmptyAllowed.error?.message).toContain("empty");

      const badUnknownAllowed = await invoke("pools.create", {
        name: "Unknown Allowed",
        allowedHarnesses: ["arc", "nonexistent"],
      });
      expect(badUnknownAllowed.ok).toBe(false);

      const nonOwner = {
        connect: {
          role: "operator",
          scopes: ["operator.write"],
          client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Non-admin" },
        },
      } as unknown as GatewayClient;
      const refusedCreate = await invoke(
        "pools.create",
        { name: "Blocked", harnessSignInRefs: [refA], allowedHarnesses: ["arc"] },
        nonOwner,
      );
      expect(refusedCreate.ok).toBe(false);
      const refusedUpdate = await invoke(
        "pools.update",
        { id: DEFAULT_ACCOUNT_POOL_ID, harnessSignInRefs: [refA], allowedHarnesses: ["arc"] },
        nonOwner,
      );
      expect(refusedUpdate.ok).toBe(false);
    });

    it("surfaces corrupt stored allowed_harnesses_json fail-closed, preserves it byte-for-byte on unrelated updates, and repairs only on explicit write", async () => {
      const dbPath = join(stateDir, "routing.db");
      setRoutingDbPathForTests(dbPath);
      try {
        const created = await invoke("pools.create", { name: "Corrupt", accountOrder: ["anthropic:sub"] });
        expect(created.ok).toBe(true);
        closeRoutingStore();

        const rawCorrupt = "{not-valid-json";
        const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
        const { DatabaseSync } = requireNodeSqlite();
        const db = new DatabaseSync(dbPath);
        db.prepare(`UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'corrupt'`).run(rawCorrupt);
        db.close();

        const listed = await invoke("pools.list");
        expect(listed.ok).toBe(true);
        const corrupt = (listed.payload?.pools as Array<Record<string, unknown>> | undefined)?.find(
          (p) => p.id === "corrupt",
        );
        expect(corrupt).toMatchObject({
          id: "corrupt",
          allowedHarnessesPolicy: {
            mode: "invalid",
            reason: expect.stringContaining("unreadable"),
          },
          allowedHarnessesError: expect.stringContaining("unreadable"),
        });
        expect(corrupt).not.toHaveProperty("allowedHarnesses");

        // Unrelated account/name update succeeds and leaves raw stored allowed_harnesses_json byte-for-byte unchanged.
        const unrelatedUpdate = await invoke("pools.update", {
          id: "corrupt",
          name: "Corrupt Renamed",
          accountOrder: ["anthropic:sub", "openai:api"],
        });
        expect(unrelatedUpdate.ok).toBe(true);
        expect(unrelatedUpdate.payload?.pool).toMatchObject({
          name: "Corrupt Renamed",
          accountOrder: ["anthropic:sub", "openai:api"],
          allowedHarnesses: [],
          allowedHarnessesError: expect.stringContaining("unreadable"),
        });
        closeRoutingStore();
        const checkDb = new DatabaseSync(dbPath);
        const rawRow = checkDb
          .prepare(`SELECT allowed_harnesses_json FROM account_pools WHERE id = 'corrupt'`)
          .get() as {
          allowed_harnesses_json: string | null;
        };
        checkDb.close();
        expect(rawRow.allowed_harnesses_json).toBe(rawCorrupt);

        // Explicit reset to null (or a valid list) repairs cleanly.
        const repaired = await invoke("pools.update", { id: "corrupt", name: "Repaired", allowedHarnesses: null });
        expect(repaired.ok).toBe(true);
        expect(repaired.payload?.pool).not.toHaveProperty("allowedHarnesses");
        expect(repaired.payload?.pool).not.toHaveProperty("allowedHarnessesError");
      } finally {
        setRoutingDbPathForTests(null);
      }
    });

    it("allows re-saving a pool as shown when a stored ref belongs to an unloaded provider, returns INVALID_REQUEST on bad changes, and marks unloaded or routed refs unavailable in pools.list", async () => {
      const extProvider = "unloaded-cli-ext";
      const extRef = `${extProvider}:pc-ext-1`;
      const routedId = "google-antigravity:pc-routed";
      registerMachineSignInProvider(extProvider);
      try {
        const created = await invoke("pools.create", {
          name: "Ext Pool",
          accountOrder: ["anthropic:sub"],
          harnessSignInRefs: [extRef, routedId],
        });
        expect(created.ok).toBe(true);
      } finally {
        unregisterMachineSignInProvider(extProvider);
      }

      // Even if auth-profiles still carries a machine entry for the unloaded provider or a routed api_key for routedId,
      // pools.list resolves both via resolveMachineSignInRef as unavailable.
      const prevProfiles = mockAuthStore.current.profiles;
      mockAuthStore.current.profiles = {
        ...prevProfiles,
        [extRef]: {
          type: "machine" as const,
          provider: extProvider,
          nodeId: "pc-ext-1",
          status: "signed-in" as const,
          statusAt: Date.now(),
        },
        [routedId]: {
          type: "api_key" as const,
          provider: "google-antigravity",
          key: "sk-inert", // secret-scan-ok -- inert test fixture
        },
      } as typeof prevProfiles;
      try {
        const listed = await invoke("pools.list");
        expect(listed.ok).toBe(true);
        const extPool = (
          listed.payload?.pools as Array<{
            id: string;
            harnessSignIns?: Array<{ profileId: string; status: string; available: boolean }>;
          }>
        )?.find((p) => p.id === "ext-pool");
        expect(extPool?.harnessSignIns).toEqual([
          expect.objectContaining({ profileId: extRef, status: "unavailable", available: false }),
          expect.objectContaining({ profileId: routedId, status: "unavailable", available: false }),
        ]);

        // Re-saving the pool as shown (same harnessSignInRefs including the unloaded provider) must succeed.
        const resaved = await invoke("pools.update", {
          id: "ext-pool",
          name: "Ext Pool Renamed",
          harnessSignInRefs: [extRef, routedId],
        });
        expect(resaved.ok).toBe(true);
        expect(resaved.payload?.pool).toMatchObject({
          name: "Ext Pool Renamed",
          harnessSignInRefs: [extRef, routedId],
        });

        // Changing harnessSignInRefs to a different unloaded ref fails with INVALID_REQUEST (from writeAccountPool).
        const badChange = await invoke("pools.update", {
          id: "ext-pool",
          harnessSignInRefs: [`${extProvider}:pc-ext-2`],
        });
        expect(badChange.ok).toBe(false);
        expect(badChange.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(badChange.error?.message).toContain("invalid_account_pool_harness_sign_in_refs");

        // Changing allowedHarnesses to an invalid list also fails with INVALID_REQUEST.
        const badAllowed = await invoke("pools.update", {
          id: "ext-pool",
          allowedHarnesses: ["bogus-harness"],
        });
        expect(badAllowed.ok).toBe(false);
        expect(badAllowed.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(badAllowed.error?.message).toContain("invalid_account_pool_allowed_harnesses");
      } finally {
        mockAuthStore.current.profiles = prevProfiles;
      }
    });

    it("redacts sign-in references, details, and raw read errors for software callers while keeping the operator answer unchanged", async () => {
      const dbPath = join(stateDir, "routing.db");
      setRoutingDbPathForTests(dbPath);
      const softwareClient = {
        connect: {
          role: "operator",
          scopes: ["operator.read"],
          client: { id: "player-one-software", mode: "software", platform: "software" },
        },
        internal: {
          platformCaller: {
            actor: "software-app-1",
            tier: "use",
            expiresAtMs: Date.now() + 60_000,
          },
        },
      } as unknown as GatewayClient;

      try {
        const refA = "google-antigravity:pc-1";
        const refB = "google-antigravity:pc-secret~home-alpha";
        const refPriv = "google-antigravity:pc-priv~home-beta";

        expect(
          (
            await invoke("pools.create", {
              name: "Two Sign-Ins",
              accountOrder: ["anthropic:sub"],
              harnessSignInRefs: [refA, refB],
            })
          ).ok,
        ).toBe(true);

        expect(
          (
            await invoke("pools.create", {
              name: "Damaged Sign-Ins",
              accountOrder: ["openai:api"],
            })
          ).ok,
        ).toBe(true);

        expect(
          (
            await invoke("pools.create", {
              name: "Unreadable Json",
              accountOrder: ["openai:api"],
            })
          ).ok,
        ).toBe(true);

        closeRoutingStore();
        const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
        const { DatabaseSync } = requireNodeSqlite();
        const db = new DatabaseSync(dbPath);
        db.prepare(
          `UPDATE account_pools
           SET harness_sign_in_refs_json = ?, allowed_harnesses_json = ?
           WHERE id = 'damaged-sign-ins'`,
        ).run(JSON.stringify([refPriv, "corrupt-node-raw~secret-home"]), JSON.stringify(["secret-unknown-harness"]));
        db.prepare(
          `UPDATE account_pools
           SET harness_sign_in_refs_json = ?
           WHERE id = 'unreadable-json'`,
        ).run("{raw-corrupt-json-blob");
        db.close();

        const operatorRes = await invoke("pools.list", {}, OPERATOR_CLIENT);
        expect(operatorRes.ok).toBe(true);
        const operatorPools = operatorRes.payload?.pools as Array<Record<string, unknown>>;
        const opTwo = operatorPools.find((p) => p.id === "two-sign-ins");
        const opDamaged = operatorPools.find((p) => p.id === "damaged-sign-ins");
        const opUnreadable = operatorPools.find((p) => p.id === "unreadable-json");
        expect(opTwo).toEqual({
          id: "two-sign-ins",
          name: "Two Sign-Ins",
          isDefault: false,
          accountOrder: ["anthropic:sub"],
          strategy: { kind: "inherit" },
          harnessSignInRefs: [refA, refB],
          allowedHarnessesPolicy: { mode: "all-compatible" },
          accountCount: 1,
          readyCount: 1,
          apiKeyCount: 0,
          payerSummary: "Two Sign-Ins (two-sign-ins)",
          harnessSignIns: [
            {
              profileId: refA,
              provider: "google-antigravity",
              nodeId: "pc-1",
              status: "signed-in",
              available: true,
            },
            {
              profileId: refB,
              provider: "google-antigravity",
              nodeId: "pc-secret",
              home: "home-alpha",
              status: "unavailable",
              available: false,
            },
          ],
        });
        expect(opDamaged).toMatchObject({
          id: "damaged-sign-ins",
          harnessSignInRefs: [refPriv],
          harnessSignInRefsError: expect.stringContaining("corrupt-node-raw~secret-home"),
          allowedHarnessesError: expect.stringContaining("secret-unknown-harness"),
        });
        expect(opUnreadable).toMatchObject({
          id: "unreadable-json",
          harnessSignInRefsError: expect.stringContaining("{raw-corrupt-json-blob"),
        });

        const softwareRes = await invoke("pools.list", {}, softwareClient);
        expect(softwareRes.ok).toBe(true);
        const serialized = JSON.stringify(softwareRes.payload);
        for (const forbidden of [
          refA,
          refB,
          refPriv,
          "pc-1",
          "pc-secret",
          "pc-priv",
          "home-alpha",
          "home-beta",
          "corrupt-node-raw",
          "secret-home",
          "secret-unknown-harness",
          "raw-corrupt-json-blob",
        ]) {
          expect(serialized).not.toContain(forbidden);
        }

        const softwarePools = softwareRes.payload?.pools as Array<Record<string, unknown>>;
        const swDefault = softwarePools.find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID);
        const swTwo = softwarePools.find((p) => p.id === "two-sign-ins");
        const swDamaged = softwarePools.find((p) => p.id === "damaged-sign-ins");
        const swUnreadable = softwarePools.find((p) => p.id === "unreadable-json");

        expect(swDefault).toMatchObject({
          id: DEFAULT_ACCOUNT_POOL_ID,
          harnessSignInCount: 0,
          harnessSignInStatus: "none",
        });
        expect(swTwo).toMatchObject({
          id: "two-sign-ins",
          harnessSignInCount: 2,
          harnessSignInStatus: "partial",
        });
        expect(swTwo).not.toHaveProperty("harnessSignInRefs");
        expect(swTwo).not.toHaveProperty("harnessSignIns");
        expect(swTwo).not.toHaveProperty("harnessSignInRefsError");

        expect(swDamaged).toMatchObject({
          id: "damaged-sign-ins",
          harnessSignInCount: 1,
          harnessSignInStatus: "invalid",
          allowedHarnessesPolicy: {
            mode: "invalid",
            reason: "Stored allowed harnesses policy is invalid.",
          },
          allowedHarnessesError: "Stored allowed harnesses policy is invalid.",
        });
        expect(swDamaged).not.toHaveProperty("harnessSignInRefs");
        expect(swDamaged).not.toHaveProperty("harnessSignIns");
        expect(swDamaged).not.toHaveProperty("harnessSignInRefsError");

        expect(swUnreadable).toMatchObject({
          id: "unreadable-json",
          harnessSignInCount: 0,
          harnessSignInStatus: "invalid",
        });
        expect(swUnreadable).not.toHaveProperty("harnessSignInRefs");
        expect(swUnreadable).not.toHaveProperty("harnessSignIns");
        expect(swUnreadable).not.toHaveProperty("harnessSignInRefsError");
      } finally {
        setRoutingDbPathForTests(null);
      }
    });

    it("repairs a damaged harnessSignInRefs list on pools.update when resending its readable entries, and refuses [] on damaged allowedHarnesses", async () => {
      const dbPath = join(stateDir, "routing.db");
      setRoutingDbPathForTests(dbPath);
      try {
        const refA = "google-antigravity:pc-1";
        expect((await invoke("pools.create", { name: "Repair Pool", accountOrder: ["anthropic:sub"] })).ok).toBe(true);
        closeRoutingStore();

        const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
        const { DatabaseSync } = requireNodeSqlite();
        const db = new DatabaseSync(dbPath);
        db.prepare(
          `UPDATE account_pools SET harness_sign_in_refs_json = ?, allowed_harnesses_json = ? WHERE id = 'repair-pool'`,
        ).run(JSON.stringify([refA, "corrupt-entry"]), JSON.stringify(["arc", "bogus-harness"]));
        db.close();

        // Resending [] for damaged allowedHarnesses must return INVALID_REQUEST rather than silently keeping the corrupt column.
        const badEmptyRepair = await invoke("pools.update", { id: "repair-pool", allowedHarnesses: [] });
        expect(badEmptyRepair.ok).toBe(false);
        expect(badEmptyRepair.error?.code).toBe(ErrorCodes.INVALID_REQUEST);

        // Resending the readable part of damaged harnessSignInRefs repairs the column and clears harnessSignInRefsError.
        const repaired = await invoke("pools.update", {
          id: "repair-pool",
          harnessSignInRefs: [refA],
        });
        expect(repaired.ok).toBe(true);
        expect(repaired.payload?.pool).toMatchObject({
          id: "repair-pool",
          harnessSignInRefs: [refA],
        });
        expect(repaired.payload?.pool).not.toHaveProperty("harnessSignInRefsError");
        // Omitted allowedHarnesses remained untouched.
        expect(repaired.payload?.pool).toMatchObject({
          allowedHarnessesError: expect.stringContaining("bogus-harness"),
        });
      } finally {
        setRoutingDbPathForTests(null);
      }
    });
  });
});
