// T-1209 (Example Org, 9 Dec 2026): a key connected through `providers.connect` on an install with account pools was not
// in any pool when the connect's own discovery read its key. The key lookup reads the Default Pool's list, so it found
// no account, threw `Vault-backed credentials for provider "cliproxy" are unavailable.`, asked the router with no key,
// took a 401 and backed off for minutes. The connect now places the new account in its pool before that discovery.
// Real handler, real auth store, real routing.db and Vault; only the network discovery is driven here, because the
// runtime's own fetch and key resolver are off under vitest.
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin from "../../../extensions/cliproxy/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../../agents/models-config.providers.discovery.js";
import {
  getDiscoveredModels,
  providerDiscoveryNeedsKey,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
  resolveStoredProviderApiKey,
} from "../../agents/providers/discovery-cache.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { readPoolMembershipMarker } from "../../agents/routing/pool-membership.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { providersHandlers } from "./providers.js";

const mocks = vi.hoisted(() => ({ vaultService: null as VaultService | null }));

// The runtime's Vault, pointed at this test's store: the same calls `vault/runtime.ts` makes.
vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return mocks.vaultService;
  },
  createVaultSecretRefResolver: (context: VaultAuthorizationContext) => async (ref: { id: string }) =>
    (await mocks.vaultService!.resolveForIntegration(context, ref.id)).toString("utf8"),
}));

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([cliproxyPlugin]);

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "connect pool before discovery test",
};

/** A router that answers `/v1/models` 401 without the key and 200 with it, as providers.example.com does. */
async function startRouter(): Promise<{ baseUrl: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    seen.push(auth ? "key" : "none");
    if (req.url === "/v1/models" && auth === `Bearer ${ROUTER_KEY}`) {
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "claude-haiku-5-5", owned_by: "anthropic" }] }));
      return;
    }
    res.writeHead(401, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: "unauthorized" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected TCP address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    seen,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let root = "";
let agentDir = "";
let router: Awaited<ReturnType<typeof startRouter>>;
let vaultStore: VaultStore;
let keyErrors: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
  "PLAYER_ONE_TEST_ROUTING_DB",
] as const;

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  root = fs.mkdtempSync(path.join(os.tmpdir(), "connect-pool-before-discovery-"));
  agentDir = path.join(root, "agents", "default", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = root;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_TEST_ROUTING_DB = path.join(root, "routing.db");
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  vaultStore = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 9) },
      protection: "memory",
    }),
  });
  mocks.vaultService = new VaultService({ store: vaultStore });
  await mocks.vaultService.initialize();
  router = await startRouter();
  keyErrors = [];
  // Accounts already connected and pooled. `anthropic:c` was taken out of Default Pool on purpose and kept in G1.
  const key = (k: string) => ({ type: "api_key", provider: "anthropic", key: k }); // secret-scan-ok: inert fixture
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: { "anthropic:a": key("a"), "anthropic:b": key("b"), "anthropic:c": key("c") },
    }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:b", "anthropic:a"],
    strategy: { kind: "inherit" },
  });
  writeAccountPool({
    id: "g1",
    name: "G1",
    isDefault: false,
    accountOrder: ["anthropic:c"],
    strategy: { kind: "inherit" },
  });
  // As every install after its first boot (`server-startup.ts`): the one-time seed has run, so a connect takes the
  // placement branch (add target, else Default), not the seed.
  reconcileAccountPoolMembership({ stateDir: root });
  expect(readPoolMembershipMarker()).toBeDefined();
  expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:b", "anthropic:a"]);
});

