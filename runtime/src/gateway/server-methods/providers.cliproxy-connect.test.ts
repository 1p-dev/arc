import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoveredModelFromRaw, parseOpenAICompatModelEntry } from "../../agents/models-config.providers.discovery.js";
import { registerDiscoveredProviders } from "../../agents/pi-model-discovery.js";
import { checkProviderAddress } from "../../agents/providers/account-test/address.js";
import { runAccountTest } from "../../agents/providers/account-test/run.js";
import {
  clearDiscoveredModelMetadata,
  discoveredRowsServingCanonical,
  setDiscoveredModelMetadata,
} from "../../agents/providers/discovered-model-metadata.js";
import {
  getDiscoveredModels,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "../../agents/providers/discovery-cache.js";
import { providerEndpoint } from "../../agents/providers/provider-access.js";
import {
  closeProvidersStore,
  getProvider,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearProviderRuntimeHookCache } from "../../plugins/provider-runtime.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { ErrorCodes } from "../protocol/index.js";
import { providersHandlers } from "./providers.js";

type MockAuthProfileUpsert = {
  profileId: string;
  credential: Record<string, unknown>; // secret-scan-ok: type annotation only
};

const mocks = vi.hoisted(() => ({
  vaultService: null as VaultService | null,
  upserts: [] as MockAuthProfileUpsert[],
}));

vi.mock("../../vault/runtime.js", () => ({
  getVaultService: async () => {
    if (!mocks.vaultService) {
      throw new Error("vault service not initialized");
    }
    return mocks.vaultService;
  },
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: Object.fromEntries(mocks.upserts.map((entry) => [entry.profileId, entry.credential])),
  }),
  upsertAuthProfileWithLock: async (input: MockAuthProfileUpsert) => {
    mocks.upserts.push(input);
    return { version: 1, profiles: {} };
  },
}));

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

type RespondCall = [boolean, unknown?, { code: number; message: string }?];

async function call(method: string, params: Record<string, unknown>, client: unknown = null): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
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
  purpose: "cliproxy connect test",
};

type MockRouter = {
  baseUrl: string;
  requests: Array<{ method: string; url: string }>;
  close: () => Promise<void>;
};

