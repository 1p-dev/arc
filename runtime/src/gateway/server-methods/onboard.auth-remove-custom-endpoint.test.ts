/**
 * D-1207 done-gate gap B: disconnecting a custom endpoint (or any non-curated provider with a
 * providers.db row) via `onboard.auth.remove` removes its providers.db row too so it never comes
 * back as a keyless `<provider>:config` account in Default Pool; keyless providers that never
 * had an account stay untouched.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkOnboardStatus } from "../../agents/auth-profiles/onboard-status.js";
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
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

// Keep lastAccountProvider, handleOnboardAuthRemove, providers.db, routing.db, checkOnboardStatus,
// and reconcileAccountPoolMembership real; stub only unrelated heavy/external boundaries.
vi.mock("../../agents/providers/retarget/stores.js", () => ({
  liveRetargetStores: () => ({}),
}));
vi.mock("../../agents/providers/retarget/retarget.js", () => ({
  checkDisconnect: vi.fn(async () => ({ from: "", counts: {}, total: 0, references: [], unread: [], fingerprint: "" })),
  disconnectCountsLine: () => "",
  // The account check: nothing depends on the account in these tests.
  checkAccountDependents: vi.fn(async (_stores: unknown, ids: readonly string[]) => ({
    accounts: [...ids],
    counts: {},
    total: 0,
    references: [],
    unread: [],
    fingerprint: "",
  })),
  accountDependentsCountsLine: () => "",
  ACCOUNT_DEPENDENT_GROUPS: [],
}));
const { deleteVaultCredsMock } = vi.hoisted(() => ({
  deleteVaultCredsMock: vi.fn(async () => []),
}));
vi.mock("../../vault/provider-credentials.js", () => ({
  deleteProviderVaultCredentials: deleteVaultCredsMock,
}));
vi.mock("../../agents/auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/auth-config-patch.js")>()),
  // flushAuthCaches sends SIGUSR2 to process.pid, which terminates a Vitest worker without a handler.
  flushAuthCaches: vi.fn(),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../../plugins/provider-runtime.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.runtime.js")>()),
  resolveProviderDeviceSignInWithPlugin: vi.fn(async () => undefined),
  augmentModelCatalogWithProviderPlugins: vi.fn(async () => []),
}));
vi.mock("../../infra/provider-usage.load.js", () => ({
  peekProviderUsageSnapshots: () => [],
}));

const { onboardHandlers } = await import("./onboard.js");

let stateDir = "";
let agentDir = "";
let prevStateDir: string | undefined;
let prevSingleStore: string | undefined;
let prevAgentDir: string | undefined;

function writeAuthProfiles(profiles: Record<string, unknown>) {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

async function callRemove(profileId: string, confirmPoolIds?: string[]) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params: { profileId, ...(confirmPoolIds ? { confirmPoolIds } : {}) },
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: makeOperatorClient(),
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { code?: string; message?: string; details?: unknown }?];
}

beforeEach(() => {
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;

  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1207-custom-disconnect-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;

  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  clearRuntimeAuthProfileStoreSnapshots();
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);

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
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("disconnected custom endpoints and non-curated providers stay gone (D-1207 gap B)", () => {
  it("removing a custom endpoint's last account leaves no providers.db row, no :config row, and no pool id", async () => {
    writeAuthProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-anth" }, // secret-scan-ok -- inert test fixture
      "t1207-test:default": { type: "api_key", provider: "t1207-test", key: "test-custom" }, // secret-scan-ok -- inert test fixture
    });
    upsertProvider(
      {
        id: "t1207-test",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:9/v1",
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
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["t1207-test:default"],
      strategy: { kind: "inherit" },
    });
    reconcileAccountPoolMembership({ stateDir });

    const [refusedOk, , refusedErr] = await callRemove("t1207-test:default");
    expect(refusedOk).toBe(false);
    expect(refusedErr).toMatchObject({
      code: "pool_disconnect_confirm",
      details: { pools: [{ id: "g1", name: "G1" }] },
    });
    expect(getProvider("t1207-test")).toBeDefined();

    const [staleOk, , staleErr] = await callRemove("t1207-test:default", [DEFAULT_ACCOUNT_POOL_ID]);
    expect(staleOk).toBe(false);
    expect(staleErr).toMatchObject({
      code: "pool_disconnect_confirm",
      details: { pools: [{ id: "g1", name: "G1" }] },
    });
    expect(getProvider("t1207-test")).toBeDefined();

    const [ok] = await callRemove("t1207-test:default", ["g1"]);
    expect(ok).toBe(true);
    expect(getProvider("t1207-test")).toBeUndefined();

    const reconciled = reconcileAccountPoolMembership({ stateDir });
    expect(reconciled.placed).toEqual([]);

    const statusIds = checkOnboardStatus(stateDir).providers.map((p) => p.id);
    expect(statusIds).toEqual(["anthropic:a"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual([]);
  });

  it("removing a non-curated built-in provider's last account (groq) also leaves no :config row or pool id", async () => {
    writeAuthProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-anth" }, // secret-scan-ok -- inert test fixture
      "groq:default": { type: "api_key", provider: "groq", key: "test-groq" }, // secret-scan-ok -- inert test fixture
    });
    upsertProvider(
      {
        id: "groq",
        type: "openai_compat",
        baseUrl: "https://api.groq.com/openai/v1",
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
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["groq:default"],
      strategy: { kind: "inherit" },
    });
    reconcileAccountPoolMembership({ stateDir });

    const [ok] = await callRemove("groq:default", ["g1"]);
    expect(ok).toBe(true);
    expect(getProvider("groq")).toBeUndefined();

    reconcileAccountPoolMembership({ stateDir });
    expect(checkOnboardStatus(stateDir).providers.map((p) => p.id)).toEqual(["anthropic:a"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
    expect(readAccountPool("g1")?.accountOrder).toEqual([]);
  });

  it("keeps a keyless provider that never had an account untouched when another provider disconnects", async () => {
    writeAuthProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-anth" }, // secret-scan-ok -- inert test fixture
      "t1207-test:default": { type: "api_key", provider: "t1207-test", key: "test-custom" }, // secret-scan-ok -- inert test fixture
    });
    upsertProvider(
      {
        id: "t1207-test",
        type: "openai_compat",
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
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
      accountOrder: ["t1207-test:default"],
      strategy: { kind: "inherit" },
    });
    reconcileAccountPoolMembership({ stateDir });

    const [ok] = await callRemove("t1207-test:default", ["g1"]);
    expect(ok).toBe(true);
    reconcileAccountPoolMembership({ stateDir });
    expect(getProvider("ollama")).toBeDefined();
    expect(checkOnboardStatus(stateDir).providers.map((p) => p.id)).toEqual(["anthropic:a", "ollama:config"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a", "ollama:config"]);
  });

  it("never places cliproxy:config into Default Pool when pool reconciliation runs mid-remove", async () => {
    writeAuthProfiles({
      "anthropic:a": { type: "api_key", provider: "anthropic", key: "test-anth" }, // secret-scan-ok -- inert test fixture
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router" }, // secret-scan-ok -- inert test fixture
    });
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
    reconcileAccountPoolMembership({ stateDir });

    // Reproduce the 250 ms watcher race: after deleteAuthProfile removes cliproxy:default from
    // auth-profiles.json, providers.db still holds the cliproxy row while Vault cleanup awaits.
    let midRemovePlaced: Array<{ id: string; poolId: string }> | undefined;
    let sawProviderRowMidRemove = false;
    deleteVaultCredsMock.mockImplementationOnce(async () => {
      sawProviderRowMidRemove = getProvider("cliproxy") !== undefined;
      midRemovePlaced = reconcileAccountPoolMembership({ stateDir }).placed;
      return [];
    });

    const [ok] = await callRemove("cliproxy:default", [DEFAULT_ACCOUNT_POOL_ID]);
    expect(ok).toBe(true);
    expect(sawProviderRowMidRemove).toBe(true);
    expect(midRemovePlaced).toEqual([]);
    expect(getProvider("cliproxy")).toBeUndefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);

    // Post-remove reconcile also leaves no ghost cliproxy:config row.
    expect(reconcileAccountPoolMembership({ stateDir }).placed).toEqual([]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:a"]);
  });
});