afterEach(async () => {
  await refreshProviderDiscovery().catch(() => {});
  resetDiscoveryCacheForTests();
  await router.close();
  mocks.vaultService = null;
  vaultStore.close();
  clearRuntimeAuthProfileStoreSnapshots();
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** The key the operator types on the card (VaultField capture). */
async function capturedKey(title: string): Promise<VaultRef> {
  const item = await mocks.vaultService!.createItem(operatorCtx, {
    metadata: {
      kind: "api-key",
      title,
      tags: [],
      aliases: [],
      provenance: { sourceType: "user-prompt", sourceId: `user-prompt:${title}`, consumers: ["main"] } as never,
    },
    material: Buffer.from(ROUTER_KEY, "utf8"),
  });
  return { source: "vault", provider: "player-one", id: item.id };
}

async function readReplaceFingerprint(providerId: string): Promise<string | undefined> {
  const respond = vi.fn();
  await providersHandlers["providers.get"]({
    params: { id: providerId },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-get", method: "providers.get" },
    isWebchatConnect: () => false,
  });
  const [, payload] = respond.mock.calls[0] as [boolean, { replaceConfirm?: { fingerprint?: string } } | undefined];
  return payload?.replaceConfirm?.fingerprint;
}

async function connect(
  provider: Record<string, unknown>,
  credentialRef: VaultRef,
  options?: { acknowledgeReplace?: string },
): Promise<boolean> {
  const respond = vi.fn();
  await providersHandlers["providers.connect"]({
    params: {
      provider,
      credentialRef,
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
      ...(options?.acknowledgeReplace ? { acknowledgeReplace: options.acknowledgeReplace } : {}),
    },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "providers.connect" },
    isWebchatConnect: () => false,
  });
  const [ok, , error] = respond.mock.calls[0] as [boolean, unknown, { message?: string } | undefined];
  expect(error?.message).toBeUndefined();
  return ok;
}

/** The connect's discovery, as `realResolveApiKeys` and `discoverOpenAICompatibleLocalModels` run it outside vitest. */
async function discoverAsConnectDoes(providerId: string): Promise<void> {
  // Let the connect's own (vitest-inert) pass finish, so this pass is not folded into it.
  await refreshProviderDiscovery().catch(() => {});
  await refreshProviderDiscovery({
    // As `realResolveApiKeys`: a key that does not resolve is logged and the provider is asked with none.
    resolveApiKeys: async () => {
      try {
        const apiKey = await resolveStoredProviderApiKey({
          provider: providerId,
          cfg: {},
          store: ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }),
          agentDir,
        });
        return apiKey ? { [providerId]: { apiKey } } : {};
      } catch (error) {
        keyErrors.push(String(error));
        return {};
      }
    },
    discover: {
      ollama: async () => [],
      openaiCompat: async ({ baseUrl, apiKey, onFailure, onRawModels }) => {
        const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
        });
        if (!response.ok) {
          onFailure?.({ kind: "auth", status: response.status, detail: `HTTP ${response.status}` });
          return [];
        }
        const payload = (await response.json()) as { data?: unknown[] };
        const raw = (payload.data ?? [])
          .map((entry) => parseOpenAICompatModelEntry(entry))
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
        onRawModels?.(raw);
        return raw.map((entry) => discoveredModelFromRaw(entry));
      },
    },
  });
}

describe("providers.connect places a new key in its pool before its first discovery", () => {
  it("a router connected with a client key lists its models on the first discovery, with no 401 and no back-off", async () => {
    expect(
      await connect({ id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl }, await capturedKey("router key")),
    ).toBe(true);

    await discoverAsConnectDoes("cliproxy");

    expect(keyErrors).toEqual([]);
    expect(router.seen).toEqual(["key"]);
    expect(providerDiscoveryNeedsKey("cliproxy")).toBe(false);
    expect(getDiscoveredModels("cliproxy").map((model) => model.id)).toEqual(["claude-haiku-5-5"]);
  });

  it("any key-based custom endpoint does the same, not only a router", async () => {
    expect(
      await connect(
        { id: "lab-endpoint", type: "openai_compat", baseUrl: `${router.baseUrl}/v1` },
        await capturedKey("lab endpoint key"),
      ),
    ).toBe(true);

    await discoverAsConnectDoes("lab-endpoint");

    expect(keyErrors).toEqual([]);
    expect(router.seen).toEqual(["key"]);
    expect(providerDiscoveryNeedsKey("lab-endpoint")).toBe(false);
    expect(getDiscoveredModels("lab-endpoint").map((model) => model.id)).toEqual(["claude-haiku-5-5"]);
  });

  it("appends only the new account: existing order kept, an account taken out of a pool on purpose stays out", async () => {
    await connect({ id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl }, await capturedKey("router key"));

    const profileId = Object.keys(ensureAuthProfileStore(agentDir).profiles).find((id) => id.startsWith("cliproxy:"));
    expect(profileId).toBeDefined();
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:b", "anthropic:a", profileId]);
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:c"]);
  });

  it("a second connect of the same key, and a reconnect, leave pool membership as it was", async () => {
    const ref = await capturedKey("router key");
    await connect({ id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl }, ref);
    const defaultAfterFirst = readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder;
    const g1AfterFirst = readAccountPool("g1")?.accountOrder;

    await connect({ id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl }, ref, {
      acknowledgeReplace: await readReplaceFingerprint("cliproxy"),
    });
    await connect(
      { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      await capturedKey("router key again"),
      { acknowledgeReplace: await readReplaceFingerprint("cliproxy") },
    );

    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(defaultAfterFirst);
    expect(readAccountPool("g1")?.accountOrder).toEqual(g1AfterFirst);
  });
});
