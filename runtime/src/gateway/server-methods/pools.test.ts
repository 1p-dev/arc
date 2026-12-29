import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { closeProvidersStore, setProviderEnabled, upsertProvider } from "../../agents/providers/store.js";
import {
  registerVirtualAccountAdapter,
  unregisterVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { describePoolPayer } from "../../agents/routing/active-pool.js";
import { setRouteEventSink } from "../../agents/routing/events.js";
import { applyPoolAssignRequest } from "../../agents/routing/pool-assign-request.js";
import { isRoutingStorePoolsLost } from "../../agents/routing/pool-fence-seen.js";
import {
  type AccountPool,
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  listAgentPools,
  readAccountPool,
  readAccountPoolWithRevision,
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
import { POOL_CONFLICT, poolsHandlers } from "./pools.js";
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
  let result: {
    ok: boolean;
    payload?: Record<string, unknown>;
    error?: { code?: string; message?: string; details?: Record<string, unknown> };
  } = {
    ok: false,
  };
  await poolsHandlers[method]?.({
    params,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: payload as Record<string, unknown> | undefined,
        error: error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined,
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
    closeProvidersStore();
    closeRoutingStore();
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
  });

  afterEach(() => {
    setRouteEventSink(null);
    setProviderExtensionInstalledResolver(undefined);
    closeProvidersStore();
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

  it("leaves accounts of a switched-off provider or router out of readyCount while keeping accountCount", async () => {
    const prevProfiles = mockAuthStore.current.profiles;
    mockAuthStore.current.profiles = {
      ...prevProfiles,
      "openai-codex:via:cliproxy:a1": {
        type: "api_key" as const,
        provider: "openai-codex",
        key: "inert-router-key",
        accountKind: "subscription" as const,
        display: { status: "active" as const },
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "ref-a1",
          label: "CLIProxyAPI",
        },
      },
      "cliproxy:default": {
        type: "api_key" as const,
        provider: "cliproxy",
        key: "inert-conn-key",
      },
    } as unknown as typeof prevProfiles;
    setProviderExtensionInstalledResolver(() => true);
    registerVirtualAccountAdapter({ id: "cliproxy", label: "CLIProxyAPI" } as never);
    try {
      const rowsOf = (res: Awaited<ReturnType<typeof invoke>>) =>
        (res.payload?.pools ?? []) as Array<{ id: string; accountCount: number; readyCount: number }>;

      const created = await invoke("pools.create", {
        name: "Codex Pool",
        accountOrder: ["anthropic:sub", "openai-codex:via:cliproxy:a1"],
      });
      expect(created.ok).toBe(true);
      expect((created.payload?.pool as { readyCount?: number } | undefined)?.readyCount).toBe(2);

      // Switching off anthropic drops only anthropic:sub from readyCount.
      upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
      const anthropicOff = await invoke("pools.list");
      const poolAfterAnthropicOff = rowsOf(anthropicOff).find((p) => p.id === "codex-pool");
      expect(poolAfterAnthropicOff).toMatchObject({ accountCount: 2, readyCount: 1 });

      // Switching off the router drops the virtual account behind it too.
      upsertProvider({ id: "cliproxy", type: "cliproxy", enabled: false, discovery: false }, "operator");
      const routerOff = await invoke("pools.list");
      const poolAfterRouterOff = rowsOf(routerOff).find((p) => p.id === "codex-pool");
      expect(poolAfterRouterOff).toMatchObject({ accountCount: 2, readyCount: 0 });

      // Switching both back on restores readyCount to 2.
      setProviderEnabled("anthropic", true, "operator");
      setProviderEnabled("cliproxy", true, "operator");
      const backOn = await invoke("pools.list");
      const poolBackOn = rowsOf(backOn).find((p) => p.id === "codex-pool");
      expect(poolBackOn).toMatchObject({ accountCount: 2, readyCount: 2 });
    } finally {
      unregisterVirtualAccountAdapter("cliproxy");
      mockAuthStore.current.profiles = prevProfiles;
    }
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

  it("refuses deleting Default Pool and refuses deleting a named pool while a project or agent uses it", async () => {
    const refuseDefault = await invoke("pools.delete", { id: "default" });
    expect(refuseDefault.ok).toBe(false);
    expect(refuseDefault.error?.message).toMatch(/cannot be deleted/i);

    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:sub"],
      strategy: { kind: "inherit" },
    });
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

    const refused = await invoke("pools.delete", { id: "client-x" });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("pool_in_use");
    expect(listAccountPools().some((p) => p.id === "client-x")).toBe(true);
    expect(readAgentPool("coder")).toBe("client-x");
    const unchangedProject = getProject(project.id);
    expect(unchangedProject?.defaultPoolId).toBe("client-x");
    expect(unchangedProject?.allowedPools).toEqual(["default", "client-x"]);

    // Once project and agent move off the pool, deleting succeeds cleanly.
    expect(
      (await invoke("pools.assignProject", { projectId: project.id, allowedPools: ["default"], defaultPoolId: null }))
        .ok,
    ).toBe(true);
    expect((await invoke("pools.assignAgent", { agentId: "coder", poolId: null })).ok).toBe(true);
    const del = await invoke("pools.delete", { id: "client-x" });
    expect(del.ok).toBe(true);
    expect(listAccountPools().some((p) => p.id === "client-x")).toBe(false);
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

    it("says when the pool store can't be opened, and nothing of the kind when a pool is only missing", async () => {
      seedClientX();
      const readable = await invoke("pools.list");
      expect(readable.payload).not.toHaveProperty("storeUnavailable");

      closeRoutingStore();
      const blockingFile = join(stateDir, "not-a-folder");
      writeFileSync(blockingFile, "x");
      setRoutingDbPathForTests(join(blockingFile, "routing.db"));
      try {
        const shut = await invoke("pools.list");
        expect(shut.ok).toBe(true);
        const pools = (shut.payload?.pools ?? []) as AccountPool[];
        expect(pools.map((pool) => pool.id)).toEqual(["default"]);
        expect(shut.payload?.storeUnavailable).toBe(true);
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
    });

    it("says when the pools were lost with their store, until a pool is written again", async () => {
      const dbPath = join(stateDir, "lost-pools-list.db");
      setRoutingDbPathForTests(dbPath);
      try {
        seedClientX();
        expect((await invoke("pools.list")).payload).not.toHaveProperty("poolsLost");

        closeRoutingStore();
        for (const suffix of ["", "-wal", "-shm"]) {
          rmSync(`${dbPath}${suffix}`, { force: true });
        }
        setRoutingDbPathForTests(dbPath);
        const lost = await invoke("pools.list");
        expect(((lost.payload?.pools ?? []) as AccountPool[]).map((pool) => pool.id)).toEqual(["default"]);
        expect(lost.payload?.poolsLost).toBe(true);
        expect(lost.payload).not.toHaveProperty("storeUnavailable");

        expect((await invoke("pools.create", { name: "Client X" })).ok).toBe(true);
        expect((await invoke("pools.list")).payload).not.toHaveProperty("poolsLost");
      } finally {
        closeRoutingStore();
        setRoutingDbPathForTests(null);
      }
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
    it("reports live bound apiKeyCount per pool in pools.list and refuses pools.delete while live keys remain bound", async () => {
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:sub"],
        strategy: { kind: "inherit" },
      });
      seedClientX();
      const liveA = createApiKey({ name: "client-x key A", poolId: "client-x" });
      const liveB = createApiKey({ name: "client-x key B", poolId: "client-x" });
      const revoked = createApiKey({ name: "client-x revoked", poolId: "client-x" });
      revokeApiKey(revoked.record.id);
      createApiKey({ name: "default key", poolId: "default" });
      createApiKey({ name: "unbound key" });

      const listed = await invoke("pools.list");
      expect(listed.ok).toBe(true);
      const pools = listed.payload?.pools as Array<{ id: string; apiKeyCount: number }>;
      expect(pools.find((pool) => pool.id === "client-x")?.apiKeyCount).toBe(2);
      expect(pools.find((pool) => pool.id === "default")?.apiKeyCount).toBe(1);

      // Deleting the pool must refuse while live keys remain bound and leave `api_keys.pool_id` intact.
      const refused = await invoke("pools.delete", { id: "client-x" });
      expect(refused.ok).toBe(false);
      expect(refused.error?.code).toBe("pool_in_use");
      expect(resolveLiveApiKeyById(liveA.record.id)?.poolId).toBe("client-x");

      // Once live keys are revoked (leaving only revoked keys), deleting succeeds.
      revokeApiKey(liveA.record.id);
      revokeApiKey(liveB.record.id);
      const deleted = await invoke("pools.delete", { id: "client-x" });
      expect(deleted.ok).toBe(true);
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

      // Deleting another pool with legacy moveOrphansTo is refused and keeps Default Pool's harnessSignInRefs and allowedHarnesses intact.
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
      const refusedMoveOrphans = await invoke("pools.delete", {
        id: "orphan-source",
        moveOrphansTo: DEFAULT_ACCOUNT_POOL_ID,
      });
      expect(refusedMoveOrphans.ok).toBe(false);
      expect(refusedMoveOrphans.error?.code).toBe("invalid_params");
      expect(listAccountPools().find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
        harnessSignInRefs: [refA],
        allowedHarnesses: ["arc", "claude"],
      });

      // Emptying harnessSignInRefs to [] stores an explicit empty list (distinct from null / never listed)
      // and never disconnects the computer or triggers pool_remove_last_pool; null keeps an already-set pool at [].
      const emptied = await invoke("pools.update", {
        id: "local-co",
        harnessSignInRefs: [],
        allowedHarnesses: null,
      });
      expect(emptied.ok).toBe(true);
      expect(emptied.payload?.pool).toMatchObject({ harnessSignInRefs: [] });
      expect(emptied.payload?.pool).not.toHaveProperty("allowedHarnesses");

      const cleared = await invoke("pools.update", {
        id: "local-co",
        harnessSignInRefs: null,
      });
      expect(cleared.ok).toBe(true);
      expect(cleared.payload?.pool).toMatchObject({ harnessSignInRefs: [] });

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
          allowedHarnessesPolicy: {
            mode: "invalid",
            reason: expect.stringContaining("unreadable"),
          },
          allowedHarnessesError: expect.stringContaining("unreadable"),
          revision: null,
        });
        expect(unrelatedUpdate.payload?.pool).not.toHaveProperty("allowedHarnesses");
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
          revision: expect.any(String),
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

        const nonOwnerAppClient = {
          connect: {
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            client: { id: "player-one-control-ui", displayName: "App" },
          },
          internal: {
            app: { source: "workspace", name: "other-app", mintedByOwner: false },
          },
        } as unknown as GatewayClient;
        const appRes = await invoke("pools.list", {}, nonOwnerAppClient);
        expect(appRes.ok).toBe(true);
        const appSerialized = JSON.stringify(appRes.payload);
        for (const forbidden of [refA, refB, refPriv, "pc-1", "pc-secret", "home-alpha", "corrupt-node-raw"]) {
          expect(appSerialized).not.toContain(forbidden);
        }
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

  describe("expectedRevision optimistic concurrency on pools.update", () => {
    function listRowsOf(res: { payload?: Record<string, unknown> }): Array<Record<string, unknown>> {
      return (res.payload?.pools ?? []) as Array<Record<string, unknown>>;
    }

    function poolRevisionOf(res: { payload?: Record<string, unknown> }): string | null | undefined {
      return (res.payload?.pool as { revision?: string | null } | undefined)?.revision;
    }

    it("returns a stable revision on pools.list, pools.create, and pools.update, allows matching and no-op saves, and preserves unconditional updates", async () => {
      const created = await invoke("pools.create", {
        name: "Team Pool",
        accountOrder: ["anthropic:sub", "openai:api"],
        harnessSignInRefs: ["google-antigravity:pc-1"],
        allowedHarnesses: ["arc", "claude"],
        placement: "spread",
      });
      expect(created.ok).toBe(true);
      const createRev = poolRevisionOf(created);
      expect(createRev).toMatch(/^[a-f0-9]{32}$/);

      const listed1 = await invoke("pools.list");
      const listed2 = await invoke("pools.list");
      const row1 = listRowsOf(listed1).find((p) => p.id === "team-pool");
      const row2 = listRowsOf(listed2).find((p) => p.id === "team-pool");
      expect(row1?.revision).toBe(createRev);
      expect(row2?.revision).toBe(createRev);

      // No-op save with matching revision succeeds and returns the exact same revision.
      const noop = await invoke("pools.update", {
        id: "team-pool",
        name: "Team Pool",
        accountOrder: ["anthropic:sub", "openai:api"],
        harnessSignInRefs: ["google-antigravity:pc-1"],
        allowedHarnesses: ["claude", "arc"],
        placement: "spread",
        expectedRevision: createRev,
      });
      expect(noop.ok).toBe(true);
      expect(poolRevisionOf(noop)).toBe(createRev);

      // Matching save with a real edit succeeds and returns a new revision.
      const updated = await invoke("pools.update", {
        id: "team-pool",
        name: "Team Pool v2",
        expectedRevision: createRev,
      });
      expect(updated.ok).toBe(true);
      const updatedRev = poolRevisionOf(updated);
      expect(updatedRev).toMatch(/^[a-f0-9]{32}$/);
      expect(updatedRev).not.toBe(createRev);

      // Omitting expectedRevision still succeeds unconditionally (backwards compatibility).
      const unconditional = await invoke("pools.update", {
        id: "team-pool",
        name: "Team Pool v3",
      });
      expect(unconditional.ok).toBe(true);
      expect((unconditional.payload?.pool as { name?: string } | undefined)?.name).toBe("Team Pool v3");

      // Non-string / empty expectedRevision is rejected with INVALID_REQUEST without writing.
      const badEmpty = await invoke("pools.update", {
        id: "team-pool",
        name: "Should Not Write",
        expectedRevision: "   ",
      });
      expect(badEmpty.ok).toBe(false);
      expect(badEmpty.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(readAccountPool("team-pool")?.name).toBe("Team Pool v3");
    });

    it("refuses stale account order, stale sign-in refs, stale allowed harnesses, and concurrent saves from the same view with pool_conflict and the pools.list row", async () => {
      const refA = "google-antigravity:pc-1";
      const refB = "google-antigravity:pc-2";
      const created = await invoke("pools.create", {
        name: "Shared Pool",
        accountOrder: ["anthropic:sub", "openai:api"],
        harnessSignInRefs: [refA, refB],
        allowedHarnesses: ["arc", "claude"],
      });
      expect(created.ok).toBe(true);
      const rev0 = poolRevisionOf(created);
      expect(typeof rev0).toBe("string");

      // Two saves from the same view: first (reorders accounts) succeeds, second (tries to rename) refuses.
      const saveA = await invoke("pools.update", {
        id: "shared-pool",
        accountOrder: ["openai:api", "anthropic:sub"],
        expectedRevision: rev0,
      });
      expect(saveA.ok).toBe(true);
      const rev1 = poolRevisionOf(saveA);
      expect(rev1).not.toBe(rev0);

      const staleAfterOrder = await invoke("pools.update", {
        id: "shared-pool",
        name: "Stale Rename",
        expectedRevision: rev0,
      });
      expect(staleAfterOrder.ok).toBe(false);
      expect(staleAfterOrder.error?.code).toBe(POOL_CONFLICT);
      expect(staleAfterOrder.error?.message).toMatch(/reload/i);
      const listAfterSaveA = await invoke("pools.list");
      const expectedRow1 = listRowsOf(listAfterSaveA).find((p) => p.id === "shared-pool");
      expect(staleAfterOrder.error?.details).toEqual({
        poolId: "shared-pool",
        currentRevision: rev1,
        pool: expectedRow1,
      });
      // Stored pool was untouched by the refused save.
      expect(readAccountPool("shared-pool")?.name).toBe("Shared Pool");
      expect(readAccountPool("shared-pool")?.accountOrder).toEqual(["openai:api", "anthropic:sub"]);

      // Stale sign-in refs (reordered sign-ins in between).
      const saveRefs = await invoke("pools.update", {
        id: "shared-pool",
        harnessSignInRefs: [refB, refA],
        expectedRevision: rev1,
      });
      expect(saveRefs.ok).toBe(true);
      const rev2 = poolRevisionOf(saveRefs);

      const staleAfterRefs = await invoke("pools.update", {
        id: "shared-pool",
        placement: "fill",
        expectedRevision: rev1,
      });
      expect(staleAfterRefs.ok).toBe(false);
      expect(staleAfterRefs.error?.code).toBe(POOL_CONFLICT);
      expect(staleAfterRefs.error?.details?.currentRevision).toBe(rev2);
      expect(readAccountPool("shared-pool")?.placement).toBeUndefined();

      // Stale allowed harnesses.
      const saveAllowed = await invoke("pools.update", {
        id: "shared-pool",
        allowedHarnesses: ["arc"],
        expectedRevision: rev2,
      });
      expect(saveAllowed.ok).toBe(true);
      const rev3 = poolRevisionOf(saveAllowed);

      const staleAfterAllowed = await invoke("pools.update", {
        id: "shared-pool",
        disabledKinds: { "image-generation": true },
        expectedRevision: rev2,
      });
      expect(staleAfterAllowed.ok).toBe(false);
      expect(staleAfterAllowed.error?.code).toBe(POOL_CONFLICT);
      expect(staleAfterAllowed.error?.details?.currentRevision).toBe(rev3);
      expect(readAccountPool("shared-pool")?.disabledKinds).toBeUndefined();
      expect(readAccountPool("shared-pool")?.allowedHarnesses).toEqual(["arc"]);
    });

    it("refuses a screen save when an approved pool-assign card lands between pools.list and pools.update", async () => {
      const refA = "google-antigravity:pc-1";
      const created = await invoke("pools.create", {
        name: "Card Race",
        accountOrder: ["anthropic:sub", "openai:api"],
      });
      expect(created.ok).toBe(true);
      const listed = await invoke("pools.list");
      const beforeRow = listRowsOf(listed).find((p) => p.id === "card-race");
      expect(typeof beforeRow?.revision).toBe("string");

      // Approved card adds harness sign-in refs between screen read and screen save.
      await applyPoolAssignRequest({
        kind: "pool-assign",
        poolId: "card-race",
        poolName: "Card Race",
        payerSummary: "Card Race",
        targetKind: "harness-sign-ins",
        targetId: "card-race",
        coversChildren: false,
        harnessSignInRefs: [refA],
        previousHarnessSignInRefs: null,
      });

      const staleSave = await invoke("pools.update", {
        id: "card-race",
        accountOrder: ["openai:api", "anthropic:sub"],
        harnessSignInRefs: null,
        expectedRevision: beforeRow?.revision,
      });
      expect(staleSave.ok).toBe(false);
      expect(staleSave.error?.code).toBe(POOL_CONFLICT);
      expect(staleSave.error?.details?.pool).toMatchObject({
        id: "card-race",
        harnessSignInRefs: [refA],
      });
      // Card's sign-in change is preserved; screen's stale accountOrder did not partially write.
      expect(readAccountPool("card-race")).toMatchObject({
        accountOrder: ["anthropic:sub", "openai:api"],
        harnessSignInRefs: [refA],
      });

      // Reload, then an allowed-harnesses card lands before the next save.
      const reloadedRev = staleSave.error?.details?.currentRevision as string;
      await applyPoolAssignRequest({
        kind: "pool-assign",
        poolId: "card-race",
        poolName: "Card Race",
        payerSummary: "Card Race",
        targetKind: "allowed-harnesses",
        targetId: "card-race",
        coversChildren: false,
        allowedHarnesses: ["arc"],
        previousAllowedHarnesses: null,
      });

      const staleAfterAllowedCard = await invoke("pools.update", {
        id: "card-race",
        name: "Card Race Edited",
        expectedRevision: reloadedRev,
      });
      expect(staleAfterAllowedCard.ok).toBe(false);
      expect(staleAfterAllowedCard.error?.code).toBe(POOL_CONFLICT);
      expect(readAccountPool("card-race")).toMatchObject({
        name: "Card Race",
        allowedHarnesses: ["arc"],
      });
    });

    it("covers unwritten Default Pool: returns synthesized revision, refuses stale without seeding, catches a card landing before save, and accepts matching save", async () => {
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

      const listed = await invoke("pools.list");
      expect(listed.ok).toBe(true);
      const defaultRow = listRowsOf(listed).find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID);
      expect(defaultRow?.revision).toMatch(/^[a-f0-9]{32}$/);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

      // Stale expectedRevision refuses without writing or seeding Default Pool.
      const stale = await invoke("pools.update", {
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Should Not Seed",
        expectedRevision: "0".repeat(32),
      });
      expect(stale.ok).toBe(false);
      expect(stale.error?.code).toBe(POOL_CONFLICT);
      expect(stale.error?.details).toEqual({
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        currentRevision: defaultRow?.revision,
        pool: defaultRow,
      });
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

      // Matching expectedRevision seeds and writes Default Pool cleanly.
      const saved = await invoke("pools.update", {
        id: DEFAULT_ACCOUNT_POOL_ID,
        placement: "fill",
        expectedRevision: defaultRow?.revision,
      });
      expect(saved.ok).toBe(true);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.placement).toBe("fill");
      const savedRev = poolRevisionOf(saved);
      expect(savedRev).not.toBe(defaultRow?.revision);

      // A second save carrying the pre-seed revision is refused.
      const secondFromUnwritten = await invoke("pools.update", {
        id: DEFAULT_ACCOUNT_POOL_ID,
        placement: "reserve",
        expectedRevision: defaultRow?.revision,
      });
      expect(secondFromUnwritten.ok).toBe(false);
      expect(secondFromUnwritten.error?.code).toBe(POOL_CONFLICT);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.placement).toBe("fill");

      // Also verify an approved card landing on an unwritten Default Pool causes a stale screen save to refuse.
      closeRoutingStore();
      setRoutingDbPathForTests(join(stateDir, "default-card-race.db"));
      try {
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();
        const preCardList = await invoke("pools.list");
        const preCardDefault = listRowsOf(preCardList).find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID);
        expect(preCardDefault?.revision).toMatch(/^[a-f0-9]{32}$/);

        await applyPoolAssignRequest({
          kind: "pool-assign",
          poolId: DEFAULT_ACCOUNT_POOL_ID,
          poolName: "Default Pool",
          payerSummary: "Default Pool",
          targetKind: "harness-sign-ins",
          targetId: DEFAULT_ACCOUNT_POOL_ID,
          coversChildren: false,
          harnessSignInRefs: ["google-antigravity:pc-1"],
          previousHarnessSignInRefs: null,
        });

        const refusedAfterCard = await invoke("pools.update", {
          id: DEFAULT_ACCOUNT_POOL_ID,
          placement: "spread",
          expectedRevision: preCardDefault?.revision,
        });
        expect(refusedAfterCard.ok).toBe(false);
        expect(refusedAfterCard.error?.code).toBe(POOL_CONFLICT);
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
          harnessSignInRefs: ["google-antigravity:pc-1"],
        });
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.placement).toBeUndefined();
      } finally {
        setRoutingDbPathForTests(null);
      }
    });

    it("refuses any expectedRevision on a pool with unreadable/invalid stored values and says it needs repair, while pools.list still lists it normally", async () => {
      const dbPath = join(stateDir, "routing.db");
      setRoutingDbPathForTests(dbPath);
      try {
        const created = await invoke("pools.create", { name: "Corrupt Guard", accountOrder: ["anthropic:sub"] });
        expect(created.ok).toBe(true);
        const cleanRev = poolRevisionOf(created);
        closeRoutingStore();

        const rawCorrupt = "[]";
        const { requireNodeSqlite } = await import("../../infra/node-sqlite.js");
        const { DatabaseSync } = requireNodeSqlite();
        const db = new DatabaseSync(dbPath);
        db.prepare(`UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = 'corrupt-guard'`).run(rawCorrupt);
        db.close();

        const listed = await invoke("pools.list");
        expect(listed.ok).toBe(true);
        const corruptRow = listRowsOf(listed).find((p) => p.id === "corrupt-guard");
        expect(corruptRow).toMatchObject({
          id: "corrupt-guard",
          revision: null,
          allowedHarnessesPolicy: { mode: "invalid" },
          allowedHarnessesError: expect.stringContaining("empty"),
        });

        for (const candidate of [cleanRev, null]) {
          const refused = await invoke("pools.update", {
            id: "corrupt-guard",
            name: "Renamed",
            expectedRevision: candidate,
          });
          expect(refused.ok).toBe(false);
          expect(refused.error?.code).toBe(POOL_CONFLICT);
          expect(refused.error?.message).toMatch(/repair/i);
          expect(refused.error?.details).toEqual({
            poolId: "corrupt-guard",
            currentRevision: null,
            pool: corruptRow,
          });
        }
        expect(readAccountPool("corrupt-guard")?.name).toBe("Corrupt Guard");

        // Corrupt strategy_json also lists identically to before (falls back to inherit) with revision: null and refuses expectedRevision.
        const repairAllowed = await invoke("pools.update", { id: "corrupt-guard", allowedHarnesses: null });
        expect(repairAllowed.ok).toBe(true);
        closeRoutingStore();
        const db2 = new DatabaseSync(dbPath);
        db2.prepare(`UPDATE account_pools SET strategy_json = ? WHERE id = 'corrupt-guard'`).run("{not-json");
        db2.close();

        const listedBadStrategy = await invoke("pools.list");
        const badStrategyRow = listRowsOf(listedBadStrategy).find((p) => p.id === "corrupt-guard");
        expect(badStrategyRow).toMatchObject({
          id: "corrupt-guard",
          strategy: { kind: "inherit" },
          revision: null,
        });
        const refusedBadStrategy = await invoke("pools.update", {
          id: "corrupt-guard",
          name: "Should Not Save",
          expectedRevision: cleanRev,
        });
        expect(refusedBadStrategy.ok).toBe(false);
        expect(refusedBadStrategy.error?.code).toBe(POOL_CONFLICT);
        expect(refusedBadStrategy.error?.message).toMatch(/repair/i);
        expect(readAccountPool("corrupt-guard")?.name).toBe("Corrupt Guard");
      } finally {
        setRoutingDbPathForTests(null);
      }
    });

    it("keeps pools.list, pools.update response, and readAccountPoolWithRevision identical across every editable field variant", async () => {
      const created = await invoke("pools.create", {
        name: "Variant Pool",
        accountOrder: ["anthropic:sub", "openai:api"],
      });
      expect(created.ok).toBe(true);
      const createRev = poolRevisionOf(created);
      expect(createRev).toBe(readAccountPoolWithRevision("variant-pool")?.revision);
      expect(createRev).toBe(listRowsOf(await invoke("pools.list")).find((p) => p.id === "variant-pool")?.revision);

      const updates: Array<Record<string, unknown>> = [
        { name: "Variant Renamed" },
        { accountOrder: ["openai:api", "anthropic:sub"] },
        { disabledKinds: { "image-generation": true, tts: true } },
        { disabledKinds: null },
        { strategy: { kind: "profile", profileId: "fast" } },
        { strategy: { kind: "auto" } },
        { strategy: { kind: "auto", models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"] } },
        { strategy: { kind: "inherit" } },
        { placement: "reserve" },
        { placement: null },
        { harnessSignInRefs: ["google-antigravity:pc-1", "google-antigravity:pc-2~alt"] },
        { harnessSignInRefs: ["google-antigravity:pc-2~alt", "google-antigravity:pc-1"] },
        { harnessSignInRefs: null },
        { allowedHarnesses: ["claude", "arc"] },
        { allowedHarnesses: ["arc", "claude"] },
        { allowedHarnesses: null },
      ];

      let currentRev = createRev;
      for (const patch of updates) {
        const res = await invoke("pools.update", {
          id: "variant-pool",
          ...patch,
          expectedRevision: currentRev,
        });
        expect(res.ok).toBe(true);
        const updateRev = poolRevisionOf(res);
        const listRev = listRowsOf(await invoke("pools.list")).find((p) => p.id === "variant-pool")?.revision;
        const freshRev = readAccountPoolWithRevision("variant-pool")?.revision;
        expect(updateRev).toMatch(/^[a-f0-9]{32}$/);
        expect(updateRev).toBe(listRev);
        expect(updateRev).toBe(freshRev);
        currentRev = updateRev;
      }
    });

    it("pins Default Pool update with no stored row and no expectedRevision: (a) empty table, (b) pools-lost, (c) other pools exist", async () => {
      // (a) Empty account_pools table: seeds Default Pool from non-machine store accounts and applies update.
      expect(listAccountPools()).toEqual([]);
      const emptyUpdate = await invoke("pools.update", {
        id: DEFAULT_ACCOUNT_POOL_ID,
        placement: "fill",
      });
      expect(emptyUpdate.ok).toBe(true);
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
        id: DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: ["anthropic:sub", "openai:api"],
        placement: "fill",
      });

      // (b) Pools-lost state: seeds empty Default Pool (never pulling in pre-loss accounts) and applies update.
      const lostDbPath = join(stateDir, "lost-default-update.db");
      setRoutingDbPathForTests(lostDbPath);
      try {
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["anthropic:sub"],
          strategy: { kind: "inherit" },
        });
        closeRoutingStore();
        rmSync(lostDbPath, { force: true });
        rmSync(`${lostDbPath}-wal`, { force: true });
        rmSync(`${lostDbPath}-shm`, { force: true });
        setRoutingDbPathForTests(lostDbPath);
        expect(isRoutingStorePoolsLost()).toBe(true);

        const lostUpdate = await invoke("pools.update", {
          id: DEFAULT_ACCOUNT_POOL_ID,
          placement: "spread",
        });
        expect(lostUpdate.ok).toBe(true);
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toMatchObject({
          id: DEFAULT_ACCOUNT_POOL_ID,
          accountOrder: [],
          placement: "spread",
        });
        expect(isRoutingStorePoolsLost()).toBe(false);
      } finally {
        setRoutingDbPathForTests(null);
      }

      // (c) Other pools exist and Default has no row: refuses INVALID_REQUEST and writes nothing (never pulls other pools' accounts into Default).
      const namedOnlyDbPath = join(stateDir, "named-only-default-update.db");
      setRoutingDbPathForTests(namedOnlyDbPath);
      try {
        writeAccountPool({
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: ["anthropic:sub"],
          strategy: { kind: "inherit" },
        });
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

        const namedOnlyUpdate = await invoke("pools.update", {
          id: DEFAULT_ACCOUNT_POOL_ID,
          placement: "fill",
        });
        expect(namedOnlyUpdate.ok).toBe(false);
        expect(namedOnlyUpdate.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(namedOnlyUpdate.error?.message).toContain('Account pool "default" does not exist.');
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

        // With expectedRevision: stale refuses pool_conflict; matching synthesized refuses INVALID_REQUEST; neither writes Default.
        const listedNamedOnly = await invoke("pools.list");
        const synthRev = listRowsOf(listedNamedOnly).find((p) => p.id === DEFAULT_ACCOUNT_POOL_ID)?.revision;
        const staleNamedOnly = await invoke("pools.update", {
          id: DEFAULT_ACCOUNT_POOL_ID,
          placement: "fill",
          expectedRevision: "0".repeat(32),
        });
        expect(staleNamedOnly.ok).toBe(false);
        expect(staleNamedOnly.error?.code).toBe(POOL_CONFLICT);
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();

        const matchedNamedOnly = await invoke("pools.update", {
          id: DEFAULT_ACCOUNT_POOL_ID,
          placement: "fill",
          expectedRevision: synthRev,
        });
        expect(matchedNamedOnly.ok).toBe(false);
        expect(matchedNamedOnly.error?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeUndefined();
      } finally {
        setRoutingDbPathForTests(null);
      }
    });

    it("returns the exact pools.list row shape from pools.create and pools.update (superset compatible with today's UI parser)", async () => {
      const refA = "google-antigravity:pc-1";
      const refMissing = "google-antigravity:pc-missing~alt";
      const created = await invoke("pools.create", {
        name: "Row Match",
        accountOrder: ["anthropic:sub", "openai:api", refA],
        disabledKinds: { "image-generation": true },
        strategy: { kind: "auto", models: ["anthropic/claude-sonnet-4-5"] },
        placement: "spread",
        harnessSignInRefs: [refA, refMissing],
        allowedHarnesses: ["arc", "claude"],
      });
      expect(created.ok).toBe(true);
      const listAfterCreate = await invoke("pools.list");
      const listedCreated = listRowsOf(listAfterCreate).find((p) => p.id === "row-match");
      expect(created.payload?.pool).toEqual(listedCreated);

      // Today's UI parser fields (id, name, accountOrder, strategy, placement, disabledKinds, counts, payerSummary) are all present.
      expect(created.payload?.pool).toMatchObject({
        id: "row-match",
        name: "Row Match",
        isDefault: false,
        accountOrder: ["anthropic:sub", "openai:api"],
        disabledKinds: { "image-generation": true },
        strategy: { kind: "auto", models: ["anthropic/claude-sonnet-4-5"] },
        placement: "spread",
        accountCount: 2,
        readyCount: 1,
        apiKeyCount: 0,
        payerSummary: expect.any(String),
        allowedHarnesses: ["arc", "claude"],
        allowedHarnessesPolicy: { mode: "restricted", harnesses: ["arc", "claude"] },
        harnessSignInRefs: [refA, refMissing],
        harnessSignIns: [
          expect.objectContaining({ profileId: refA, available: true }),
          expect.objectContaining({ profileId: refMissing, available: false }),
        ],
      });

      const updated = await invoke("pools.update", {
        id: "row-match",
        name: "Row Match v2",
        accountOrder: ["openai:api", "anthropic:sub"],
        disabledKinds: { tts: true },
        strategy: { kind: "profile", profileId: "fast" },
        placement: "fill",
        harnessSignInRefs: [refMissing, refA],
        allowedHarnesses: ["antigravity"],
        expectedRevision: poolRevisionOf(created),
      });
      expect(updated.ok).toBe(true);
      const listAfterUpdate = await invoke("pools.list");
      const listedUpdated = listRowsOf(listAfterUpdate).find((p) => p.id === "row-match");
      expect(updated.payload?.pool).toEqual(listedUpdated);
    });
  });
});
