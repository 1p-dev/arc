import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  listAccountPools,
  readAgentPool,
  writeAccountPool,
} from "../../agents/routing/pools-store.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { setProviderExtensionInstalledResolver } from "../../canon/provider-extension-installed.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, getProject } from "../../projects/store.js";
import { poolsHandlers } from "./pools.js";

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

async function invoke(method: keyof typeof poolsHandlers, params: Record<string, unknown> = {}) {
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
    client: null,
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

  it("lists Default Pool with accountCount and readyCount excluding machine & disabled accounts", async () => {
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
  });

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
});
