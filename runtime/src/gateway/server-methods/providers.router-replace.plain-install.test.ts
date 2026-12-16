/**
 * Plain-install router-key replace test:
 * 1. Single-pool install (Default Pool only, no named pools): connects the router through `providers.connect`,
 *    syncs its upstream Anthropic account through the real `syncAdapterAccounts` path (no hand-written profile,
 *    no manual `reconcileAccountPoolMembership`), replaces the router key through `providers.connect`, and verifies
 *    an ordinary Default-turn Anthropic key lookup (no `OUTSIDE_ANY_TURN`, no `poolId`) resolves and sends the new key.
 * 2. Pool-less install (no `routing.db` pools at all, fence never seen): verifies the same ordinary lookup resolves
 *    and sends the new key.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cliproxyPlugin, { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { syncAdapterAccounts } from "../../agents/auth-profiles/adapter-sync.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { resetDiscoveryCacheForTests } from "../../agents/providers/discovery-cache.js";
import { resolveOutboundTransport } from "../../agents/providers/outbound-transport.js";
import { resetRouterKeyRotationsForTests } from "../../agents/providers/router-key-rotation.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  clearAdapterSnapshotsForTests,
  clearVirtualAccountAdaptersForTests,
  getVirtualAccountAdapter,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { isPoolFenceSeen, resetRoutingDbDegradedWarnForTests } from "../../agents/routing/pool-fence-seen.js";
import { DEFAULT_ACCOUNT_POOL_ID, isPoolListFenced, listAccountPools } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { providersHandlers } from "./providers.js";

const mocks = vi.hoisted(() => ({
  vaultService: null as VaultService | null,
}));

vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return mocks.vaultService;
  },
  createVaultSecretRefResolver: (context: VaultAuthorizationContext) => async (ref: { id: string }) => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return (await mocks.vaultService.resolveForIntegration(context, ref.id)).toString("utf8");
  },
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

type RespondCall = [boolean, unknown?, { code: number; message: string; details?: Record<string, unknown> }?];

async function callProvidersConnect(params: Record<string, unknown>, client: unknown): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers["providers.connect"]({
    params,
    respond: respond as never,
    context: {} as never,
    client: client as never,
    req: { type: "req", id: "req-1", method: "providers.connect" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "plain-install cliproxy router replace test",
};

const operatorClient = {
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "player-one-control-ui", displayName: "Control UI" },
  },
};

const KEY_ONE = "cpa-plain-install-key-one-1111"; // secret-scan-ok: synthetic test fixture
const KEY_TWO = "cpa-plain-install-key-two-2222"; // secret-scan-ok: synthetic test fixture
const MGMT_KEY = "cpa-plain-install-mgmt-key-9999"; // secret-scan-ok: synthetic test fixture

async function startFakeRouter(acceptedClientKeys: Set<string>) {
  const seenWireAuth: Array<{ url: string; auth: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const auth = req.headers.authorization;
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined; // secret-scan-ok: header parse in fake router

    res.setHeader("content-type", "application/json");
    if (url === "/v8/management/credentials" || url === "/v0/management/auth-files") {
      if (token !== MGMT_KEY) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized management key" }));
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          files: [
            {
              name: "claude-a1.json",
              id: "ref-a1",
              auth_index: "ref-a1",
              provider: "claude",
              type: "claude",
              email: "plain@example.com",
              account: "plain@example.com",
              label: "plain@example.com",
              prefix: "a1",
              status: "active",
              disabled: false,
              unavailable: false,
            },
          ],
        }),
      );
      return;
    }

    if (url.startsWith("/v8/management/credentials/models") || url.startsWith("/v0/management/auth-files/models")) {
      if (token !== MGMT_KEY) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized management key" }));
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          models: [{ id: "claude-sonnet-5-5", owned_by: "anthropic" }],
        }),
      );
      return;
    }

    seenWireAuth.push({ url, auth });
    if (!token || !acceptedClientKeys.has(token)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.statusCode = 200;
    if (url === "/v1/models") {
      res.end(JSON.stringify({ object: "list", data: [{ id: "claude-sonnet-5-5", owned_by: "anthropic" }] }));
      return;
    }
    res.end(JSON.stringify({ id: "msg-1", type: "message", content: [{ type: "text", text: "ok" }] }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind fake router");
  }
  return {
    root: `http://127.0.0.1:${address.port}`,
    seenWireAuth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("plain-install cliproxy router-key replace", () => {
  let tmpDir: string;
  let agentDir: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let router: Awaited<ReturnType<typeof startFakeRouter>>;
  const prevEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-router-replace-plain-"));
    for (const key of [
      "PLAYER_ONE_HOME",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_AGENT_DIR",
      "PLAYER_ONE_AUTH_SINGLE_STORE",
      "PLAYER_ONE_CONFIG_PATH",
    ]) {
      prevEnv[key] = process.env[key];
    }
    process.env.PLAYER_ONE_HOME = tmpDir;
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    agentDir = resolvePlayerOneCanonicalAuthDir();
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    fs.mkdirSync(agentDir, { recursive: true });
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
    fs.writeFileSync(path.join(tmpDir, "1p.json"), JSON.stringify({}), "utf8");

    setProvidersDbPathForTests(path.join(tmpDir, "providers.sqlite"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    resetRoutingDbDegradedWarnForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    clearAdapterSnapshotsForTests();
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());

    vaultStore = new VaultStore({
      dbPath: path.join(tmpDir, "vault.sqlite"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    vaultService = new VaultService({ store: vaultStore });
    mocks.vaultService = vaultService;

    router = await startFakeRouter(new Set([KEY_ONE, KEY_TWO]));
  });

  afterEach(async () => {
    await router?.close();
    clearVirtualAccountAdaptersForTests();
    clearAdapterSnapshotsForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    resetRoutingDbDegradedWarnForTests();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    vaultStore.close();
    mocks.vaultService = null;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    recheckAuthSingleStoreEnabled();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function captureKey(title: string, value: string): Promise<VaultRef> {
    const item = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title,
        tags: ["provider", "cliproxy"],
        aliases: ["cliproxy", "cliproxy:default"],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: `provider-connect:cliproxy:${title}`,
          provider: "cliproxy",
          consumers: ["provider:cliproxy"],
        },
      },
      material: Buffer.from(value, "utf8"),
    });
    return { source: "vault", provider: "player-one", id: item.id };
  }

  it("resolves and sends the new router key on an ordinary Default-turn lookup on both a single-pool install and a pool-less install", async () => {
    // 1. Connect the router through the real providers.connect path (no hand-written profile, no manual reconcile).
    const firstRef = await captureKey("Plain install key one", KEY_ONE);
    const [ok1] = await callProvidersConnect(
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.root },
        credentialRef: firstRef,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok1).toBe(true);

    // Link the router's management key Vault item so real adapter sync can read /v0/management/auth-files.
    const mgmtRef = await captureKey("Plain install mgmt key", MGMT_KEY);
    const connectedRecord = getProvider("cliproxy")!;
    upsertProvider(
      {
        id: connectedRecord.id,
        type: connectedRecord.type,
        baseUrl: connectedRecord.baseUrl,
        api: connectedRecord.api,
        enabled: connectedRecord.enabled,
        discovery: connectedRecord.discovery,
        meta: { ...connectedRecord.meta, routerPanel: { managementKeyVaultItemId: mgmtRef.id } },
      },
      "operator",
    );

    // Sync upstream accounts through the real adapter-sync path.
    const syncResult = await syncAdapterAccounts({
      provider: "cliproxy",
      agentDir,
      adapter: getVirtualAccountAdapter("cliproxy")!,
      getProvider: () => getProvider("cliproxy"),
      resolveManagementKey: async () => ({
        ok: true,
        secret: MGMT_KEY,
        routerRoot: router.root,
      }),
    });
    expect(syncResult).toBeDefined();
    expect(syncResult?.added).toHaveLength(1);
    const syncedProfileId = syncResult?.added[0] ?? "";
    expect(syncedProfileId).toBe("anthropic:via:cliproxy:a1");

    // Verify single-pool state: Default Pool only, no named pools, fence never seen.
    const pools = listAccountPools();
    expect(pools.map((p) => p.id)).toEqual([DEFAULT_ACCOUNT_POOL_ID]);
    expect(pools[0]?.accountOrder).toContain(syncedProfileId);
    expect(isPoolFenceSeen()).toBe(false);
    expect(isPoolListFenced(undefined)).toBe(true);

    // Replace the router key through providers.connect (same router address -> rotated in place).
    const secondRef = await captureKey("Plain install key two", KEY_TWO);
    const [ok2, payload2] = await callProvidersConnect(
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.root },
        credentialRef: secondRef,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok2).toBe(true);
    expect(payload2).toMatchObject({ ok: true, rotated: true, profileId: "cliproxy:default" });

    async function runOrdinaryDefaultTurnLookupAndWireSend(): Promise<void> {
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      router.seenWireAuth.length = 0;

      // Ordinary Default-turn lookup (no OUTSIDE_ANY_TURN, no poolId) — both explicit profileId and provider-wide.
      const explicitResolved = await resolveApiKeyForProvider({
        provider: "anthropic",
        profileId: syncedProfileId,
        store,
        agentDir,
        cfg: {},
      });
      expect(explicitResolved.profileId).toBe(syncedProfileId);
      expect(explicitResolved.apiKey).toBe(KEY_TWO);

      const providerResolved = await resolveApiKeyForProvider({
        provider: "anthropic",
        store,
        agentDir,
        cfg: {},
      });
      expect(providerResolved.profileId).toBe(syncedProfileId);
      expect(providerResolved.apiKey).toBe(KEY_TWO);

      const transport = resolveOutboundTransport(store, syncedProfileId, "anthropic/claude-sonnet-5-5", "chat", {
        clientToken: explicitResolved.apiKey, // secret-scan-ok: runtime credential under test
      });
      expect(transport.ok && transport.mode === "virtual").toBe(true);
      if (!transport.ok || transport.mode !== "virtual") {
        throw new Error("expected virtual transport");
      }
      const wireRes = await transport.fetch(`${transport.baseUrl}/messages`, {
        method: "POST",
        headers: {
          ...transport.headers,
          Authorization: `Bearer ${transport.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: transport.wireModelId, messages: [] }),
      });
      expect(wireRes.status).toBe(200);
      expect(router.seenWireAuth.at(-1)?.auth).toBe(`Bearer ${KEY_TWO}`);
    }

    // Case 1: Single-pool install (Default Pool only, no named pools).
    await runOrdinaryDefaultTurnLookupAndWireSend();

    // Case 2: Pool-less install (no routing.db pools at all, fence never seen).
    closeRoutingStore();
    setRoutingDbPathForTests(path.join(tmpDir, "routing-poolless.db"));
    closePlayerOneDb();
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p-poolless.db"));
    resetRoutingDbDegradedWarnForTests();
    expect(listAccountPools()).toEqual([]);
    expect(isPoolFenceSeen()).toBe(false);
    expect(isPoolListFenced(undefined)).toBe(false);

    await runOrdinaryDefaultTurnLookupAndWireSend();
  });
});
