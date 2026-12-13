import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccountOwnerBilling } from "../../agents/auth-profiles/owner-billing.js";
import { setAuthProfileOrder } from "../../agents/auth-profiles/profiles.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import { currentRouterKeyFor, resetRouterKeyRotationsForTests } from "../../agents/providers/router-key-rotation.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { storeRouterMintedClientKey } from "../../vault/provider-credentials.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { isAdminOnlyMethod } from "../method-scopes.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "../server-methods/types.js";
import { withRouterPanelMeta } from "./config.js";
import { rotateRouterMintedClientKeyInPlace } from "./rotate-client-key.js";
import { createRouterPanelRpcHandlers } from "./rpc.js";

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

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat", displayName: "Control UI" },
  },
} as unknown as GatewayClient;

const AGENT_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME },
  },
} as unknown as GatewayClient;

const NODE_CLIENT = {
  connect: {
    role: "node",
    scopes: [],
    client: { id: "sidekick-node", mode: "node", displayName: "Sidekick" },
  },
} as unknown as GatewayClient;

const APP_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: { id: "arc-app-client", mode: "ui", displayName: "Arc App" },
  },
  internal: {
    app: {
      source: "arc",
      name: "third-party-app",
      scopeProjectId: "project-a",
      credential: "appcred_test", // secret-scan-ok: synthetic test fixture
    },
  },
} as unknown as GatewayClient;

const WRITE_ONLY_OPERATOR = {
  connect: {
    role: "operator",
    scopes: ["operator.write", "operator.read"],
    client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "webchat" },
  },
} as unknown as GatewayClient;

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "rotate client key rpc test",
};

