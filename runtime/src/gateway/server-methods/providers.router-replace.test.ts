import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliProxyVirtualAccountAdapter } from "../../../extensions/cliproxy/src/virtual-account-adapter.js";
import { reconcileAccountPoolMembership } from "../../agents/auth-profiles/pool-members.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store.js";
import type { VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { resetDiscoveryCacheForTests } from "../../agents/providers/discovery-cache.js";
import { resolveOutboundTransport } from "../../agents/providers/outbound-transport.js";
import {
  currentRouterKeyFor,
  resetRouterKeyRotationsForTests,
  resolveRouterKeyState,
  RouterKeyRetiredError,
  swapRetiredRouterKey,
} from "../../agents/providers/router-key-rotation.js";
import { closeProvidersStore, getProvider, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { closeRoutingStore } from "../../agents/routing/store.js";
import { OUTSIDE_ANY_TURN } from "../../agents/turn-use-scope.js";
import { importSessionStoreTitleWithoutSource, resolveStorePath, SessionStore } from "../../config/sessions.js";
import { setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext, VaultRef } from "../../vault/types.js";
import { ErrorCodes } from "../protocol/index.js";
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
  purpose: "cliproxy router replace test",
};

const operatorClient = {
  connect: {
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "player-one-control-ui", displayName: "Control UI" },
  },
};

type FakeRouter = {
  baseUrl: string;
  seenAuthHeaders: Array<{ url: string; auth: string | undefined }>;
  close: () => Promise<void>;
};

