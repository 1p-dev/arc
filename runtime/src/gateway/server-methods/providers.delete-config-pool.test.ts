/**
 * D-1207 done-gate gap B: `providers.delete` of a keyless provider (no stored auth profile) strips
 * its `<provider>:config` id from every account pool so no dead id remains in Default Pool.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";

vi.mock("./disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./disconnect-references.js")>()),
  disconnectGate: vi.fn(async () => ({ go: true })),
}));
const { deleteAuthProfilesForProviderMock, notifyAdapterOnDisconnectMock } = vi.hoisted(() => ({
  deleteAuthProfilesForProviderMock: vi.fn(async () => ({
    status: "updated" as const,
    removedProfiles: [] as string[],
    derivedProfiles: [] as string[],
  })),
  notifyAdapterOnDisconnectMock: vi.fn(async () => {}),
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  deleteAuthProfilesForProvider: deleteAuthProfilesForProviderMock,
}));
vi.mock("../../agents/auth-profiles/adapter-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/adapter-sync.js")>()),
  notifyAdapterOnDisconnect: notifyAdapterOnDisconnectMock,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));

const { providersHandlers } = await import("./providers.js");

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-providers-delete-config-"));
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
  setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("providers.delete strips keyless :config ids from account pools (D-1207 gap B)", () => {
  it("removes <provider>:config from Default and named pools even when no auth profiles were stored", async () => {
    upsertProvider(
      {
        id: "ollama",
        type: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        api: "ollama",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a", "ollama:config"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["ollama:config", "openai:b"],
      strategy: { kind: "inherit" },
    });

    const unconfirmed = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama" },
      respond: unconfirmed as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(unconfirmed.mock.calls[0]?.[0]).toBe(false);
    expect(unconfirmed.mock.calls[0]?.[2]).toMatchObject({
      code: "pool_disconnect_confirm",
      details: {
        pools: [
          { id: DEFAULT_ACCOUNT_POOL_ID, name: "Default Pool" },
          { id: "g1", name: "G1" },
        ],
      },
    });
    expect(getProvider("ollama")).toBeDefined();

    const stale = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID] },
      respond: stale as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "2", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(stale.mock.calls[0]?.[0]).toBe(false);
    expect(stale.mock.calls[0]?.[2]).toMatchObject({ code: "pool_disconnect_confirm" });
    expect(getProvider("ollama")).toBeDefined();

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "ollama", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID, "g1"] },
      respond: respond as never,
      context: {} as never,
      client: null,
      req: { type: "req", id: "3", method: "providers.delete" },
      isWebchatConnect: () => false,
    });

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(getProvider("ollama")).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["openai:b"]);
  });

  it("never places cliproxy:config into Default Pool if pool reconciliation runs mid-providers.delete", async () => {
    const prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    const prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    const prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    const agentDir = path.join(tmpDir, "agents", "default", "agent");
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-anth" }, // secret-scan-ok -- inert test fixture
        },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    try {
      upsertProvider(
        {
          id: "cliproxy",
          type: "cliproxy",
          baseUrl: "https://router.example.com/v1",
          api: "openai-completions",
          enabled: true,
          discovery: true,
        },
        "connect",
      );
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:a", "cliproxy:default"],
        strategy: { kind: "inherit" },
      });

      deleteAuthProfilesForProviderMock.mockResolvedValueOnce({
        status: "updated",
        removedProfiles: ["cliproxy:default"],
        derivedProfiles: [],
      });
      let midPlaced: Array<{ id: string; poolId: string }> | undefined;
      let sawRowMidRemove = false;
      notifyAdapterOnDisconnectMock.mockImplementationOnce(async () => {
        // After deleteAuthProfilesForProvider + line 841 pool strip, BEFORE deleteProvider("cliproxy").
        sawRowMidRemove = getProvider("cliproxy") !== undefined;
        midPlaced = reconcileAccountPoolMembership({ stateDir: tmpDir }).placed;
      });

      const respond = vi.fn();
      await providersHandlers["providers.delete"]({
        params: { id: "cliproxy", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID] },
        respond: respond as never,
        context: {} as never,
        client: null,
        req: { type: "req", id: "4", method: "providers.delete" },
        isWebchatConnect: () => false,
      });

      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(sawRowMidRemove).toBe(true);
      expect(midPlaced).toEqual([]);
      expect(getProvider("cliproxy")).toBeUndefined();
      expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    } finally {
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
      if (prevAgentDir === undefined) {
        delete process.env.PLAYER_ONE_AGENT_DIR;
      } else {
        process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
      }
    }
  });
});