describe("routers.panel.rotateClientKey RPC (T-1212 PR 2)", () => {
  let tmpDir: string;
  let agentDir: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let routerServer: http.Server;
  let routerRoot: string;
  let managementKey: string;
  let apiKeys: string[];
  let managementLog: Array<{ method: string; url: string; body?: unknown }>;
  const prevEnv: Record<string, string | undefined> = {};

  const INITIAL_MINTED = "cpa-minted-initial-111111111111"; // secret-scan-ok: synthetic test fixture
  const ROTATED_MINTED = "cpa-minted-rotated-222222222222"; // secret-scan-ok: synthetic test fixture

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rotate-client-key-rpc-"));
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
    clearRuntimeAuthProfileStoreSnapshots();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();

    vaultStore = new VaultStore({
      dbPath: path.join(tmpDir, "vault.sqlite"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 5) },
        protection: "memory",
      }),
    });
    vaultService = new VaultService({ store: vaultStore });
    mocks.vaultService = vaultService;

    managementKey = "cpa-fake-mgmt-key-9999"; // secret-scan-ok: synthetic test fixture
    apiKeys = [INITIAL_MINTED]; // secret-scan-ok: synthetic test fixture
    managementLog = [];

    routerServer = http.createServer(async (req, res) => {
      const auth = req.headers.authorization;
      const bearer = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined; // secret-scan-ok: header parse
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v0/management/api-keys") {
        if (bearer !== managementKey) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk));
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsedBody = rawBody ? (JSON.parse(rawBody) as { old?: string; new?: string }) : undefined;
        managementLog.push({ method: req.method ?? "GET", url: req.url ?? "", body: parsedBody });
        if (req.method === "GET") {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ "api-keys": [...apiKeys] }));
          return;
        }
        if (req.method === "PATCH" && parsedBody?.new) {
          const idx = parsedBody.old ? apiKeys.indexOf(parsedBody.old) : -1;
          if (idx >= 0) {
            apiKeys[idx] = parsedBody.new;
          } else if (!apiKeys.includes(parsedBody.new)) {
            apiKeys.push(parsedBody.new);
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        if (req.method === "DELETE") {
          const idx = Number(url.searchParams.get("index"));
          if (Number.isInteger(idx) && idx >= 0 && idx < apiKeys.length) {
            apiKeys.splice(idx, 1);
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
      }
      if (url.pathname === "/v1/models") {
        if (!bearer || !apiKeys.includes(bearer)) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: "invalid api key" }));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: [{ id: "claude-sonnet-5-5", owned_by: "anthropic" }] }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise<void>((resolve) => routerServer.listen(0, "127.0.0.1", resolve));
    const addr = routerServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("failed to bind router server");
    }
    routerRoot = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => routerServer.close(() => resolve()));
    clearRuntimeAuthProfileStoreSnapshots();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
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

  it("registers routers.panel.rotateClientKey in ADMIN_ONLY_METHODS and refuses agent, node, app, and write-only callers", async () => {
    expect(isAdminOnlyMethod("routers.panel.rotateClientKey")).toBe(true);
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${routerRoot}/v1`,
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    const handlers = createRouterPanelRpcHandlers({
      getProvider,
    });

    for (const client of [AGENT_CLIENT, NODE_CLIENT, APP_CLIENT, WRITE_ONLY_OPERATOR, null]) {
      const respond = vi.fn();
      await handlers["routers.panel.rotateClientKey"]({
        params: { instanceId: "cliproxy" },
        respond: respond as never,
        client,
        context: {} as never,
        req: { type: "req", id: "1", method: "routers.panel.rotateClientKey" },
        isWebchatConnect: () => false,
      });
      const [ok, , err] = respond.mock.calls[0] as [boolean, unknown, { code: number; message: string }];
      expect(ok).toBe(false);
      expect(err.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(err.message).toMatch(/operator-only/i);
    }
  });

  it("refuses pasted-key routers with not_minted and executes zero-401 rotation for an Arc-minted key while preserving places, order, and billing", async () => {
    const mgmtItem = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "secret-text",
        exposure: "secure-only",
        title: "Router management key",
        tags: ["router-management-key", "cliproxy"],
        aliases: [],
        provenance: { sourceType: "provider-ui-capture", provider: "cliproxy" },
      },
      material: Buffer.from(managementKey, "utf8"),
    });

    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${routerRoot}/v1`,
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: withRouterPanelMeta(undefined, { managementKeyVaultItemId: mgmtItem.id }),
      },
      "operator",
    );

    const handlers = createRouterPanelRpcHandlers({
      getProvider,
      validateVaultItem: async (id) => ({ ok: true, item: { id, name: "Router management key" } }),
      rotateMintedClientKey: (params) =>
        rotateRouterMintedClientKeyInPlace({
          ...params,
          deps: {
            ...params.deps,
            makeKey: () => ROTATED_MINTED,
            readManagementKey: async () => ({ ok: true, secret: managementKey }),
            verifyLive: async () => ({ ok: true }),
          },
        }),
    });

    // Before minting a key (pasted or absent): refused cleanly with code=not_minted.
    const respondNotMinted = vi.fn();
    await handlers["routers.panel.rotateClientKey"]({
      params: { instanceId: "cliproxy" },
      respond: respondNotMinted as never,
      client: OPERATOR_CLIENT,
      context: {} as never,
      req: { type: "req", id: "2", method: "routers.panel.rotateClientKey" },
      isWebchatConnect: () => false,
    });
    expect(respondNotMinted.mock.calls[0]?.[0]).toBe(false);
    expect((respondNotMinted.mock.calls[0]?.[2] as { details?: { code?: string } })?.details?.code).toBe("not_minted");

    // Store an Arc-minted client key and seed places, order, and ownerBilling.
    const minted = await storeRouterMintedClientKey({
      provider: "cliproxy",
      label: "default",
      value: INITIAL_MINTED,
      boundEndpoint: `${routerRoot}/v1`,
    });
    await updateAuthProfileStoreWithLock({
      agentDir,
      accountWrite: true,
      updater: (store) => {
        store.profiles["cliproxy:default"] = {
          type: "api_key",
          provider: "cliproxy",
          keyRef: minted.ref,
        };
        store.accountPlace = { ...store.accountPlace, "cliproxy:default": "routable" };
        store.accountKindPlaces = {
          ...store.accountKindPlaces,
          "cliproxy:default": { places: { judgement: "routable" } },
        };
        return true;
      },
    });
    await setAuthProfileOrder({ agentDir, provider: "cliproxy", order: ["cliproxy:default"] });
    await setAccountOwnerBilling({
      agentDir,
      profileId: "cliproxy:default",
      mode: "flat_rate",
      setBy: { by: "operator" },
    });

    // routers.panel.status reports clientKeyKind="minted" and canRotateMintedKey=true.
    const respondStatus = vi.fn();
    await handlers["routers.panel.status"]({
      params: { instanceId: "cliproxy" },
      respond: respondStatus as never,
      client: OPERATOR_CLIENT,
      context: {} as never,
      req: { type: "req", id: "3", method: "routers.panel.status" },
      isWebchatConnect: () => false,
    });
    expect(respondStatus.mock.calls[0]?.[0]).toBe(true);
    expect(respondStatus.mock.calls[0]?.[1]).toMatchObject({
      clientKeyKind: "minted",
      canRotateMintedKey: true,
    });

    // Rotate client key as operator.
    const respondRotate = vi.fn();
    await handlers["routers.panel.rotateClientKey"]({
      params: { instanceId: "cliproxy" },
      respond: respondRotate as never,
      client: OPERATOR_CLIENT,
      context: {} as never,
      req: { type: "req", id: "4", method: "routers.panel.rotateClientKey" },
      isWebchatConnect: () => false,
    });
    expect(respondRotate.mock.calls[0]?.[0]).toBe(true);
    expect(respondRotate.mock.calls[0]?.[1]).toMatchObject({
      ok: true,
      rotated: true,
      instanceId: "cliproxy",
      profileId: "cliproxy:default",
    });

    // Router now holds ONLY the rotated key (added beside old, verified, then old removed).
    expect(apiKeys).toEqual([ROTATED_MINTED]);
    expect(managementLog.map((e) => e.method)).toEqual(["GET", "PATCH", "GET", "DELETE"]);

    // In-flight swap map maps old key -> new key; places, order, and billing untouched.
    expect(currentRouterKeyFor(INITIAL_MINTED, "cliproxy:default")).toBe(ROTATED_MINTED);
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect(store.accountPlace?.["cliproxy:default"]).toBe("routable");
    expect(store.accountKindPlaces?.["cliproxy:default"]).toEqual({ places: { judgement: "routable" } });
    expect(store.order?.cliproxy).toEqual(["cliproxy:default"]);
    expect(store.ownerBilling?.["cliproxy:default"]?.default?.mode).toBe("flat_rate");
  });
});