async function startMockRouter(expectedKey: string): Promise<MockRouter> {
  const requests: Array<{ method: string; url: string }> = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    requests.push({ method: req.method ?? "GET", url });
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (req.method === "GET" && url === "/v1/models") {
      if (auth !== `Bearer ${expectedKey}`) {
        res.writeHead(401, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { id: "claude-haiku-5-5", owned_by: "anthropic" },
            { id: "gpt-6.2-astra", owned_by: "openai" },
          ],
        }),
      );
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
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("CLIProxyAPI router connect, read-only discover, provenance parity, and model listing", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let router: MockRouter;
  const routerKey = "cpa-mock-client-key"; // secret-scan-ok: synthetic test fixture

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "cliproxy-connect-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    vaultStore = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    vaultService = new VaultService({ store: vaultStore });
    await vaultService.initialize();
    mocks.vaultService = vaultService;
    mocks.upserts.length = 0;
    router = await startMockRouter(routerKey);
  });

  afterEach(async () => {
    await router.close();
    mocks.vaultService = null;
    vaultStore.close();
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    clearPluginManifestRegistryCache();
    clearProviderRuntimeHookCache();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createSyntheticItem(params: {
    title: string;
    provenance: Record<string, unknown>;
    material?: string;
    exposure?: "legacy-exposed";
  }): Promise<{ id: string; ref: VaultRef }> {
    const item = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title: params.title,
        tags: [],
        aliases: [],
        ...(params.exposure ? { exposure: params.exposure } : {}),
        provenance: params.provenance as never,
      },
      material: Buffer.from(params.material ?? routerKey, "utf8"),
    });
    return {
      id: item.id,
      ref: { source: "vault", provider: "player-one", id: item.id },
    };
  }

  it("keeps discover read-only, stores the router baseUrl on connect, accepts discover after connect, lists models, and passes account test", async () => {
    // Mirrors operator VaultField capture (user-prompt, api-key, consumer agent "main").
    const captured = await createSyntheticItem({
      title: "cliproxy.providers-1p-dev.client-key",
      provenance: {
        sourceType: "user-prompt",
        sourceId: "user-prompt:cliproxy.providers-1p-dev.client-key",
        consumers: ["main"],
      },
    });
    const itemBefore = await vaultService.getManagedItem(operatorCtx, captured.id);
    const grantsBefore = await vaultService.listItemGrants(operatorCtx, captured.id);

    // 1. Discover BEFORE connect: succeeds against bare-root address AND writes nothing to Vault or providers.db.
    const [discBeforeOk, discBeforePayload] = await call("providers.discover", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
    });
    expect(discBeforeOk).toBe(true);
    expect((discBeforePayload as { result?: { models?: string[] } })?.result?.models).toEqual([
      "claude-haiku-5-5",
      "gpt-6.2-astra",
    ]);
    const itemAfterDiscover = await vaultService.getManagedItem(operatorCtx, captured.id);
    expect(itemAfterDiscover.currentVersion).toBe(itemBefore.currentVersion);
    expect(itemAfterDiscover.metadata).toEqual(itemBefore.metadata);
    expect(await vaultService.listItemGrants(operatorCtx, captured.id)).toEqual(grantsBefore);
    expect(readProviders()).toEqual([]);

    // 2. Connect with bare-root address: stores normalized `<root>/v1` on providers.db (not NULL).
    const [connectOk, connectPayload] = await call("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      profileLabel: "my-router",
      projectId: "project-a",
      requestedBy: "main",
      holdBillingUses: true,
    });
    expect(connectOk).toBe(true);
    expect(connectPayload).toMatchObject({ ok: true, profileId: "cliproxy:my-router", provider: "cliproxy" });
    expect(getProvider("cliproxy")).toMatchObject({
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: `${router.baseUrl}/v1`,
      api: "openai-completions",
      enabled: true,
      discovery: true,
    });
    expect(providerEndpoint("cliproxy")).toBe(`${router.baseUrl}/v1`);

    // 3. Discover AFTER connect with the same ref and bare-root address: still succeeds and stays read-only.
    const itemAfterConnect = await vaultService.getManagedItem(operatorCtx, captured.id);
    const grantsAfterConnect = await vaultService.listItemGrants(operatorCtx, captured.id);
    const [discAfterOk, discAfterPayload] = await call("providers.discover", {
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
    });
    expect(discAfterOk).toBe(true);
    expect((discAfterPayload as { result?: { models?: string[] } })?.result?.models).toEqual([
      "claude-haiku-5-5",
      "gpt-6.2-astra",
    ]);
    expect((await vaultService.getManagedItem(operatorCtx, captured.id)).metadata).toEqual(itemAfterConnect.metadata);
    expect(await vaultService.listItemGrants(operatorCtx, captured.id)).toEqual(grantsAfterConnect);

    // 4. Discovery cache populates from the stored providers.db row, and ModelRegistry registers the enriched models.
    await refreshProviderDiscovery({
      resolveApiKeys: () => ({ cliproxy: { apiKey: routerKey, profileId: "cliproxy:my-router" } }),
      discover: {
        ollama: async () => [],
        openaiCompat: async ({ baseUrl, apiKey, onRawModels }) => {
          const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          });
          const payload = (await response.json()) as { data?: unknown[] };
          const raw = (payload.data ?? [])
            .map((entry) => parseOpenAICompatModelEntry(entry))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
          onRawModels?.(raw);
          return raw.map((entry) => discoveredModelFromRaw(entry));
        },
      },
    });
    expect(getDiscoveredModels("cliproxy").map((model) => model.id)).toEqual(["claude-haiku-5-5", "gpt-6.2-astra"]);

    const registered: Array<{ id: string; config: Record<string, unknown> }> = [];
    const registerProvider = ((idOrProvider: unknown, config?: unknown) => {
      if (typeof idOrProvider === "string" && config && typeof config === "object") {
        registered.push({ id: idOrProvider, config: config as Record<string, unknown> });
      }
    }) as Parameters<typeof registerDiscoveredProviders>[0]["registerProvider"];
    registerDiscoveredProviders({ registerProvider });
    const cliproxyReg = registered.find((entry) => entry.id === "cliproxy");
    expect(cliproxyReg).toBeDefined();
    const models = (cliproxyReg?.config.models ?? []) as Array<{ id: string; api?: string; baseUrl?: string }>;
    expect(models.find((m) => m.id === "claude-haiku-5-5")).toMatchObject({
      api: "anthropic-messages",
      baseUrl: router.baseUrl,
    });
    expect(models.find((m) => m.id === "gpt-6.2-astra")).toMatchObject({
      api: "openai-responses",
      baseUrl: `${router.baseUrl}/v1`,
    });

    // 5. Account test uses the stored address (never "Arc knows no address") and passes.
    const addressResult = await runAccountTest(
      { provider: "cliproxy", account: "cliproxy:my-router" },
      {
        chatModel: () => undefined,
        chatTest: async () => {
          throw new Error("not expected");
        },
        ownTest: () => undefined,
        connection: async () => ({ ok: false, provider: "cliproxy", reason: "unavailable" }),
        address: (id, signal) => checkProviderAddress(providerEndpoint(id), { signal }),
        now: () => Date.now(),
        deadlineMs: 30_000,
      },
    );
    expect(addressResult).toMatchObject({ ok: true, via: "address" });
    expect(addressResult.detail).toMatch(/HTTP 401/);
  });

  it("discovers models even when an existing providers.db cliproxy row holds a bare root URL without /v1", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: router.baseUrl,
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    await refreshProviderDiscovery({
      resolveApiKeys: () => ({ cliproxy: { apiKey: routerKey } }),
      discover: {
        ollama: async () => [],
        openaiCompat: async ({ baseUrl, apiKey, onRawModels }) => {
          const response = await fetch(`${baseUrl.replace(/\/+$/u, "")}/models`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
          });
          const payload = (await response.json()) as { data?: unknown[] };
          const raw = (payload.data ?? [])
            .map((entry) => parseOpenAICompatModelEntry(entry))
            .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
          onRawModels?.(raw);
          return raw.map((entry) => discoveredModelFromRaw(entry));
        },
      },
    });
    expect(getDiscoveredModels("cliproxy").map((model) => model.id)).toEqual(["claude-haiku-5-5", "gpt-6.2-astra"]);
  });

  it("refuses a key typed for another provider or an older import pointed at a new cliproxy address in both connect and discover", async () => {
    const otherProviderKey = await createSyntheticItem({
      title: "1p-provider key",
      provenance: {
        sourceType: "provider-ui-capture",
        provider: "1p-provider",
      },
    });
    const envImportKey = await createSyntheticItem({
      title: "OLD_OPENAI_KEY",
      provenance: { sourceType: "process-env" },
      exposure: "legacy-exposed",
    });
    const otherAgentCapture = await createSyntheticItem({
      title: "other-agent capture",
      provenance: {
        sourceType: "user-prompt",
        sourceId: "user-prompt:other-agent",
        consumers: ["other-agent"],
      },
    });

    const cases = [
      { label: "other provider", item: otherProviderKey, pattern: /different provider/ },
      { label: "older env import", item: envImportKey, pattern: /entered for it/ },
      { label: "other agent capture", item: otherAgentCapture, pattern: /entered for it/ },
    ] as const;

    for (const testCase of cases) {
      const grantsBefore = await vaultService.listItemGrants(operatorCtx, testCase.item.id);
      for (const method of ["providers.connect", "providers.discover"] as const) {
        const [ok, , err] = await call(method, {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
          credentialRef: testCase.item.ref,
          projectId: "project-a",
          requestedBy: "main",
        });
        expect(ok, `${method} (${testCase.label})`).toBe(false);
        expect(err?.code, `${method} (${testCase.label})`).toBe(ErrorCodes.INVALID_REQUEST);
        expect(err?.message, `${method} (${testCase.label})`).toMatch(testCase.pattern);
      }
      expect(await vaultService.listItemGrants(operatorCtx, testCase.item.id)).toEqual(grantsBefore);
    }
    expect(readProviders()).toEqual([]);
    expect(router.requests).toEqual([]);
  });

  it("refuses cliproxy connect without a baseUrl, with invalid URLs, or by a non-operator on a linked router", async () => {
    const captured = await createSyntheticItem({
      title: "cliproxy key",
      provenance: {
        sourceType: "user-prompt",
        sourceId: "user-prompt:cliproxy-missing-url",
        consumers: ["main"],
      },
    });

    const [missingOk, , missingErr] = await call("providers.connect", {
      provider: { id: "cliproxy", type: "cliproxy" },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
    });
    expect(missingOk).toBe(false);
    expect(missingErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(missingErr?.message).toMatch(/baseUrl/i);

    const [badUrlOk, , badUrlErr] = await call("providers.connect", {
      provider: {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://user:pass@router.example.com", // secret-scan-ok: hostile URL fixture
      },
      credentialRef: captured.ref,
      projectId: "project-a",
      requestedBy: "main",
    });
    expect(badUrlOk).toBe(false);
    expect(badUrlErr?.code).toBe(ErrorCodes.INVALID_REQUEST);

    // Owner-only linked router rule stays intact when a management key is linked.
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: `${router.baseUrl}/v1`,
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: "mgmt-item-1" } },
      },
      "operator",
    );
    const [nonOpOk, , nonOpErr] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: "https://other.example.com" },
        credentialRef: captured.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      null,
    );
    expect(nonOpOk).toBe(false);
    expect(nonOpErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(nonOpErr?.message).toMatch(/Only the operator/);
  });

  it("refuses non-operator baseUrl changes when another cliproxy profile already uses the row, while allowing the operator", async () => {
    const routerB = await startMockRouter("cpa-router-b-key"); // secret-scan-ok: synthetic test fixture
    try {
      const firstKey = await createSyntheticItem({
        title: "cliproxy router A key",
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:cliproxy-router-a",
          consumers: ["main"],
        },
      });
      const [firstOk] = await call("providers.connect", {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
        credentialRef: firstKey.ref,
        profileLabel: "router-a",
        projectId: "project-a",
        requestedBy: "main",
      });
      expect(firstOk).toBe(true);
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);

      const secondKey = await createSyntheticItem({
        title: "cliproxy router B key",
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:cliproxy-router-b",
          consumers: ["main"],
        },
        material: "cpa-router-b-key", // secret-scan-ok: synthetic test fixture
      });

      // An agent connecting a second cliproxy account at another host is refused so it cannot redirect router-a's key.
      const agentClient = { connect: { client: { id: "gateway-client", displayName: "agent" } } };
      const [agentOk, , agentErr] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: secondKey.ref,
          profileLabel: "router-b",
          projectId: "project-a",
          requestedBy: "main",
        },
        agentClient,
      );
      expect(agentOk).toBe(false);
      expect(agentErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(agentErr?.message).toMatch(/other accounts/i);
      expect(agentErr?.message).toContain("Admin → Accounts & Pools, the router's address");
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);
      expect(mocks.upserts.map((u) => u.profileId)).toEqual(["cliproxy:router-a"]);

      // A second cliproxy label is refused: an install keeps one CLIProxyAPI connection (T-1212).
      const operatorClient = { connect: { client: { id: "player-one-control-ui", displayName: "Control UI" } } };
      const [secondLabelOk, , secondLabelErr] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: secondKey.ref,
          profileLabel: "router-b",
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
      expect(secondLabelOk).toBe(false);
      expect(secondLabelErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(secondLabelErr?.message).toMatch(/one CLIProxyAPI connection/i);

      // The operator may replace the existing cliproxy connection at the new endpoint once confirmed.
      const [, getPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const replaceFingerprint = (getPayload as { replaceConfirm?: { fingerprint?: string } } | undefined)
        ?.replaceConfirm?.fingerprint;
      expect(replaceFingerprint).toBeTruthy();

      const [opOk, opPayload] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: secondKey.ref,
          profileLabel: "router-a",
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: replaceFingerprint,
        },
        operatorClient,
      );
      expect(opOk).toBe(true);
      expect(opPayload).toMatchObject({ ok: true, profileId: "cliproxy:router-a", provider: "cliproxy" });
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${routerB.baseUrl}/v1`);
    } finally {
      await routerB.close();
    }
  });

  it("unlinks the old router management key on providers.connect address change while keeping nextAccountNumber (G29)", async () => {
    const routerB = await startMockRouter("cpa-router-b-key"); // secret-scan-ok: synthetic test fixture
    const operatorClient = {
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        client: { id: "player-one-control-ui", displayName: "Control UI" },
      },
    };
    try {
      const keyA = await createSyntheticItem({
        title: "cliproxy router A key",
        provenance: { sourceType: "user-prompt", sourceId: "user-prompt:cliproxy-g29-a", consumers: ["main"] },
      });
      const [firstOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
          credentialRef: keyA.ref,
          profileLabel: "default",
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
      expect(firstOk).toBe(true);
      const current = getProvider("cliproxy");
      expect(current).toBeDefined();
      upsertProvider(
        {
          ...current!,
          meta: {
            routerPanel: {
              managementKeyVaultItemId: "vault-old-mgmt-key",
              pinnedSha256: "a".repeat(64),
              nextAccountNumber: 3,
            },
          },
        },
        "operator",
      );

      // Reconnecting at the SAME address preserves the linked management key and pinned digest.
      const [, getSamePayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const sameFingerprint = (getSamePayload as { replaceConfirm?: { fingerprint?: string } } | undefined)
        ?.replaceConfirm?.fingerprint;
      expect(sameFingerprint).toBeTruthy();
      const [sameOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
          credentialRef: keyA.ref,
          profileLabel: "default",
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: sameFingerprint,
        },
        operatorClient,
      );
      expect(sameOk).toBe(true);
      expect(getProvider("cliproxy")?.meta?.routerPanel).toEqual({
        managementKeyVaultItemId: "vault-old-mgmt-key",
        pinnedSha256: "a".repeat(64),
        nextAccountNumber: 3,
      });

      // Moving to a NEW address unlinks the old management key and clears pinnedSha256, keeping nextAccountNumber.
      const keyB = await createSyntheticItem({
        title: "cliproxy router B key",
        provenance: { sourceType: "user-prompt", sourceId: "user-prompt:cliproxy-g29-b", consumers: ["main"] },
        material: "cpa-router-b-key", // secret-scan-ok: synthetic test fixture
      });
      const [, getMovePayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const moveFingerprint = (getMovePayload as { replaceConfirm?: { fingerprint?: string } } | undefined)
        ?.replaceConfirm?.fingerprint;
      expect(moveFingerprint).toBeTruthy();
      const [moveOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyB.ref,
          profileLabel: "default",
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: moveFingerprint,
        },
        operatorClient,
      );
      expect(moveOk).toBe(true);
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${routerB.baseUrl}/v1`);
      expect(getProvider("cliproxy")?.meta?.routerPanel).toEqual({ nextAccountNumber: 3, namingConsentRevoked: true });
    } finally {
      await routerB.close();
    }
  });

  it("keeps the linked management key and pin when a bare-root row is reconnected with the same address (P2-1)", async () => {
    const operatorClient = { connect: { client: { id: "player-one-control-ui", displayName: "Control UI" } } };
    // Simulate a seeded or providers.set row stored as a bare root (no `/v1`).
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: router.baseUrl,
        enabled: true,
        discovery: true,
        meta: {
          routerPanel: {
            managementKeyVaultItemId: "vault-bare-root-mgmt-key",
            pinnedSha256: "b".repeat(64),
            nextAccountNumber: 5,
          },
        },
      },
      "operator",
    );
    const key = await createSyntheticItem({
      title: "cliproxy bare-root reconnect key",
      provenance: { sourceType: "user-prompt", sourceId: "user-prompt:cliproxy-bare-root", consumers: ["main"] },
    });

    const [ok] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
        credentialRef: key.ref,
        profileLabel: "default",
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok).toBe(true);
    expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);
    expect(getProvider("cliproxy")?.meta?.routerPanel).toEqual({
      managementKeyVaultItemId: "vault-bare-root-mgmt-key",
      pinnedSha256: "b".repeat(64),
      nextAccountNumber: 5,
    });
  });

  it("forgets router A's list and routing rows when the operator connects the router at router B (#758 P2-4)", async () => {
    const routerB = await startMockRouter("cpa-router-b-key"); // secret-scan-ok: synthetic test fixture
    const operatorClient = { connect: { client: { id: "player-one-control-ui", displayName: "Control UI" } } };
    try {
      const keyA = await createSyntheticItem({
        title: "cliproxy router A key",
        provenance: { sourceType: "user-prompt", sourceId: "user-prompt:cliproxy-a", consumers: ["main"] },
      });
      const [aOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
          credentialRef: keyA.ref,
          profileLabel: "router-a",
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
      expect(aOk).toBe(true);
      // Let the refresh the connect started end (awaiting joins the one in flight), then record router A's list as a
      // discovery that reached it would.
      await refreshProviderDiscovery();
      await refreshProviderDiscovery({
        readManagement: async () => undefined,
        syncDerived: async () => {},
        resolveApiKeys: () => ({}),
        discover: {
          ollama: async () => [],
          openaiCompat: async () => [discoveredModelFromRaw({ id: "claude-haiku-5-5", ownedBy: "anthropic" })],
        },
      });
      expect(getDiscoveredModels("cliproxy").map((m) => m.id)).toContain("claude-haiku-5-5");
      setDiscoveredModelMetadata("cliproxy", "claude-haiku-5-5", { canonicalRef: "anthropic/claude-haiku-5-5" });
      expect(discoveredRowsServingCanonical("anthropic/claude-haiku-5-5")).toHaveLength(1);

      const keyB = await createSyntheticItem({
        title: "cliproxy router B key",
        provenance: { sourceType: "user-prompt", sourceId: "user-prompt:cliproxy-b", consumers: ["main"] },
        material: "cpa-router-b-key", // secret-scan-ok: synthetic test fixture
      });
      const [, getRouterAPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const routerAFingerprint = (getRouterAPayload as { replaceConfirm?: { fingerprint?: string } } | undefined)
        ?.replaceConfirm?.fingerprint;
      expect(routerAFingerprint).toBeTruthy();
      const [bOk] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyB.ref,
          profileLabel: "router-a",
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: routerAFingerprint,
        },
        operatorClient,
      );
      expect(bOk).toBe(true);
      // Before router B answers, nothing of router A's is left to record or route to.
      expect(getDiscoveredModels("cliproxy")).toEqual([]);
      expect(discoveredRowsServingCanonical("anthropic/claude-haiku-5-5")).toEqual([]);
      await refreshProviderDiscovery();
    } finally {
      await routerB.close();
    }
  });

  it("refuses a cliproxy key connected at router A and captured over 30 minutes ago when pointed at router B", async () => {
    const routerB = await startMockRouter(routerKey);
    const nowSpy = vi.spyOn(Date, "now");
    try {
      const keyForA = await createSyntheticItem({
        title: "cliproxy aged key",
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:cliproxy-aged",
          consumers: ["main"],
        },
      });
      const storedItem = await vaultService.getManagedItem(operatorCtx, keyForA.id);
      const [connectAOk] = await call("providers.connect", {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
        credentialRef: keyForA.ref,
        profileLabel: "default",
        projectId: "project-a",
        requestedBy: "main",
      });
      expect(connectAOk).toBe(true);
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);

      // Advance past the 30-minute fresh capture window relative to the item's stored createdAt.
      nowSpy.mockReturnValue(storedItem.createdAt + 31 * 60_000);
      const operatorClient = { connect: { client: { id: "player-one-control-ui", displayName: "Control UI" } } };
      const [, getAgedPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const agedFingerprint = (getAgedPayload as { replaceConfirm?: { fingerprint?: string } } | undefined)
        ?.replaceConfirm?.fingerprint;
      expect(agedFingerprint).toBeTruthy();
      for (const method of ["providers.connect", "providers.discover"] as const) {
        const [ok, , err] = await call(
          method,
          {
            provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
            credentialRef: keyForA.ref,
            projectId: "project-a",
            requestedBy: "main",
            ...(method === "providers.connect" ? { acknowledgeReplace: agedFingerprint } : {}),
          },
          operatorClient,
        );
        expect(ok, `${method} at router B`).toBe(false);
        expect(err?.code, `${method} at router B`).toBe(ErrorCodes.INVALID_REQUEST);
        expect(err?.message, `${method} at router B`).toMatch(/entered for it/);
      }
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);
      expect(routerB.requests).toEqual([]);

      // The same aged key is still accepted at its stored endpoint (router A).
      const [discAOk] = await call("providers.discover", {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: router.baseUrl },
        credentialRef: keyForA.ref,
        projectId: "project-a",
        requestedBy: "main",
      });
      expect(discAOk).toBe(true);
    } finally {
      nowSpy.mockRestore();
      await routerB.close();
    }
  });
});
