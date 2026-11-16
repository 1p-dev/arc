/**
 * The Connections page's path against a real Vault: the mocks elsewhere cannot
 * say whether Vault lets the page's caller use a secret the operator typed.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { VaultAccessDeniedError, VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import { saveUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import { serializeByoOAuthBundle } from "./byo-oauth/bundle.js";
import { connectedMetadata, disconnectedMetadata } from "./byo-oauth/vault-items.js";
import { CLOUD_DRIVE_DESCRIPTORS } from "./cloud-drive/adapter.js";
import { intentStore } from "./cloud-drive/cloud-drive.test-helpers.js";
import { projectConnectionBrokerMaterial } from "./material-projector.js";
import { CONNECTIONS_PAGE_SESSION } from "./runtime.js";
import { withFreeSecretNames } from "./secret-names.js";
import { createConnectionService } from "./service.js";

const PAGE_CALLER = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };
const OPERATOR = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "test",
  purpose: "put a secret in Vault some other way",
  operator: true,
} as const;

describe("connecting from the Connections page, against a real Vault", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "connections-page-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 11) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store });
    await vault.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connections = (fetch?: typeof globalThis.fetch) =>
    createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: intentStore() as any,
      service: vault,
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
      ...(fetch ? { fetch } : {}),
    }).runtime;

  /** What the page's capture does: the operator's secret, saved as main's, as a form card saves it. */
  const captureSecret = async (name = "dropbox-app", projectId?: string) =>
    await saveUserPromptVaultCredential(
      {
        name,
        value: "dropbox-app-secret",
        agentId: "main",
        ...(projectId ? { projectId } : {}),
        fieldId: "credentialRef",
        title: "Dropbox app client secret",
        kind: "credential-bundle",
        tags: ["dropbox", "oauth-client", "cloud-drive"],
      },
      { service: vault },
    );

  it("starts a connection from a secret the operator typed, and never gives it back", async () => {
    const saved = await captureSecret();
    const started = await connections().start({
      adapter: "dropbox",
      credentialRef: saved.ref,
      options: { clientId: "app-key" },
      caller: PAGE_CALLER,
    });
    const url = new URL(String(started.authorizationUrl));
    expect(url.origin + url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("app-key");
    expect(JSON.stringify(started)).not.toContain("dropbox-app-secret");
  });

  it("refuses a secret that did not come through capture", async () => {
    const item = await vault.createItem(OPERATOR, {
      metadata: { kind: "credential-bundle", title: "Pasted elsewhere", tags: ["dropbox"], aliases: [] } as any,
      material: Buffer.from("not-captured"),
      creator: { principalType: "agent", principalId: "main" },
      initialAccess: "creator",
    } as any);
    await vault.grantItem(OPERATOR, {
      itemId: item.id,
      principalType: "agent",
      principalId: "main",
      actions: ["discover", "use", "manage"],
    } as any);
    await expect(
      connections().start({
        adapter: "dropbox",
        credentialRef: { source: "vault", provider: "player-one", id: item.id },
        options: { clientId: "app-key" },
        caller: PAGE_CALLER,
      }),
    ).rejects.toThrow(/secure browser capture/);
  });

  describe("once an account is connected", () => {
    const dropbox = () => {
      const descriptor = CLOUD_DRIVE_DESCRIPTORS.find((entry) => entry.id === "dropbox");
      if (!descriptor) {
        throw new Error("no Dropbox descriptor");
      }
      return descriptor;
    };
    /** What a finished sign-in does to the secret's item: it becomes the connection, under the same name. */
    const signIn = async (itemId: string) => {
      const item = await vault.getManagedItem(OPERATOR, itemId);
      return await vault.replaceItem(OPERATOR, itemId, {
        metadata: connectedMetadata(dropbox(), item.metadata, "intent-1", "me@example.com"),
        material: Buffer.from("{}"),
      });
    };

    it("lists it, with who is signed in", async () => {
      const saved = await captureSecret();
      await signIn(saved.item.id);
      await expect(connections().list()).resolves.toEqual([
        expect.objectContaining({
          adapter: "dropbox",
          accountEmail: "me@example.com",
          gives: ["storage"],
          connectionRef: expect.objectContaining({ id: saved.item.id }),
        }),
      ]);
    });

    it("refuses a second secret under the same name, which is why a further account takes its own", async () => {
      const first = await captureSecret();
      await signIn(first.item.id);
      await expect(captureSecret()).rejects.toThrow(/kind/i);
      const second = await captureSecret("dropbox-app-2");
      expect(second.item.id).not.toBe(first.item.id);
      expect((await vault.getManagedItem(OPERATOR, first.item.id)).metadata.kind).toBe("oauth-bundle");
    });

    it("gets a free name from the catalogue, so both chat and the page can add a second account", async () => {
      const first = await captureSecret();
      await signIn(first.item.id);
      const runtime = connections();
      const [manifest] = withFreeSecretNames(await runtime.catalogue({ adapter: "dropbox" }), await runtime.list(), 36);
      const field = manifest?.setup.steps.flatMap((step) => step.form.fields).find((entry) => entry.persist);
      expect(field?.persist?.name).toBe("dropbox-app-10");
      const second = await captureSecret(field?.persist?.name);
      expect(second.item.id).not.toBe(first.item.id);
    });

    it("keeps the plain name while nothing is connected, so a retry replaces its own secret", async () => {
      const runtime = connections();
      const [manifest] = withFreeSecretNames(await runtime.catalogue({ adapter: "dropbox" }), await runtime.list());
      const field = manifest?.setup.steps.flatMap((step) => step.form.fields).find((entry) => entry.persist);
      expect(field?.persist?.name).toBe("dropbox-app");
    });

    it("takes the plain name again after a disconnect, keeping one item", async () => {
      const first = await captureSecret();
      const connected = await signIn(first.item.id);
      await vault.replaceItem(OPERATOR, first.item.id, {
        metadata: disconnectedMetadata(dropbox(), connected.metadata),
        material: Buffer.from("client"),
      });
      const again = await captureSecret();
      expect(again.item.id).toBe(first.item.id);
      expect(again.rotated).toBe(true);
    });
  });

  describe("an agent using a connected account", () => {
    const REFRESH = "refresh-token-value"; // secret-scan-ok: a test fixture
    const CLIENT = "client-secret-value"; // secret-scan-ok: a test fixture
    const bundle = () =>
      serializeByoOAuthBundle({
        provider: "dropbox",
        clientId: "client-id",
        clientSecret: CLIENT,
        refreshToken: REFRESH,
        scopes: ["files.content.read"],
        options: {},
      });
    /** A connected Dropbox holding a real bundle, as a finished sign-in leaves it. */
    const connected = async (projectId?: string) => {
      const saved = await captureSecret("dropbox-app", projectId);
      const item = await vault.getManagedItem(OPERATOR, saved.item.id);
      const descriptor = CLOUD_DRIVE_DESCRIPTORS.find((entry) => entry.id === "dropbox");
      await vault.replaceItem(OPERATOR, saved.item.id, {
        metadata: connectedMetadata(descriptor!, item.metadata, "intent-1", "me@example.com"),
        material: bundle(),
      });
      // As the callback leaves it: the runtime may draw on the connection, under its own name.
      await vault.grantItem(OPERATOR, {
        itemId: saved.item.id,
        principalType: "integration",
        principalId: "dropbox",
        actions: ["use"],
      } as never);
      return { source: "connection" as const, provider: "player-one" as const, adapter: "dropbox", id: saved.item.id };
    };
    const tokenAnswers = (status: number, body: Record<string, unknown>) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof globalThis.fetch;
    const FRESH = tokenAnswers(200, { access_token: "short-lived-token", expires_in: 3600 }); // secret-scan-ok: a test fixture

    it("opens the provider's API on its own host, with the token added by the broker", async () => {
      const connectionRef = await connected();
      const prepared = await connections(FRESH).prepareUse({
        connectionRef,
        capability: "api",
        transport: "proxy",
        caller: PAGE_CALLER,
      });
      expect(prepared.consumer).toBe("dropbox");
      const binding = store.getUseBinding(prepared.bindingId);
      expect(binding?.policy).toMatchObject({
        protocol: "http",
        host: "api.dropboxapi.com",
        scheme: "https",
        injection: { type: "bearer" },
        allowPrivateNetwork: false,
      });
    });

    it("makes the provider call itself, on the capability's host with the token, for an agent Vault allows", async () => {
      const connectionRef = await connected();
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const href = String(url);
        if (href.includes("oauth2/token")) {
          return new Response(JSON.stringify({ access_token: "short-lived-token", expires_in: 3600 }), { status: 200 }); // secret-scan-ok: fixture
        }
        calls.push({ url: href, init: init ?? {} });
        return new Response(JSON.stringify({ entries: [{ name: "Photos" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof globalThis.fetch;
      const answered = await connections(fetch).request({
        connectionRef,
        capability: "api",
        method: "post",
        path: "/2/files/list_folder",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "" }),
        caller: PAGE_CALLER,
      });
      expect(answered).toMatchObject({ status: 200, truncated: false });
      expect(JSON.parse(answered.body ?? "{}")).toEqual({ entries: [{ name: "Photos" }] });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://api.dropboxapi.com/2/files/list_folder");
      expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer short-lived-token");
      expect(calls[0]?.init.redirect).toBe("error");
    });

    it("keeps a request to the capability's paths, methods and headers", async () => {
      const connectionRef = await connected();
      const base = { connectionRef, capability: "api", method: "POST", caller: PAGE_CALLER };
      const runtime = connections(FRESH);
      // Outside the capability's part of the API: the connection does not give that.
      await expect(runtime.request({ ...base, path: "/oauth2/token" })).rejects.toMatchObject({
        code: "missing_capability",
      });
      // A call that is wrong in itself is the agent's to correct, and says nothing of reconnecting.
      await expect(runtime.request({ ...base, path: "2/files/list_folder" })).rejects.toMatchObject({
        code: "invalid_request",
      });
      await expect(runtime.request({ ...base, path: "/2/../../oauth2/token" })).rejects.toMatchObject({
        code: "invalid_request",
      });
      await expect(
        runtime.request({ ...base, path: "/2/files/list_folder", headers: { Authorization: "Bearer mine" } }),
      ).rejects.toMatchObject({ code: "invalid_request" });
      await expect(runtime.request({ ...base, method: "TRACE", path: "/2/files/list_folder" })).rejects.toMatchObject({
        code: "invalid_request",
      });
      await expect(
        runtime.request({ ...base, method: "GET", path: "/2/files/list_folder", body: "{}" }),
      ).rejects.toMatchObject({ code: "invalid_request" });
    });

    it("refuses the call to an agent Vault has not given the account", async () => {
      const connectionRef = await connected();
      await expect(
        connections(FRESH).request({
          connectionRef,
          capability: "api",
          method: "POST",
          path: "/2/files/list_folder",
          caller: { sessionKey: "agent:worker:main", agentId: "worker" },
        }),
      ).rejects.toThrow(VaultAccessDeniedError);
    });

    it("refuses a worker agent in the connection's own project, after the owner agent has used it there", async () => {
      const projectId = "project-1";
      const connectionRef = await connected(projectId);
      expect((await vault.getManagedItem(OPERATOR, connectionRef.id)).projectId).toBe(projectId);
      const call = { connectionRef, capability: "api", method: "POST", path: "/2/files/list_folder" };
      const runtime = connections(FRESH);
      // The owner's use leaves a grant behind. It is the owner's, so the project's other agents gain nothing by it.
      await expect(runtime.request({ ...call, caller: { ...PAGE_CALLER, projectId } })).resolves.toMatchObject({
        status: 200,
      });
      await expect(
        runtime.request({ ...call, caller: { sessionKey: "agent:worker:main", agentId: "worker", projectId } }),
      ).rejects.toThrow(VaultAccessDeniedError);
      const grants = await vault.listItemGrants(OPERATOR, connectionRef.id);
      expect(grants.filter((grant) => grant.principalType === "project")).toEqual([]);
    });

    it("gives the broker a short-lived token, never the bundle", async () => {
      const connectionRef = await connected();
      connections(FRESH);
      // The binding `connections use` writes for Dropbox's API: the broker hands the token to no other.
      const projected = await projectConnectionBrokerMaterial({
        material: bundle(),
        binding: {
          consumer: "dropbox",
          itemId: connectionRef.id,
          policy: {
            protocol: "http",
            transport: "structured",
            scheme: "https",
            host: "api.dropboxapi.com",
            port: 443,
            pathPrefixes: ["/2/"],
            injection: { type: "bearer" },
            envAliases: [],
            allowPrivateNetwork: false,
          },
        },
        session: { consumer: "dropbox" },
        context: { consumer: "dropbox" },
      } as never);
      const text = projected.toString("utf8");
      expect(text).toBe("short-lived-token");
      expect(text).not.toContain(REFRESH);
      expect(text).not.toContain(CLIENT);
    });

    it("says a sign-in stopped working, as needs_reconnect", async () => {
      const connectionRef = await connected();
      await expect(
        connections(tokenAnswers(400, { error: "invalid_grant" })).prepareUse({
          connectionRef,
          capability: "api",
          caller: PAGE_CALLER,
        }),
      ).rejects.toMatchObject({ name: "ConnectionFailure", code: "needs_reconnect", adapter: "dropbox" });
    });

    it("says what a connection does not give, as missing_capability", async () => {
      const connectionRef = await connected();
      await expect(
        connections(FRESH).prepareUse({ connectionRef, capability: "mail", caller: PAGE_CALLER }),
      ).rejects.toMatchObject({ code: "missing_capability" });
    });

    it("says a client secret is not a connection yet, as not_connected", async () => {
      const saved = await captureSecret();
      await expect(
        connections(FRESH).prepareUse({
          connectionRef: { source: "connection", provider: "player-one", adapter: "dropbox", id: saved.item.id },
          capability: "api",
          caller: PAGE_CALLER,
        }),
      ).rejects.toMatchObject({ code: "not_connected" });
    });

    it("refuses an agent Vault has not given the account", async () => {
      const connectionRef = await connected();
      await expect(
        connections(FRESH).prepareUse({
          connectionRef,
          capability: "api",
          caller: { sessionKey: "agent:worker:main", agentId: "worker" },
        }),
      ).rejects.toThrow(VaultAccessDeniedError);
    });
  });

  it("does not list a saved client secret as a connection", async () => {
    await captureSecret();
    await expect(connections().list()).resolves.toEqual([]);
  });
});
