import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { setAccountOwnerBilling, setModelOwnerBilling } from "../../agents/auth-profiles/owner-billing.js";
import { setAuthProfileOrder } from "../../agents/auth-profiles/profiles.js";
import { isPlaceStepOpen, providerRoutability } from "../../agents/auth-profiles/routability.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import type { VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import { resetDiscoveryCacheForTests } from "../../agents/providers/discovery-cache.js";
import { resolveOutboundTransport } from "../../agents/providers/outbound-transport.js";
import {
  beginRouterKeyRotation,
  currentRouterKeyFor,
  resetRouterKeyRotationsForTests,
  resolveRouterKeyState,
} from "../../agents/providers/router-key-rotation.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { readAccountPool, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../agents/turn-origin.js";
import { resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { accountConsentedForHarnessPool } from "../harness-pool/effective-pool.js";
import { readHarnessPoolRecordStrict, writeHarnessPoolRecord } from "../harness-pool/list-store.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import { isSameCliProxyRouterAddress, readRouterPanelMeta, withRouterPanelMeta } from "../router-panel/config.js";
import { providerPlacesHandlers } from "./providers-places.js";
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

type RespondCall = [boolean, unknown?, { code: number; message: string; details?: Record<string, unknown> }?];

async function call(method: string, params: Record<string, unknown>, client: unknown = null): Promise<RespondCall> {
  const respond = vi.fn();
  await (providersHandlers[method] ?? providerPlacesHandlers[method])({
    params,
    respond: respond as never,
    context: {} as never,
    client: client as never,
    req: { type: "req", id: "req-1", method },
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
  purpose: "cliproxy same-address rotation test",
};

const operatorClient = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, displayName: "Control UI" },
  },
};

const agentLoopbackClient = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      mode: "backend",
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
    },
  },
};

type FakeRouter = {
  baseUrl: string;
  port: number;
  seenAuthHeaders: Array<{ url: string; auth: string | undefined }>;
  close: () => Promise<void>;
};