async function startFakeRouter(acceptedKeys: Set<string>): Promise<FakeRouter> {
  const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    seenAuthHeaders.push({ url: req.url ?? "", auth });
    const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined; // secret-scan-ok: header parse in fake router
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
    seenAuthHeaders,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("providers.connect cliproxy replace confirmation & wire key cutover (T-1212)", () => {
  let tmpDir: string;
  let agentDir: string;
  let vaultStore: VaultStore;
  let vaultService: VaultService;
  let routerA: FakeRouter;
  const prevEnv: Record<string, string | undefined> = {};

  const KEY_ONE = "cpa-fake-wire-key-one-1111"; // secret-scan-ok: synthetic test fixture
  const KEY_TWO = "cpa-fake-wire-key-two-2222"; // secret-scan-ok: synthetic test fixture

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-router-replace-"));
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
    setSessionsDbPathForTests(path.join(tmpDir, "sessions.sqlite"));
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    clearVirtualAccountAdaptersForTests();
    registerVirtualAccountAdapter(createCliProxyVirtualAccountAdapter());

    vaultStore = new VaultStore({
      dbPath: path.join(tmpDir, "vault.sqlite"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    vaultService = new VaultService({ store: vaultStore });
    mocks.vaultService = vaultService;

    routerA = await startFakeRouter(new Set([KEY_ONE, KEY_TWO]));
  });

  afterEach(async () => {
    await routerA.close();
    clearVirtualAccountAdaptersForTests();
    clearRuntimeAuthProfileStoreSnapshots();
    resetDiscoveryCacheForTests();
    resetRouterKeyRotationsForTests();
    resetBoundCredentialsForTests();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    setSessionsDbPathForTests(null);
    closeRoutingStore();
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
    sourceType = "provider-ui-capture",
    boundEndpoint?: string,
  ): Promise<{ id: string; ref: VaultRef }> {
    const item = await vaultService.createItem(operatorCtx, {
      metadata: {
        kind: "api-key",
        title,
        tags: ["provider", "cliproxy"],
        aliases: ["cliproxy", "cliproxy:default"],
        provenance: {
          sourceType,
          sourceId: `provider-connect:cliproxy:${title}`,
          provider: "cliproxy",
          consumers: ["provider:cliproxy"],
          ...(boundEndpoint ? { boundEndpoint } : {}),
        },
      },
      material: Buffer.from(value, "utf8"),
    });
    return {
      id: item.id,
      ref: { source: "vault", provider: "player-one", id: item.id },
    };
  }

  it("refuses a silent second cliproxy connect before linking Vault, exposes facts without secrets, and refuses a second label", async () => {
    const first = await captureKey("Router key alpha", KEY_ONE);
    const [ok1, payload1] = await call(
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
    expect(payload1).toMatchObject({
      ok: true,
      profileId: "cliproxy:default",
      provider: "cliproxy",
      baseUrl: `${routerA.baseUrl}/v1`,
    });

    // Second connect to a DIFFERENT router address without acknowledgeReplace stops before linking the new Vault item.
    const second = await captureKey("Router key beta", KEY_TWO);
    const otherRouterUrl = "http://127.0.0.1:19417";
    const [ok2, , err2] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: otherRouterUrl },
        credentialRef: second.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok2).toBe(false);
    expect(err2?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(err2?.details?.safeToDiscardCredentialRef).toBe(true);
    const confirm = err2?.details?.routerReplaceConfirm as Record<string, unknown>;
    expect(confirm).toMatchObject({
      provider: "cliproxy",
      existingProfileId: "cliproxy:default",
      existingBaseUrl: routerA.baseUrl,
      keyLabel: "Router key alpha",
      isMintedKey: false,
      managementKeyLinked: false,
      sameRouter: false,
    });
    expect(typeof confirm.fingerprint).toBe("string");
    // Secrets never leak into confirm facts or error text.
    expect(JSON.stringify(err2)).not.toContain(KEY_ONE);
    expect(JSON.stringify(err2)).not.toContain(KEY_TWO);

    // Second Vault item was never granted integration access or written to auth-profiles.
    const secondGrants = vaultStore.listGrants(second.id);
    expect(secondGrants.some((g) => g.principalType === "integration" && g.principalId === "provider:cliproxy")).toBe(
      false,
    );
    const storeAfterRefusal = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    expect((storeAfterRefusal.profiles["cliproxy:default"] as { keyRef?: VaultRef }).keyRef?.id).toBe(first.id);

    // Wrong fingerprint is also refused on a different router address.
    const [badFpOk, , badFpErr] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: otherRouterUrl },
        credentialRef: second.ref,
        projectId: "project-a",
        requestedBy: "main",
        acknowledgeReplace: "wrong-fingerprint",
      },
      operatorClient,
    );
    expect(badFpOk).toBe(false);
    expect(badFpErr?.details?.safeToDiscardCredentialRef).toBe(true);

    // A second label on cliproxy is refused outright.
    const [secondLabelOk, , secondLabelErr] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: second.ref,
        profileLabel: "second",
        projectId: "project-a",
        requestedBy: "main",
        acknowledgeReplace: String(confirm.fingerprint),
      },
      operatorClient,
    );
    expect(secondLabelOk).toBe(false);
    expect(secondLabelErr?.message).toMatch(/one CLIProxyAPI connection/i);

    // A second connection under a different provider id with type=cliproxy is also refused outright.
    const [secondIdOk, , secondIdErr] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy-second", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: second.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(secondIdOk).toBe(false);
    expect(secondIdErr?.message).toMatch(/one CLIProxyAPI connection/i);
  });

  it("names the chats set to the router when it asks, and gives them to the operator's page alone", async () => {
    const key = await captureKey("Router key alpha", KEY_ONE);
    const connect = (baseUrl: string, credentialRef: VaultRef) =>
      call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl },
          credentialRef,
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
    expect((await connect(routerA.baseUrl, key.ref))[0]).toBe(true);
    const storePath = resolveStorePath(undefined, { agentId: "main" });
    await SessionStore.upsert(storePath, "agent:main:budget", {
      sessionId: "budget",
      updatedAt: Date.now(),
      authProfileOverride: "cliproxy:default",
      authProfileOverrideSource: "user",
    });
    await importSessionStoreTitleWithoutSource(storePath, "agent:main:budget", "Budget");
    const chats = { total: 1, helpers: 0, named: [{ sessionKey: "agent:main:budget", title: "Budget" }] };

    const next = await captureKey("Router key beta", KEY_TWO);
    const [ok, , refused] = await connect("http://127.0.0.1:19417", next.ref);
    expect(ok).toBe(false);
    expect(refused?.message).toContain("1 chat is set to them now: “Budget”.");
    expect(refused?.details?.routerReplaceConfirm).toMatchObject({ chats });

    const [, own] = await call("providers.get", { id: "cliproxy" }, operatorClient);
    expect((own as { replaceConfirm?: unknown }).replaceConfirm).toMatchObject({ chats });
    const [, other] = await call("providers.get", { id: "cliproxy" });
    expect((other as { replaceConfirm?: unknown }).replaceConfirm).not.toHaveProperty("chats");
  });

  it("identifies Arc-managed keys as 'Arc-managed key' and legacy inline keys by last 4 chars only", async () => {
    const minted = await captureKey("Generated key", KEY_ONE, "router-minted", `${routerA.baseUrl}/v1`);
    const [ok] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: minted.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok).toBe(true);
    const [getOk, getPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
    expect(getOk).toBe(true);
    expect((getPayload as { replaceConfirm?: Record<string, unknown> }).replaceConfirm).toMatchObject({
      keyLabel: "Arc-managed key",
      isMintedKey: true,
    });
    expect((getPayload as { replaceConfirm?: Record<string, unknown> }).replaceConfirm?.keyLastChars).toBeUndefined();

    // Legacy inline key reports last 4 chars only, never the full key.
    await updateAuthProfileStoreWithLock({
      agentDir,
      accountWrite: true,
      updater: (store) => {
        store.profiles["cliproxy:default"] = {
          type: "api_key",
          provider: "cliproxy",
          key: KEY_ONE,
        };
        return true;
      },
    });
    const [, inlineGet] = await call("providers.get", { id: "cliproxy" }, operatorClient);
    const inlineFacts = (inlineGet as { replaceConfirm?: Record<string, unknown> }).replaceConfirm;
    expect(inlineFacts?.keyLastChars).toBe("…1111");
    expect(JSON.stringify(inlineGet)).not.toContain(KEY_ONE);
  });

  it("sends the new client key on the very next wire request for both cliproxy:default and derived virtual accounts after a confirmed replace", async () => {
    const first = await captureKey("Router key alpha", KEY_ONE);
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

    // Seed a synced virtual account under cliproxy:default holding the copied first keyRef (exact adapter-sync shape).
    await updateAuthProfileStoreWithLock({
      agentDir,
      accountWrite: true,
      updater: (store) => {
        const virtualCred: VirtualAccountCredential = {
          type: "api_key",
          provider: "anthropic",
          keyRef: { ...first.ref },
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
    // Place the seeded router copy into Default Pool just as the gateway's pool membership reconciler does on a
    // single-pool install; an unplaced account is fenced out of Default turns (D-1207 / D-1214).
    reconcileAccountPoolMembership();

    async function probeDirectAndVirtual(): Promise<{
      directAuth: string | undefined;
      virtualAuth: string | undefined;
    }> {
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      routerA.seenAuthHeaders.length = 0;

      // 1. Direct call on cliproxy:default (gateway management/discovery check outside any turn)
      const directResolved = await resolveApiKeyForProvider({
        provider: "cliproxy",
        profileId: "cliproxy:default",
        store,
        agentDir,
        cfg: {},
        turnContext: OUTSIDE_ANY_TURN,
      });
      const directRes = await fetch(`${getProvider("cliproxy")!.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${directResolved.apiKey}` },
      });
      expect(directRes.status).toBe(200);
      const directAuth = routerA.seenAuthHeaders.at(-1)?.auth;

      // 2. Virtual account call through resolveApiKeyForProvider + resolveOutboundTransport
      const virtualResolved = await resolveApiKeyForProvider({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        store,
        agentDir,
        cfg: {},
      });
      const transport = resolveOutboundTransport(
        store,
        "anthropic:via:cliproxy:a1",
        "anthropic/claude-sonnet-5-5",
        "chat",
        { clientToken: virtualResolved.apiKey }, // secret-scan-ok: runtime credential under test
      );
      expect(transport.ok && transport.mode === "virtual").toBe(true);
      if (!transport.ok || transport.mode !== "virtual") {
        throw new Error("expected virtual transport");
      }
      const virtualRes = await transport.fetch(`${transport.baseUrl}/messages`, {
        method: "POST",
        headers: {
          ...transport.headers,
          Authorization: `Bearer ${transport.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: transport.wireModelId, messages: [] }),
      });
      expect(virtualRes.status).toBe(200);
      const virtualAuth = routerA.seenAuthHeaders.at(-1)?.auth;
      return { directAuth, virtualAuth };
    }

    // Before replace: fake router receives KEY_ONE on both direct and virtual paths.
    const before = await probeDirectAndVirtual();
    expect(before).toEqual({
      directAuth: `Bearer ${KEY_ONE}`,
      virtualAuth: `Bearer ${KEY_ONE}`,
    });

    // Same-router save rotates KEY_TWO in place without needing acknowledgeReplace (T-1212 PR 2).
    const second = await captureKey("Router key beta", KEY_TWO);
    const [ok2, payload2] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
        credentialRef: second.ref,
        projectId: "project-a",
        requestedBy: "main",
      },
      operatorClient,
    );
    expect(ok2).toBe(true);
    expect(payload2).toMatchObject({ ok: true, rotated: true, profileId: "cliproxy:default" });

    // Immediately after replace (no manual flush or adapter sync): very next wire request carries KEY_TWO.
    const after = await probeDirectAndVirtual();
    expect(after).toEqual({
      directAuth: `Bearer ${KEY_TWO}`,
      virtualAuth: `Bearer ${KEY_TWO}`,
    });
    // And in-flight holders of KEY_ONE are swapped to KEY_TWO via router-key-rotation.
    expect(currentRouterKeyFor(KEY_ONE, "cliproxy:default")).toBe(KEY_TWO);
  });

  it("retires the old router key with no successor on a different-router replace so fake router B never receives router A's key (P2-1 / M7)", async () => {
    const KEY_B = "cpa-fake-wire-key-router-b"; // secret-scan-ok: synthetic test fixture
    const routerB = await startFakeRouter(new Set([KEY_B]));
    try {
      const first = await captureKey("Router A key", KEY_ONE);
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

      // Perform a same-router replace first (KEY_ONE -> KEY_TWO) so an active rotation entry exists (non-vacuous M7).
      const [, getSamePayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const sameFp = (getSamePayload as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const secondSame = await captureKey("Router A rotated key", KEY_TWO);
      const [okSame] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: secondSame.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: sameFp,
        },
        operatorClient,
      );
      expect(okSame).toBe(true);
      expect(currentRouterKeyFor(KEY_ONE, "cliproxy:default")).toBe(KEY_TWO);

      // Seed a derived virtual account and simulate an in-flight run that resolved KEY_TWO before moving to router B.
      await updateAuthProfileStoreWithLock({
        agentDir,
        accountWrite: true,
        updater: (store) => {
          const virtualCred: VirtualAccountCredential = {
            type: "api_key",
            provider: "anthropic",
            keyRef: { ...secondSame.ref },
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
      reconcileAccountPoolMembership();
      const preReplaceStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const inFlightResolved = await resolveApiKeyForProvider({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        store: preReplaceStore,
        agentDir,
        cfg: {},
      });
      expect(inFlightResolved.apiKey).toBe(KEY_TWO);

      const [, getPayload] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fingerprint = (getPayload as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyB = await captureKey("Router B key", KEY_B);
      const [ok2] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyB.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fingerprint,
        },
        operatorClient,
      );
      expect(ok2).toBe(true);
      expect(getProvider("cliproxy")?.baseUrl).toBe(`${routerB.baseUrl}/v1`);

      // Both KEY_ONE (previously rotated) and KEY_TWO (just replaced) are retired with no successor:
      // neither swaps to KEY_B, and both fail closed on virtual and direct paths.
      expect(currentRouterKeyFor(KEY_ONE, "cliproxy:default")).toBeUndefined();
      expect(currentRouterKeyFor(KEY_TWO, "cliproxy:default")).toBeUndefined();
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });
      expect(resolveRouterKeyState(KEY_TWO, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });
      expect(() => swapRetiredRouterKey({ apiKey: KEY_ONE })).toThrow(RouterKeyRetiredError);
      expect(() => swapRetiredRouterKey({ apiKey: KEY_TWO })).toThrow(RouterKeyRetiredError);

      routerB.seenAuthHeaders.length = 0;
      const postReplaceStore = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const staleTransport = resolveOutboundTransport(
        postReplaceStore,
        "anthropic:via:cliproxy:a1",
        "anthropic/claude-sonnet-5-5",
        "chat",
        { clientToken: inFlightResolved.apiKey }, // secret-scan-ok: stale in-flight key under test
      );
      expect(staleTransport.ok).toBe(false);
      if (!staleTransport.ok) {
        expect(staleTransport.reason).toBe("missing_client_token");
      }
      // Fake router B must never receive either of router A's keys.
      expect(
        routerB.seenAuthHeaders.some(
          (entry) => entry.auth === `Bearer ${KEY_ONE}` || entry.auth === `Bearer ${KEY_TWO}`,
        ),
      ).toBe(false);

      // A fresh call resolves KEY_B and succeeds against router B.
      const freshResolved = await resolveApiKeyForProvider({
        provider: "anthropic",
        profileId: "anthropic:via:cliproxy:a1",
        store: postReplaceStore,
        agentDir,
        cfg: {},
      });
      const freshTransport = resolveOutboundTransport(
        postReplaceStore,
        "anthropic:via:cliproxy:a1",
        "anthropic/claude-sonnet-5-5",
        "chat",
        { clientToken: freshResolved.apiKey }, // secret-scan-ok: runtime credential under test
      );
      expect(freshTransport.ok && freshTransport.mode === "virtual").toBe(true);
      if (!freshTransport.ok || freshTransport.mode !== "virtual") {
        throw new Error("expected virtual transport for router B");
      }
      const resB = await freshTransport.fetch(`${freshTransport.baseUrl}/messages`, {
        method: "POST",
        headers: {
          ...freshTransport.headers,
          Authorization: `Bearer ${freshTransport.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: freshTransport.wireModelId, messages: [] }),
      });
      expect(resB.status).toBe(200);
      expect(routerB.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_B}`);
      expect(routerB.seenAuthHeaders.some((entry) => entry.auth === `Bearer ${KEY_ONE}`)).toBe(false);
    } finally {
      await routerB.close();
    }
  });

  it("keeps the key working on a different-router address change with the same key (PROBE-E) and on moving back A -> B -> A (PROBE-F)", async () => {
    const KEY_B = "cpa-fake-wire-key-router-b-ef"; // secret-scan-ok: synthetic test fixture
    const routerB = await startFakeRouter(new Set([KEY_ONE, KEY_B]));
    try {
      const keyOneA = await captureKey("Router A key one", KEY_ONE);
      const [ok1] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: keyOneA.ref,
          projectId: "project-a",
          requestedBy: "main",
        },
        operatorClient,
      );
      expect(ok1).toBe(true);

      await updateAuthProfileStoreWithLock({
        agentDir,
        accountWrite: true,
        updater: (store) => {
          const virtualCred: VirtualAccountCredential = {
            type: "api_key",
            provider: "anthropic",
            keyRef: { ...keyOneA.ref },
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
      reconcileAccountPoolMembership();

      const sendVirtualCall = async () => {
        const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
        const resolved = await resolveApiKeyForProvider({
          provider: "anthropic",
          profileId: "anthropic:via:cliproxy:a1",
          store,
          agentDir,
          cfg: {},
        });
        const transport = resolveOutboundTransport(
          store,
          "anthropic:via:cliproxy:a1",
          "anthropic/claude-sonnet-5-5",
          "chat",
          { clientToken: resolved.apiKey }, // secret-scan-ok: runtime credential under test
        );
        expect(transport.ok && transport.mode === "virtual").toBe(true);
        if (!transport.ok || transport.mode !== "virtual") {
          throw new Error("expected virtual transport");
        }
        const res = await transport.fetch(`${transport.baseUrl}/messages`, {
          method: "POST",
          headers: {
            ...transport.headers,
            Authorization: `Bearer ${transport.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: transport.wireModelId, messages: [] }),
        });
        return res.status;
      };

      // Initial call at router A with KEY_ONE -> 200.
      routerA.seenAuthHeaders.length = 0;
      expect(await sendVirtualCall()).toBe(200);
      expect(routerA.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_ONE}`);

      // PROBE-E: Move to router B keeping the SAME key value KEY_ONE (new hostname for same router).
      const [, getE] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fpE = (getE as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyOneB = await captureKey("Router B same key one", KEY_ONE);
      const [okE] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyOneB.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fpE,
        },
        operatorClient,
      );
      expect(okE).toBe(true);
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({ status: "active" });
      expect(swapRetiredRouterKey({ apiKey: KEY_ONE })).toEqual({ apiKey: KEY_ONE });
      routerB.seenAuthHeaders.length = 0;
      expect(await sendVirtualCall()).toBe(200);
      expect(routerB.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_ONE}`);

      // PROBE-F: First move back to router A (KEY_ONE), then replace to router B with a DIFFERENT key (KEY_B,
      // which retires KEY_ONE with no successor), then move back to router A with KEY_ONE (which un-retires KEY_ONE).
      const [, getResetA] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fpResetA = (getResetA as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyOneResetA = await captureKey("Router A reset key one", KEY_ONE);
      const [okResetA] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: keyOneResetA.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fpResetA,
        },
        operatorClient,
      );
      expect(okResetA).toBe(true);

      const [, getF1] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fpF1 = (getF1 as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyBItem = await captureKey("Router B key B", KEY_B);
      const [okF1] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerB.baseUrl },
          credentialRef: keyBItem.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fpF1,
        },
        operatorClient,
      );
      expect(okF1).toBe(true);
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });
      routerB.seenAuthHeaders.length = 0;
      expect(await sendVirtualCall()).toBe(200);
      expect(routerB.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_B}`);

      // Move back to router A with KEY_ONE -> un-retires KEY_ONE and retires KEY_B.
      const [, getF2] = await call("providers.get", { id: "cliproxy" }, operatorClient);
      const fpF2 = (getF2 as { replaceConfirm?: { fingerprint?: string } }).replaceConfirm?.fingerprint;
      const keyOneBack = await captureKey("Router A key one back", KEY_ONE);
      const [okF2] = await call(
        "providers.connect",
        {
          provider: { id: "cliproxy", type: "cliproxy", baseUrl: routerA.baseUrl },
          credentialRef: keyOneBack.ref,
          projectId: "project-a",
          requestedBy: "main",
          acknowledgeReplace: fpF2,
        },
        operatorClient,
      );
      expect(okF2).toBe(true);
      expect(resolveRouterKeyState(KEY_ONE, "cliproxy:default")).toEqual({ status: "active" });
      expect(resolveRouterKeyState(KEY_B, "cliproxy:default")).toEqual({
        status: "retired_no_successor",
        connectionProfileId: "cliproxy:default",
      });
      expect(() => swapRetiredRouterKey({ apiKey: KEY_B })).toThrow(RouterKeyRetiredError);

      routerA.seenAuthHeaders.length = 0;
      expect(await sendVirtualCall()).toBe(200);
      expect(routerA.seenAuthHeaders.at(-1)?.auth).toBe(`Bearer ${KEY_ONE}`);
    } finally {
      await routerB.close();
    }
  });
});
