import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDiscoveredModelMetadata } from "../../agents/providers/discovered-model-metadata.js";
import { resetDiscoveryCacheForTests } from "../../agents/providers/discovery-cache.js";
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

const callerCheck = vi.hoisted(() => ({
  problem: undefined as string | undefined,
  calls: [] as Array<Record<string, unknown>>,
}));
vi.mock("./providers-confirmed-link.js", () => ({
  confirmedLinkCallerProblem: async (params: Record<string, unknown>) => {
    callerCheck.calls.push(params);
    return callerCheck.problem;
  },
}));

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

type RespondCall = [boolean, unknown?, { code: number; message: string; details?: Record<string, unknown> }?];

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
  purpose: "stored key link test",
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

// T-ed83194ae649: providers.connect links a key stored for another provider only on a host that provider already
// sends it to, and only with a confirmedLink naming that item and host; another host stays refused.

describe("providers.connect: a stored key that links after a confirm", () => {
  let root: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let router: MockRouter;
  const routerKey = "cpa-mock-client-key"; // secret-scan-ok: synthetic test fixture

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "key-link-connect-"));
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
    callerCheck.problem = undefined;
    callerCheck.calls = [];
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

  async function createItem(provenance: Record<string, unknown>, creator?: Record<string, unknown>) {
    const item = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title: "1p-provider credential",
        tags: [],
        aliases: [],
        provenance: provenance as never,
      },
      material: Buffer.from(routerKey, "utf8"),
      ...(creator ? { creator: creator as never } : {}),
    });
    return { id: item.id, ref: { source: "vault", provider: "player-one", id: item.id } as VaultRef };
  }

  /** The old connection: 1p-provider, a custom endpoint at the router, with the key typed for it on Accounts. */
  async function connectOldConnection() {
    const item = await createItem({ sourceType: "provider-ui-capture", provider: "1p-provider" });
    const [ok, , err] = await call("providers.connect", {
      provider: { id: "1p-provider", type: "openai_compat", api: "openai-completions", baseUrl: router.baseUrl },
      credentialRef: item.ref,
      projectId: "project-a",
    });
    expect(err?.message ?? "").toBe("");
    expect(ok).toBe(true);
    return item;
  }

  const cliproxyAt = (baseUrl: string) => ({ id: "cliproxy", type: "cliproxy", baseUrl });

  it("answers with the facts a confirm names, then connects the old connection's key with a matching confirmedLink", async () => {
    const item = await connectOldConnection();
    const host = new URL(router.baseUrl).origin;
    const grantsBefore = await vaultService.listItemGrants(operatorCtx, item.id);

    const [ok, , err] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: item.ref,
      requestedBy: "main",
    });
    expect(ok).toBe(false);
    expect(err?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(err?.details).toEqual({
      keyLinkConfirm: {
        reason: "other-provider",
        itemId: item.id,
        itemTitle: "1p-provider credential",
        // Linking to 1p-provider rewrote its metadata, a new version of the item.
        itemVersion: (await vaultService.getManagedItem(operatorCtx, item.id)).currentVersion,
        originalProvider: "1p-provider",
        provider: "cliproxy",
        host,
        endpoint: `${host}/v1`,
      },
    });
    // Nothing linked, nothing stored, nothing sent to the router.
    expect(await vaultService.listItemGrants(operatorCtx, item.id)).toEqual(grantsBefore);
    expect(getProvider("cliproxy")).toBeUndefined();
    expect(router.requests).toEqual([]);

    // The gateway checks the confirming session itself: refused there, nothing is linked.
    callerCheck.problem = "a sandboxed session can't connect a key stored for something else";
    const [held, , heldErr] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: item.ref,
      requestedBy: "main",
      requestedFrom: "agent:main:main",
      confirmedLink: { itemId: item.id, host },
    });
    expect(held).toBe(false);
    expect(heldErr?.message).toMatch(/sandboxed/);
    expect(callerCheck.calls.at(-1)).toEqual({
      requestedBy: "main",
      requestedFrom: "agent:main:main",
      itemId: item.id,
    });
    expect(getProvider("cliproxy")).toBeUndefined();
    // The operator's own call is not asked.
    const callsBefore = callerCheck.calls.length;
    callerCheck.problem = undefined;

    const [linked, payload] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: item.ref,
      requestedBy: "main",
      requestedFrom: "agent:main:main",
      confirmedLink: { itemId: item.id, host },
    });
    expect(linked).toBe(true);
    expect(callerCheck.calls.length).toBe(callsBefore + 1);
    expect(payload).toMatchObject({ profileId: "cliproxy:default" });
    expect(getProvider("cliproxy")?.baseUrl).toBe(`${router.baseUrl}/v1`);
    const after = await vaultService.getManagedItem(operatorCtx, item.id);
    expect(after.metadata.provenance?.provider).toBe("1p-provider");
  });

  it("refuses another host even with a confirmedLink naming it, and offers no confirm", async () => {
    const item = await connectOldConnection();
    const other = await startMockRouter(routerKey);
    try {
      // The same machine on another port is another service.
      const host = new URL(other.baseUrl).origin;
      const [ok, , err] = await call("providers.connect", {
        provider: cliproxyAt(other.baseUrl),
        credentialRef: item.ref,
        requestedBy: "main",
        confirmedLink: { itemId: item.id, host },
      });
      expect(ok).toBe(false);
      expect(err?.message).toMatch(/different provider \(1p-provider\).*not http:\/\/127\.0\.0\.1:/);
      expect(err?.details).toBeUndefined();
      expect(other.requests).toEqual([]);
      expect(getProvider("cliproxy")).toBeUndefined();
    } finally {
      await other.close();
    }
  });

  it("refuses a key that is the key of no account of the provider it names", async () => {
    const item = await createItem({ sourceType: "provider-ui-capture", provider: "1p-provider" });
    const [ok, , err] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: item.ref,
      requestedBy: "main",
      confirmedLink: { itemId: item.id, host: new URL(router.baseUrl).origin },
    });
    expect(ok).toBe(false);
    expect(err?.message).toMatch(/key of no 1p-provider account/);
    expect(err?.details).toBeUndefined();

    // Another item naming 1p-provider, beside the connection's own key: the row's address is not where it goes.
    await connectOldConnection();
    const [again, , againErr] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: item.ref,
      requestedBy: "main",
      confirmedLink: { itemId: item.id, host: new URL(router.baseUrl).origin },
    });
    expect(again).toBe(false);
    expect(againErr?.message).toMatch(/key of no 1p-provider account/);
    expect(getProvider("cliproxy")).toBeUndefined();
  });

  it("asks for a confirm before connecting the old connection's key as Player One Provider", async () => {
    // The old connection on providers.1p.dev itself: its row's address is where the key goes today.
    const item = await createItem({ sourceType: "provider-ui-capture", provider: "1p-provider" });
    mocks.upserts.push({
      profileId: "1p-provider:default",
      credential: { type: "api_key", provider: "1p-provider", keyRef: item.ref }, // secret-scan-ok: a Vault ref
    });
    upsertProvider(
      {
        id: "1p-provider",
        type: "openai_compat",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
      },
      "connect",
    );
    const [ok, , err] = await call("providers.connect", {
      provider: { id: "player-one-provider", type: "player-one-provider" },
      credentialRef: item.ref,
      requestedBy: "main",
    });
    expect(ok).toBe(false);
    expect(err?.details).toMatchObject({
      keyLinkConfirm: { reason: "other-provider", provider: "player-one-provider", host: "https://providers.1p.dev" },
    });
  });

  it("asks for a confirm before connecting the asking agent's own key to a custom endpoint, and refuses another agent", async () => {
    const own = await createItem(
      { sourceType: "agent-import", sourceId: "agent-import:project:project-a:agent:main:router" },
      { principalType: "agent", principalId: "main", projectId: "project-a" },
    );
    const host = new URL(router.baseUrl).origin;
    const [asWorker, , workerErr] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: own.ref,
      requestedBy: "worker",
      confirmedLink: { itemId: own.id, host },
    });
    expect(asWorker).toBe(false);
    expect(workerErr?.message).toMatch(/entered for it/);
    expect(workerErr?.details).toBeUndefined();

    const [first, , err] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: own.ref,
      requestedBy: "main",
    });
    expect(first).toBe(false);
    expect(err?.details).toMatchObject({ keyLinkConfirm: { reason: "own-import", createdBy: "main", host } });

    const [linked] = await call("providers.connect", {
      provider: cliproxyAt(router.baseUrl),
      credentialRef: own.ref,
      requestedBy: "main",
      confirmedLink: { itemId: own.id, host },
    });
    expect(linked).toBe(true);
  });

  it("refuses a confirmedLink that is not exactly { itemId, host }", async () => {
    const item = await connectOldConnection();
    for (const confirmedLink of [
      "yes",
      { itemId: item.id },
      { itemId: item.id, host: "" },
      { itemId: item.id, host: "https://x", extra: 1 },
    ]) {
      const [ok, , err] = await call("providers.connect", {
        provider: cliproxyAt(router.baseUrl),
        credentialRef: item.ref,
        confirmedLink,
      });
      expect(ok).toBe(false);
      expect(err?.message).toMatch(/confirmedLink must be/);
    }
    expect(readProviders().map((row) => row.id)).toEqual(["1p-provider"]);
  });
});