async function startFakeRouter(acceptedKeys: Set<string>): Promise<FakeRouter> {
  const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    seenAuthHeaders.push({ url: req.url ?? "", auth });
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined; // secret-scan-ok: header parse
    if (!token || !acceptedKeys.has(token)) {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") {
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
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    seenAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("isSameCliProxyRouterAddress normalisation (T-1212 PR 2)", () => {
  it("treats canonical equivalent CLIProxyAPI URLs as the same router", () => {
    expect(isSameCliProxyRouterAddress("https://router.example.com/v1", "https://ROUTER.EXAMPLE.COM:443/v1/")).toBe(
      true,
    );
    expect(isSameCliProxyRouterAddress("https://router.example.com", "https://router.example.com/openai/v1")).toBe(
      true,
    );
    expect(
      isSameCliProxyRouterAddress("https://router.example.com/cpa/v1/", "https://router.example.com/cpa/v1/messages"),
    ).toBe(true);
    expect(isSameCliProxyRouterAddress("http://127.0.0.1:8317", "http://127.0.0.1:8317/v1/")).toBe(true);
    expect(isSameCliProxyRouterAddress("http://127.0.0.1:80/v1", "http://127.0.0.1")).toBe(true);
  });

  it("fails closed for distinct hosts, ports, schemes, path prefixes, path case, localhost vs 127.0.0.1, query/fragment, userinfo, and missing URLs", () => {
    expect(isSameCliProxyRouterAddress("https://router-a.example.com", "https://router-b.example.com")).toBe(false);
    expect(isSameCliProxyRouterAddress("http://127.0.0.1:8317", "http://127.0.0.1:8318")).toBe(false);
    expect(isSameCliProxyRouterAddress("http://router.example.com", "https://router.example.com")).toBe(false);
    expect(isSameCliProxyRouterAddress("http://localhost:8317", "http://127.0.0.1:8317")).toBe(false);
    expect(isSameCliProxyRouterAddress("https://router.example.com/a/v1", "https://router.example.com/b/v1")).toBe(
      false,
    );
    expect(
      isSameCliProxyRouterAddress("https://router.example.com/Team/v1", "https://router.example.com/team/v1"),
    ).toBe(false);
    expect(isSameCliProxyRouterAddress("https://router.example.com/v1", "https://router.example.com/v1?x=1")).toBe(
      false,
    );
    expect(isSameCliProxyRouterAddress("https://router.example.com/v1", "https://router.example.com/v1#frag")).toBe(
      false,
    );
    expect(isSameCliProxyRouterAddress("https://user:pw@router.example.com", "https://router.example.com")).toBe(false);
    expect(isSameCliProxyRouterAddress(undefined, "https://router.example.com")).toBe(false);
    expect(isSameCliProxyRouterAddress("https://router.example.com", undefined)).toBe(false);
  });
});

describe("providers.connect same-address CLIProxyAPI in-place rotation (T-1212 PR 2)", () => {
  let tmpDir: string;
  let agentDir: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let routerA: FakeRouter;
  const prevEnv: Record<string, string | undefined> = {};

  const KEY_ONE = "cpa-fake-rot-key-one-1111"; // secret-scan-ok: synthetic test fixture
  const KEY_TWO = "cpa-fake-rot-key-two-2222"; // secret-scan-ok: synthetic test fixture
  const KEY_THREE = "cpa-fake-rot-key-three-3333"; // secret-scan-ok: synthetic test fixture

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-router-rotation-"));
    agentDir = path.join(tmpDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    for (const key of [
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_AGENT_DIR",
      "PLAYER_ONE_AUTH_SINGLE_STORE",
      "PLAYER_ONE_CONFIG_PATH",
    ]) {
      prevEnv[key] = process.env[key];
    }
    process.env.PLAYER_ONE_STATE_DIR = tmpDir;
    process.env.PLAYER_ONE_AGENT_DIR = agentDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(tmpDir, "1p.json");
    fs.writeFileSync(path.join(tmpDir, "1p.json"), JSON.stringify({}), "utf8");

    setProvidersDbPathForTests(path.join(tmpDir, "providers.sqlite"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.sqlite"));
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    resetRunTurnOriginsForTest();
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

    routerA = await startFakeRouter(new Set([KEY_ONE, KEY_TWO, KEY_THREE]));
  });

  afterEach(async () => {
    await routerA.close();
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    resetRunTurnOriginsForTest();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vaultStore.close();
    mocks.vaultService = null;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function captureKey(
    title: string,
    value: string,
    provider = "cliproxy",
  ): Promise<{ id: string; ref: VaultRef }> {
    const item = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title,
        tags: ["provider", provider],
        aliases: [provider, `${provider}:default`],
        provenance: {
          sourceType: "provider-ui-capture",
          sourceId: `provider-connect:${provider}:${title}`,
          provider,
          consumers: [`provider:${provider}`],
        },
      },
      material: Buffer.from(value, "utf8"),
    });
    return {
      id: item.id,
      ref: { source: "vault", provider: "player-one", id: item.id },
    };
  }

  async function seedFullRouterState(firstRef: VaultRef): Promise<{ customPoolId: string }> {
    await updateAuthProfileStoreWithLock({
      agentDir,
      accountWrite: true,
      updater: (store) => {
        const makeVirtual = (prefix: string): VirtualAccountCredential => ({
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...firstRef },
          accountKind: "subscription",
          servedModels: ["claude-sonnet-5-5"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix,
            ref: `anthropic-${prefix}.json`,
            label: "CLIProxyAPI",
          },
        });
        store.profiles["anthropic:via:cliproxy:a1"] = makeVirtual("a1");
        store.profiles["anthropic:via:cliproxy:a2"] = makeVirtual("a2");
        store.accountPlace = {
          ...store.accountPlace,
          "cliproxy:default": "not_routable",
          "anthropic:via:cliproxy:a1": "routable",
          "anthropic:via:cliproxy:a2": "routable",
        };
        store.accountKindPlaces = {
          ...store.accountKindPlaces,
          "cliproxy:default": { places: { judgement: "routable", embedding: "not_routable" } },
          "anthropic:via:cliproxy:a1": { places: { judgement: "routable" } },
        };
        return true;
      },
    });
    await setAuthProfileOrder({
      agentDir,
      provider: "anthropic",
      order: ["anthropic:via:cliproxy:a2", "anthropic:via:cliproxy:a1"],
    });
    const billingRes = await setAccountOwnerBilling({
      agentDir,
      profileId: "cliproxy:default",
      mode: "flat_rate",
      setBy: { by: "operator" },
    });
    expect(billingRes.ok).toBe(true);
    const modelBillingRes = await setModelOwnerBilling({
      agentDir,
      profileId: "cliproxy:default",
      modelId: "claude-sonnet-5-5",
      mode: "free",
      setBy: { by: "operator" },
    });
    expect(modelBillingRes.ok).toBe(true);

    const customPool = writeAccountPool({
      id: "claude-pool",
      name: "Claude Pool",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2", "anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    const row = getProvider("cliproxy")!;
    upsertProvider(
      {
        ...row,
        meta: withRouterPanelMeta(row.meta, {
          managementKeyVaultItemId: "mgmt-vault-item-1",
          nextAccountNumber: 3,
          namingConsent: {
            routerRoot: routerA.baseUrl,
            managementKeyVaultItemId: "mgmt-vault-item-1",
          },
        }),
      },
      "operator",
    );
    return { customPoolId: customPool.id };
  }

  it("rotates in place without acknowledgeReplace on the same address (including rawBaseChanged without /v1) and preserves places, order, billing, pools, and management link", async () => {
    const first = await captureKey("Key 1", KEY_ONE);
    const [ok1] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: first.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok1).toBe(true);

    const { customPoolId } = await seedFullRouterState(first.ref);

    // Simulate a legacy stored baseUrl WITHOUT `/v1` (tests the rawBaseChanged bug fix directly).
    const beforeRow = getProvider("cliproxy")!;
    upsertProvider({ ...beforeRow, baseUrl: routerA.baseUrl }, "operator");
    expect(getProvider("cliproxy")?.baseUrl).toBe(routerA.baseUrl);

    // Save KEY_TWO using equivalent URL variant (`<root>/openai/v1/`) with NO acknowledgeReplace.
    const second = await captureKey("Key 2", KEY_TWO);
    const [ok2, payload2] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: `${routerA.baseUrl}/openai/v1/` },
        credentialRef: second.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok2).toBe(true);
    expect(payload2).toMatchObject({
      ok: true,
      rotated: true,
      profileId: "cliproxy:default",
      provider: "cliproxy",
      baseUrl: `${routerA.baseUrl}/v1`,
    });

    // Places, order, billing, pools, and management key link are ALL preserved untouched.
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(store.accountPlace?.["cliproxy:default"]).toBe("not_routable");
    expect(store.accountKindPlaces?.["cliproxy:default"]).toEqual({
      places: { judgement: "routable", embedding: "not_routable" },
    });
    expect(store.order?.anthropic).toEqual(["anthropic:via:cliproxy:a2", "anthropic:via:cliproxy:a1"]);
    expect(store.ownerBilling?.["cliproxy:default"]?.default?.mode).toBe("flat_rate");
    expect(store.ownerBilling?.["cliproxy:default"]?.models?.["claude-sonnet-5-5"]?.mode).toBe("free");
    expect(readAccountPool(customPoolId)?.accountOrder).toEqual([
      "anthropic:via:cliproxy:a2",
      "anthropic:via:cliproxy:a1",
    ]);
    expect(readAccountPool("default")?.accountOrder).toEqual([
      "anthropic:via:cliproxy:a1",
      "anthropic:via:cliproxy:a2",
    ]);
    const panelMeta = readRouterPanelMeta(getProvider("cliproxy")?.meta);
    expect(panelMeta?.managementKeyVaultItemId).toBe("mgmt-vault-item-1");
    expect(panelMeta?.namingConsent).toEqual({
      routerRoot: routerA.baseUrl,
      managementKeyVaultItemId: "mgmt-vault-item-1",
    });

    // In-flight holder of KEY_ONE swaps to KEY_TWO on the wire (was NOT retired with no successor by rawBaseChanged!).
    expect(currentRouterKeyFor(KEY_ONE, "cliproxy:default")).toBe(KEY_TWO);
    const transport = resolveOutboundTransport(
      store,
      "anthropic:via:cliproxy:a1",
      "anthropic/claude-sonnet-5-5",
      "chat",
      { clientToken: KEY_ONE }, // secret-scan-ok: in-flight held key
    );
    expect(transport.ok && transport.mode === "virtual").toBe(true);
    if (!transport.ok || transport.mode !== "virtual") {
      throw new Error("expected virtual transport");
    }
    routerA.seenAuthHeaders.length = 0;
    const res = await transport.fetch(`${transport.baseUrl}/messages`, {
      method: "POST",
      headers: { ...transport.headers, Authorization: `Bearer ${transport.token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: transport.wireModelId, messages: [] }),
    });
    expect(res.status).toBe(200);
    expect(routerA.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_TWO}`);
  });

  it.each([
    { way: "the page's connect", method: "providers.connect" },
    { way: "providers.set", method: "providers.set" },
  ])(
    "a router moved to another address by $way asks for Allow again, and the same address asks nothing",
    async ({ method }) => {
      const ROUTER = "cliproxy:default";
      const COPIES = ["anthropic:via:cliproxy:a1", "anthropic:via:cliproxy:a2"];
      const connect = async (
        baseUrl: string,
        key: string,
        title: string,
        who: unknown,
        acknowledgeReplace?: string,
      ) => {
        const captured = await captureKey(title, key);
        return await call(
          "providers.connect",
          {
            provider: { id: "cliproxy", type: "cliproxy", baseUrl },
            credentialRef: captured.ref,
            projectId: "project-a",
            requestedBy: "main",
            ...(acknowledgeReplace ? { acknowledgeReplace } : {}),
          },
          who,
        );
      };
      const set = async (baseUrl: string) =>
        await call(
          "providers.set",
          { provider: { id: "cliproxy", type: "cliproxy", baseUrl, api: "openai-completions", discovery: false } },
          operatorClient,
        );
      const read = () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const answers = () => {
        const { accountPlace, accountKindPlaces, accountYes } = read();
        return structuredClone({ accountPlace, accountKindPlaces, accountYes });
      };
      const harnessYes = () => {
        const result = readHarnessPoolRecordStrict("claude");
        return result.status === "present"
          ? result.record.accounts.find((account) => account.profileId === ROUTER)?.yes
          : undefined;
      };

      expect((await connect(routerA.baseUrl, KEY_ONE, "Key 1", operatorClient))[0]).toBe(true);
      const stored = read().profiles[ROUTER];
      await seedFullRouterState(stored?.type === "api_key" ? (stored.keyRef as VaultRef) : ({} as VaultRef));
      upsertProvider({ ...getProvider("cliproxy")!, meta: undefined }, "operator");
      const yes = { by: "operator", at: 1, via: "page", phrase: "pay_per_use" } as const;
      await updateAuthProfileStoreWithLock({
        agentDir,
        updater: (store) => {
          store.accountPlace = { ...store.accountPlace, [ROUTER]: "routable" };
          store.accountYes = { ...store.accountYes, [ROUTER]: { chat: yes } };
          return true;
        },
      });
      writeHarnessPoolRecord("claude", {
        accounts: [{ profileId: ROUTER, yes: { at: 1, via: "page", phrase: "pay_per_use" } }],
      });
      const before = answers();
      expect(harnessYes()).toBeDefined();

      // The same address in other spellings, and a new key on it.
      for (const same of [`${routerA.baseUrl}/`, routerA.baseUrl.replace("http:", "HTTP:"), `${routerA.baseUrl}/v1/`]) {
        expect((await set(same))[0]).toBe(true);
      }
      expect((await connect(routerA.baseUrl, KEY_TWO, "Key 2", operatorClient))[0]).toBe(true);
      expect(answers()).toEqual(before);
      expect(harnessYes()).toBeDefined();

      const elsewhere = "http://127.0.0.1:19419";
      if (method === "providers.set") {
        expect((await set(`${elsewhere}/v1`))[0]).toBe(true);
      } else {
        const [, got] = await call("providers.get", { id: "cliproxy" }, operatorClient);
        const fingerprint = (got as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
        const [ok, , error] = await connect(elsewhere, KEY_THREE, "Key 3", operatorClient, fingerprint);
        expect({ ok, message: error?.message }).toEqual({ ok: true, message: undefined });
      }
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${elsewhere}/v1`);

      const held = read();
      for (const profileId of [ROUTER, ...COPIES]) {
        expect(isPlaceStepOpen(held, profileId)).toBe(true);
        expect(held.accountPlace?.[profileId]).toBe("not_routable");
        expect(held.accountYes?.[profileId]).toBeUndefined();
        expect(accountConsentedForHarnessPool({ store: held, profileId, record: undefined })).toBe(false);
      }
      expect(providerRoutability({ store: held, provider: "anthropic", kind: "chat" })).toMatchObject({
        routable: false,
      });
      expect(harnessYes()).toBeUndefined();

      // Only the operator answers, for each account.
      const allow = { profileId: COPIES[0], kind: "chat", place: "routable", shown: "in_your_plan" };
      expect((await call("providers.setAccountPlace", allow, agentLoopbackClient))[0]).toBe(false);
      expect((await call("providers.setAccountPlace", allow, operatorClient))[0]).toBe(true);
      const after = read();
      expect(isPlaceStepOpen(after, COPIES[0])).toBe(false);
      expect(accountConsentedForHarnessPool({ store: after, profileId: COPIES[0], record: undefined })).toBe(true);
      expect(isPlaceStepOpen(after, COPIES[1])).toBe(true);
      expect(isPlaceStepOpen(after, ROUTER)).toBe(true);
    },
  );

  it("only the operator changes a connected router's address; an agent still gives it a new key", async () => {
    const first = await captureKey("Key 1", KEY_ONE);
    const connectAs = async (client: unknown, baseUrl: string, ref: VaultRef, acknowledgeReplace?: string) =>
      await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl },
          credentialRef: ref,
          projectId: "project-a",
          requestedBy: "main",
          ...(acknowledgeReplace ? { acknowledgeReplace } : {}),
        },
        client,
      );
    // A first connection is open to an agent.
    expect((await connectAs(agentLoopbackClient, routerA.baseUrl, first.ref))[0]).toBe(true);
    const before = structuredClone(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }));

    const elsewhere = "http://127.0.0.1:19420";
    const second = await captureKey("Key 2", KEY_TWO);
    const [, got] = await call("providers.get", { id: "cliproxy" }, operatorClient);
    const fingerprint = (got as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
    expect(fingerprint).toBeTruthy();
    for (const client of [agentLoopbackClient, null]) {
      const [ok, , error] = await connectAs(client, elsewhere, second.ref, fingerprint);
      expect(ok).toBe(false);
      expect(error?.message).toContain("the operator's to change (Admin → Accounts & Pools, the router's address)");
      expect(error?.details?.routerReplaceConfirm).toBeUndefined();
      for (const provider of [
        { id: "cliproxy", type: "cliproxy", baseUrl: `${elsewhere}/v1`, api: "openai-completions" },
        { id: "cliproxy", type: "cliproxy", api: "openai-completions" },
        { id: "cliproxy", type: "openai_compat", baseUrl: `${elsewhere}/v1`, api: "openai-completions" },
      ]) {
        const [setOk, , setError] = await call("providers.set", { provider }, client);
        expect(setOk).toBe(false);
        expect(setError?.message).toContain(
          "the operator's to change (Admin → Accounts & Pools, the router's address)",
        );
      }
    }
    expect(getProvider("cliproxy")?.baseUrl).toBe(`${routerA.baseUrl}/v1`);
    expect(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).profiles).toEqual(before.profiles);

    // With a management key linked, the answer names the place too.
    const row = getProvider("cliproxy")!;
    const linked = withRouterPanelMeta(row.meta, { managementKeyVaultItemId: "mgmt-vault-item-1" });
    upsertProvider({ ...row, meta: linked }, "operator");
    const moved = { id: "cliproxy", type: "cliproxy", baseUrl: `${elsewhere}/v1`, api: "openai-completions" };
    for (const [ok, , error] of [
      await connectAs(agentLoopbackClient, elsewhere, second.ref, fingerprint),
      await call("providers.set", { provider: moved }, agentLoopbackClient),
    ]) {
      expect(ok).toBe(false);
      expect(error?.message).toContain("Admin → Accounts & Pools, where the router's address is in its Settings");
    }
    upsertProvider({ ...row }, "operator");

    expect((await connectAs(agentLoopbackClient, `${routerA.baseUrl}/v1/`, second.ref))[0]).toBe(true);
    expect((await connectAs(operatorClient, elsewhere, second.ref))[2]?.details?.routerReplaceConfirm).toBeDefined();
  });

  it("enforces owner-authority boundary for ownerBilling on same-address rotation (owner agent keeps; non-owner and non-cliproxy clear)", async () => {
    const first = await captureKey("Key 1", KEY_ONE);
    await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: first.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    await seedFullRouterState(first.ref);

    // 1. Agent turn CARRYING server-resolved owner authority (`senderIsOwner: true`) on same address KEEPS ownerBilling.
    const releaseOwnerRun = holdRunTurnOrigin(
      "run-owner-1",
      { origin: "operator", passedOn: false },
      "agent:main:main",
      { unattended: false, outside: false },
      { senderIsOwner: true },
    );
    try {
      const k2 = await captureKey("Owner agent key 2", KEY_TWO);
      const [okOwner, payloadOwner] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: `${routerA.baseUrl}/v1` },
          credentialRef: k2.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-owner-1",
        },
        agentLoopbackClient,
      );
      expect(okOwner).toBe(true);
      expect(payloadOwner).toMatchObject({ rotated: true });
      const storeAfterOwner = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterOwner.ownerBilling?.["cliproxy:default"]?.default?.mode).toBe("flat_rate");
      expect(storeAfterOwner.ownerBilling?.["cliproxy:default"]?.models?.["claude-sonnet-5-5"]?.mode).toBe("free");
    } finally {
      releaseOwnerRun();
    }

    // 2. Agent turn WITHOUT owner authority (`senderIsOwner: false`) on same address CLEARS ownerBilling (P2-3 intact).
    const releaseNonOwnerRun = holdRunTurnOrigin(
      "run-non-owner-1",
      { origin: "contact", passedOn: false },
      "agent:main:whatsapp:contact-1",
      { unattended: false, outside: true },
      { senderIsOwner: false },
    );
    try {
      const k3 = await captureKey("Non-owner agent key 3", KEY_THREE);
      const [okNonOwner] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: k3.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:whatsapp:contact-1",
          requestedRunId: "run-non-owner-1",
        },
        agentLoopbackClient,
      );
      expect(okNonOwner).toBe(true);
      const storeAfterNonOwner = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterNonOwner.ownerBilling?.["cliproxy:default"]).toBeUndefined();
    } finally {
      releaseNonOwnerRun();
    }

    // 3. Re-set billing, then verify an owner-authority agent can't move to a DIFFERENT router, and billing stays.
    // (Unlink management key first so the answer isn't LINKED_ROUTER_OPERATOR_ONLY_MESSAGE.)
    const row = getProvider("cliproxy")!;
    upsertProvider({ ...row, meta: undefined }, "operator");
    await setAccountOwnerBilling({
      agentDir,
      profileId: "cliproxy:default",
      mode: "flat_rate",
      setBy: { by: "operator" },
    });
    const releaseOwnerMove = holdRunTurnOrigin(
      "run-owner-move",
      { origin: "operator", passedOn: false },
      "agent:main:main",
      { unattended: false, outside: false },
      { senderIsOwner: true },
    );
    try {
      const [, getPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fp = (getPayload as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const kMove = await captureKey("Different router key", KEY_ONE);
      const [okMove] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: "http://127.0.0.1:19418" },
          credentialRef: kMove.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-owner-move",
          acknowledgeReplace: fp,
        },
        agentLoopbackClient,
      );
      expect(okMove).toBe(false);
      const storeAfterMove = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterMove.ownerBilling?.["cliproxy:default"]?.default?.mode).toBe("flat_rate");
    } finally {
      releaseOwnerMove();
    }

    // 4. Non-CLIProxyAPI custom provider: owner-authority agent connect STILL clears ownerBilling (P2-3 unchanged).
    const customK1 = await captureKey("Custom key 1", KEY_ONE, "my-custom");
    await call(
      "providers.connect",
      {
        provider: { id: "my-custom", type: "openai_compat", baseUrl: `${routerA.baseUrl}/v1` },
        credentialRef: customK1.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    await setAccountOwnerBilling({
      agentDir,
      profileId: "my-custom:default",
      mode: "flat_rate",
      setBy: { by: "operator" },
    });
    const releaseOwnerCustom = holdRunTurnOrigin(
      "run-owner-custom",
      { origin: "operator", passedOn: false },
      "agent:main:main",
      { unattended: false, outside: false },
      { senderIsOwner: true },
    );
    try {
      const customK2 = await captureKey("Custom key 2", KEY_TWO, "my-custom");
      const [okCustom] = await call(
        "providers.connect",
        {
          provider: { id: "my-custom", type: "openai_compat", baseUrl: `${routerA.baseUrl}/v1` },
          credentialRef: customK2.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-owner-custom",
        },
        agentLoopbackClient,
      );
      expect(okCustom).toBe(true);
      const storeAfterCustom = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      expect(storeAfterCustom.ownerBilling?.["my-custom:default"]).toBeUndefined();
    } finally {
      releaseOwnerCustom();
    }
  });

  it("fails closed (clears ownerBilling) for non-admin loopback, mismatched session or agent, released/missing run, and platform callers even during a live owner run", async () => {
    const first = await captureKey("Initial key", KEY_ONE);
    await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: first.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );

    const seedBilling = async () => {
      await setAccountOwnerBilling({
        agentDir,
        profileId: "cliproxy:default",
        mode: "flat_rate",
        setBy: { by: "operator" },
      });
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"]?.default
          ?.mode,
      ).toBe("flat_rate");
    };

    const nonAdminGatewayClient = {
      connect: {
        role: "operator",
        scopes: ["operator.write", "operator.read"],
        client: {
          id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
          mode: "backend",
          displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
        },
      },
    };
    const platformLoopbackClient = {
      ...agentLoopbackClient,
      internal: { platformCaller: true },
    };

    const releaseLiveOwner = holdRunTurnOrigin(
      "run-live-owner-guard",
      { origin: "operator", passedOn: false },
      "agent:main:main",
      { unattended: false, outside: false },
      { senderIsOwner: true },
    );

    try {
      // (A) Non-admin gateway-client with write scopes presenting a live owner run -> clears ownerBilling (pins ADMIN_SCOPE guard).
      await seedBilling();
      const refA = await captureKey("Key A", KEY_TWO);
      const [okA] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: refA.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-live-owner-guard",
        },
        nonAdminGatewayClient,
      );
      expect(okA).toBe(true);
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
      ).toBeUndefined();

      // (B) Live owner runId presented with a different requestedFrom session -> clears ownerBilling (pins held.sessionKey === session).
      await seedBilling();
      const refB = await captureKey("Key B", KEY_THREE);
      const [okB] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: refB.ref,
          projectId: "project-a",
          requestedBy: "other",
          requestedFrom: "agent:other:main",
          requestedRunId: "run-live-owner-guard",
        },
        agentLoopbackClient,
      );
      expect(okB).toBe(true);
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
      ).toBeUndefined();

      // (C) Live owner runId and matching requestedFrom, but requestedBy names a different agent -> clears ownerBilling (pins parseAgentSessionKey match).
      await seedBilling();
      const refC = await captureKey("Key C", KEY_ONE);
      const [okC] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: refC.ref,
          projectId: "project-a",
          requestedBy: "other",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-live-owner-guard",
        },
        agentLoopbackClient,
      );
      expect(okC).toBe(true);
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
      ).toBeUndefined();

      // (D1) Missing requestedRunId -> clears ownerBilling.
      await seedBilling();
      const refD1 = await captureKey("Key D1", KEY_TWO);
      const [okD1] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: refD1.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
        },
        agentLoopbackClient,
      );
      expect(okD1).toBe(true);
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
      ).toBeUndefined();

      // (E) Platform caller even with admin scopes and live owner run -> clears ownerBilling.
      await seedBilling();
      const refE = await captureKey("Key E", KEY_THREE);
      const [okE] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: refE.ref,
          projectId: "project-a",
          requestedBy: "main",
          requestedFrom: "agent:main:main",
          requestedRunId: "run-live-owner-guard",
        },
        platformLoopbackClient,
      );
      expect(okE).toBe(true);
      expect(
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
      ).toBeUndefined();
    } finally {
      releaseLiveOwner();
    }

    // (D2) Released owner runId -> clears ownerBilling.
    await seedBilling();
    const refD2 = await captureKey("Key D2", KEY_ONE);
    const [okD2] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: refD2.ref,
        projectId: "project-a",
        requestedBy: "main",
        requestedFrom: "agent:main:main",
        requestedRunId: "run-live-owner-guard",
      },
      agentLoopbackClient,
    );
    expect(okD2).toBe(true);
    expect(
      ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).ownerBilling?.["cliproxy:default"],
    ).toBeUndefined();
  });

  it("refuses concurrent pasted rotation while a minted rotation holds the lock, and preserves P3-5 retired prints after A -> B + same-key reconnect on B", async () => {
    const KEY_B = "cpa-fake-rot-key-b-4444"; // secret-scan-ok: synthetic test fixture
    const routerB = await startFakeRouter(new Set([KEY_B]));
    try {
      const first = await captureKey("A key", KEY_ONE);
      await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: first.ref,
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );

      // Concurrent rotation lock refusal.
      const release = beginRouterKeyRotation("cliproxy:default");
      expect(release).toBeTypeOf("function");
      try {
        const raced = await captureKey("Raced key", KEY_TWO);
        const [racedOk, , racedErr] = await call(
          "providers.connect",
          {
            provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
            credentialRef: raced.ref,
            projectId: "project-a",
            requestedBy: "main",
          },
          operatorClient,
        );
        expect(racedOk).toBe(false);
        expect(racedErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
        expect(racedErr?.details?.safeToDiscardCredentialRef).toBe(true);
        expect(racedErr?.details?.code).toBe("rotation_in_progress");
      } finally {
        release?.();
      }

      // Move A(KEY_ONE) -> B(KEY_B).
      const [, getPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fp = (getPayload as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyBRef = await captureKey("B key", KEY_B);
      const [moveOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyBRef.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fp,
        },
        operatorClient,
      );
      expect(moveOk).toBe(true);
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });

      // Same-router same-key reconnect on B(KEY_B) (P3-5): KEY_ONE MUST STILL be retired_no_successor!
      const keyBRef2 = await captureKey("B key re-saved", KEY_B);
      const [reconnectOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyBRef2.ref,
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
      expect(reconnectOk).toBe(true);
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });

      // Wire check: in-flight run holding KEY_ONE fails closed and router B never receives KEY_ONE.
      await updateAuthProfileStoreWithLock({
        agentDir,
        accountWrite: true,
        updater: (store) => {
          const virtualCred: VirtualAccountCredential = {
            type: "api_key",
            provider: "anthropic",
            keyRef: { ...keyBRef2.ref },
            accountKind: "subscription",
            servedModels: ["claude-sonnet-5-5"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "anthropic-a1.json",
              label: "CLIProxyAPI",
            },
          };
          store.profiles["anthropic:via:cliproxy:a1"] = virtualCred;
          return true;
        },
      });
      routerB.seenAuthHeaders.length = 0;
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const transport = resolveOutboundTransport(
        store,
        "anthropic:via:cliproxy:a1",
        "anthropic/claude-sonnet-5-5",
        "chat",
        { clientToken: KEY_ONE }, // secret-scan-ok: stale key from router A
      );
      expect(transport.ok).toBe(false);
      expect(routerB.seenAuthHeaders).toHaveLength(0);
    } finally {
      await routerB.close();
    }
  });
});
