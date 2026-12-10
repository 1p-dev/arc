import { describe, expect, it, vi } from "vitest";
import { parseByoOAuthBundle } from "../byo-oauth/bundle.js";
import { createConnectionService } from "../service.js";
import { createCloudDriveConnectionAdapter, CLOUD_DRIVE_DESCRIPTORS } from "./adapter.js";
import {
  bodyText,
  CALLER,
  capturedSecretItem,
  intentStore,
  jsonResponse,
  memoryVault,
  urlOf,
} from "./cloud-drive.test-helpers.js";
import type { CloudDriveDescriptor } from "./types.js";

const STATE = "s".repeat(43);
const ORIGIN = "https://tenant.example.test";

type Case = {
  descriptor: CloudDriveDescriptor;
  authorizeHost: string;
  tokenUrl: string;
  extraParams: Record<string, string>;
  tokenBody: Record<string, unknown>;
  probeUrl: string;
  probeBody: Record<string, unknown>;
  remoteOptions: Record<string, string>;
  accountEmail: string;
  options?: Record<string, unknown>;
};

const DESCRIPTOR = Object.fromEntries(CLOUD_DRIVE_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]));

const CASES: Case[] = [
  {
    descriptor: DESCRIPTOR.dropbox,
    authorizeHost: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl: "https://api.dropboxapi.com/oauth2/token",
    extraParams: { token_access_type: "offline" },
    tokenBody: {
      access_token: "access-1", // secret-scan-ok: fixture
      refresh_token: "refresh-1", // secret-scan-ok: fixture
      expires_in: 14_400,
      token_type: "bearer",
      scope: "account_info.read files.content.read files.content.write files.metadata.read files.metadata.write",
    },
    probeUrl: "https://api.dropboxapi.com/2/users/get_current_account",
    probeBody: { email: "Owner@Example.com", root_info: { root_namespace_id: "900", home_namespace_id: "100" } },
    remoteOptions: { root_namespace: "900" },
    accountEmail: "owner@example.com",
  },
  {
    descriptor: DESCRIPTOR.onedrive,
    authorizeHost: "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token",
    extraParams: { response_mode: "query", prompt: "select_account" },
    tokenBody: {
      access_token: "access-1", // secret-scan-ok: fixture
      refresh_token: "refresh-1", // secret-scan-ok: fixture
      expires_in: 3_600,
      token_type: "Bearer",
      scope: "Files.ReadWrite.All Sites.Read.All User.Read openid email",
      id_token: `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ email: "owner@example.com" })).toString("base64url")}.sig`, // secret-scan-ok: fixture
    },
    probeUrl: "https://graph.microsoft.com/v1.0/me/drive?$select=id,driveType",
    probeBody: { id: "b!drive-1", driveType: "business" },
    remoteOptions: { drive_id: "b!drive-1", drive_type: "business" },
    accountEmail: "owner@example.com",
    options: { tenant: "Contoso.onmicrosoft.com" },
  },
  {
    descriptor: DESCRIPTOR.box,
    authorizeHost: "https://account.box.com/api/oauth2/authorize",
    tokenUrl: "https://api.box.com/oauth2/token",
    extraParams: {},
    tokenBody: {
      access_token: "access-1", // secret-scan-ok: fixture
      refresh_token: "refresh-1", // secret-scan-ok: fixture
      expires_in: 3_600,
      token_type: "bearer",
    },
    probeUrl: "https://api.box.com/2.0/users/me?fields=login",
    probeBody: { login: "owner@example.com" },
    remoteOptions: {},
    accountEmail: "owner@example.com",
  },
];

function harness(
  test: Case,
  responder?: (url: string, init?: RequestInit) => Response | undefined,
  state: () => string = () => STATE,
) {
  const id = test.descriptor.id;
  const vault = memoryVault([{ item: capturedSecretItem(id), material: Buffer.from("app-secret") }]);
  const store = intentStore();
  const deliver = vi.fn(async () => ({ status: "queued" as const, deliveryId: "delivery-1" }));
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const custom = responder?.(url, init);
    if (custom) {
      return custom;
    }
    if (url === test.tokenUrl) {
      return jsonResponse(test.tokenBody);
    }
    if (url === test.probeUrl || url.startsWith("https://api.box.com/2.0/users/me")) {
      return jsonResponse(test.probeBody);
    }
    if (url.startsWith("https://graph.microsoft.com/v1.0/me?")) {
      return jsonResponse({ mail: test.accountEmail });
    }
    return jsonResponse({}, 200);
  });
  const adapter = createCloudDriveConnectionAdapter(test.descriptor, {
    service: vault.service as any,
    store: store as any,
    deliver,
    fetch: fetch as unknown as typeof globalThis.fetch,
    env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: `${ORIGIN}/` },
    stateToken: state,
    now: () => 1_000,
  });
  return { adapter, vault, store, deliver, fetch, itemId: `${id}-client-1` };
}

async function connect(test: Case, h: ReturnType<typeof harness>) {
  await h.adapter.start({
    credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
    options: { clientId: "client-1", ...test.options },
    caller: CALLER,
  });
  return await h.adapter.oauthCallback({ state: STATE, code: "code-1" });
}

describe.each(CASES)("$descriptor.id user-owned app connection", (test) => {
  const id = test.descriptor.id;

  it("derives the callback from this instance's public URL and names the app permissions", async () => {
    const h = harness(test);
    const requirements = await h.adapter.requirements({ clientId: "client-1", ...test.options });
    expect(requirements.callbackUrl).toBe(`${ORIGIN}/oauth/${id}/callback`);
    expect(requirements.consoleUrl).toMatch(/^https:\/\//u);
    expect(Array.isArray(requirements.permissions)).toBe(true);
  });

  it("starts consent from the captured client with the provider's own parameters", async () => {
    const h = harness(test);
    const started = await h.adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
      options: { clientId: "client-1", ...test.options },
      caller: CALLER,
    });
    const url = new URL(String(started.authorizationUrl));
    expect(`${url.origin}${url.pathname}`).toBe(test.authorizeHost);
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/oauth/${id}/callback`);
    expect(url.searchParams.get("state")).toBe(STATE);
    for (const [key, value] of Object.entries(test.extraParams)) {
      expect(url.searchParams.get(key)).toBe(value);
    }
    expect(JSON.stringify(started)).not.toContain("app-secret");
    expect(JSON.stringify(h.store.intents.get(STATE))).not.toContain("app-secret");
    expect(h.vault.grants.some((grant) => grant.principalId === `${id}-setup` && grant.expiresAt)).toBe(true);
  });

  it("refuses a client that did not come through secure capture", async () => {
    const h = harness(test);
    const item = h.vault.item(h.itemId);
    item.metadata.tags = [id, "oauth-client"];
    item.metadata.provenance = { sourceType: "agent" };
    await expect(
      h.adapter.start({
        credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
        options: { clientId: "client-1", ...test.options },
        caller: CALLER,
      }),
    ).rejects.toThrow(/secure browser capture/u);
  });

  it("rejects bad options or a missing callback URL on own-app start before any Vault call", async () => {
    const h = harness(test);
    await expect(
      h.adapter.start({
        credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
        options: { clientId: "   " },
        caller: CALLER,
      }),
    ).rejects.toThrow(/clientId must be/u);
    if (id === "onedrive") {
      await expect(
        h.adapter.start({
          credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
          options: { tenant: "not valid!" },
          caller: CALLER,
        }),
      ).rejects.toThrow(/tenant must be/u);
    }
    const noCallback = createCloudDriveConnectionAdapter(test.descriptor, {
      service: h.vault.service as never,
      store: h.store as never,
      deliver: h.deliver,
      env: {},
    });
    await expect(
      noCallback.start({
        credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
        options: { clientId: "client-1", ...test.options },
        caller: CALLER,
      }),
    ).rejects.toThrow(/https|callback|public/iu);
    expect(h.vault.service.checkItemAccess).not.toHaveBeenCalled();
    expect(h.vault.service.getManagedItem).not.toHaveBeenCalled();
    expect(h.vault.service.grantItem).not.toHaveBeenCalled();
    expect(h.vault.service.resolveForIntegration).not.toHaveBeenCalled();
  });

  it("replaces the captured item with an oauth-bundle, grants the runtime and tells the chat", async () => {
    const h = harness(test);
    const result = await connect(test, h);
    expect(result.statusCode).toBe(200);
    const bundle = parseByoOAuthBundle(h.vault.material(h.itemId), id);
    expect(bundle).toMatchObject({ clientId: "client-1", clientSecret: "app-secret", refreshToken: "refresh-1" });
    expect(bundle.accountEmail).toBe(test.accountEmail);
    expect(h.vault.item(h.itemId).metadata).toMatchObject({ kind: "oauth-bundle", provenance: { provider: id } });
    expect(
      h.vault.grants.some((grant) => grant.principalId === id && grant.expiresAt === undefined && !grant.revokedAt),
    ).toBe(true);
    expect(h.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: CALLER.sessionKey,
        input: expect.objectContaining({
          type: "connection-status",
          data: expect.objectContaining({ adapter: id, status: "connected" }),
        }),
      }),
    );
    expect(JSON.stringify(h.deliver.mock.calls)).not.toMatch(/app-secret|refresh-1|access-1/u);
  });

  it("fails cleanly when the provider returns no refresh token", async () => {
    const h = harness(test, (url) =>
      url === test.tokenUrl ? jsonResponse({ ...test.tokenBody, refresh_token: undefined }) : undefined,
    );
    const result = await connect(test, h);
    expect(result.html).toContain("Connection not completed");
    expect(h.store.intents.get(STATE)).toMatchObject({ status: "failed", errorCode: "missing_refresh_token" });
    expect(h.vault.item(h.itemId).metadata.kind).toBe("credential-bundle");
  });

  it("reports drive readiness with the non-secret remote options on status", async () => {
    const h = harness(test);
    await connect(test, h);
    const status = await h.adapter.status({
      credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
      caller: CALLER,
    });
    expect(status).toMatchObject({ status: "connected", drive: { status: "ready" } });
    await expect(h.adapter.driveReadiness({ caller: CALLER })).resolves.toEqual({
      status: "ready",
      connectionId: h.itemId,
      accountEmail: test.accountEmail,
      remoteOptions: test.remoteOptions,
    });
  });

  it("disconnects back to a reusable client", async () => {
    const h = harness(test);
    await connect(test, h);
    const result = await h.adapter.disconnect({
      credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
      caller: CALLER,
    });
    expect(result.remoteRevocation).toBe(test.descriptor.revoke ? "revoked" : "unsupported");
    expect(h.vault.item(h.itemId).metadata.kind).toBe("credential-bundle");
    expect(JSON.parse(h.vault.material(h.itemId).toString("utf8"))).toMatchObject({
      clientId: "client-1",
      clientSecret: "app-secret",
    });
    expect(h.vault.grants.filter((grant) => grant.principalId === id && !grant.revokedAt)).toEqual([]);
  });
});

describe("cloud drive adapter specifics", () => {
  it("fails a Dropbox grant that lacks the app permissions folder sync needs", async () => {
    const test = CASES[0];
    const h = harness(test, (url) =>
      url === test.tokenUrl ? jsonResponse({ ...test.tokenBody, scope: "files.metadata.read" }) : undefined,
    );
    const result = await connect(test, h);
    expect(h.store.intents.get(STATE)).toMatchObject({ status: "failed", errorCode: "missing_scopes" });
    // The page says what to fix in the app's settings, naming the permissions.
    expect(result.html).toContain("Permissions missing");
    expect(result.html).toContain("files.content.write");
  });

  it("keeps a single-tenant OneDrive registration on its tenant when re-consent and reconnect pass no tenant", async () => {
    const test = CASES[1];
    // Each start is its own intent: a reused state would complete from Vault without an exchange.
    const states = ["a", "b", "c", "d", "e"].map((letter) => letter.repeat(43));
    let next = 0;
    const h = harness(test, undefined, () => states[next++] ?? "z".repeat(43));
    await h.adapter.start({
      credentialRef: { source: "vault", provider: "player-one", id: h.itemId },
      options: { clientId: "client-1", ...test.options },
      caller: CALLER,
    });
    await h.adapter.oauthCallback({ state: states[0], code: "code-1" });
    const ref = { source: "vault" as const, provider: "player-one" as const, id: h.itemId };
    const tenantUrls = () =>
      h.fetch.mock.calls
        .map(([url]) => urlOf(url))
        .filter((url) => url.startsWith("https://login.microsoftonline.com"));

    // missing_scope: start again with the connection and no options, or with the form's default.
    for (const options of [{}, { tenant: "common" }]) {
      h.fetch.mockClear();
      const started = await h.adapter.start({ credentialRef: ref, options, caller: CALLER });
      const url = new URL(String(started.authorizationUrl));
      expect(`${url.origin}${url.pathname}`).toBe(test.authorizeHost);
      await h.adapter.oauthCallback({ state: String(started.connectionId), code: "code-2" });
      expect(tenantUrls()).toEqual([test.tokenUrl]);
      expect(parseByoOAuthBundle(h.vault.material(h.itemId), "onedrive").options).toEqual({
        tenant: "contoso.onmicrosoft.com",
      });
    }

    // Disconnected back to a reusable client, then connected again without a tenant.
    await h.adapter.disconnect({ credentialRef: ref, caller: CALLER });
    const restarted = await h.adapter.start({ credentialRef: ref, options: {}, caller: CALLER });
    expect(String(restarted.authorizationUrl)).toContain("/contoso.onmicrosoft.com/oauth2/v2.0/authorize");

    // An explicit tenant still wins over the stored one.
    const moved = await h.adapter.start({ credentialRef: ref, options: { tenant: "organizations" }, caller: CALLER });
    expect(String(moved.authorizationUrl)).toContain("/organizations/oauth2/v2.0/authorize");
  });

  it("sends the Microsoft scopes on the token request and Box its refresh token on revocation", async () => {
    const onedrive = harness(CASES[1]);
    await connect(CASES[1], onedrive);
    const tokenCall = onedrive.fetch.mock.calls.find(([url]) => urlOf(url) === CASES[1].tokenUrl);
    expect(new URLSearchParams(bodyText(tokenCall?.[1])).get("scope")).toContain("Files.ReadWrite.All");

    const box = harness(CASES[2]);
    await connect(CASES[2], box);
    await box.adapter.disconnect({
      credentialRef: { source: "vault", provider: "player-one", id: box.itemId },
      caller: CALLER,
    });
    const revoke = box.fetch.mock.calls.find(([url]) => urlOf(url) === "https://api.box.com/oauth2/revoke");
    const form = new URLSearchParams(bodyText(revoke?.[1]));
    expect(form.get("token")).toBe("refresh-1");
    expect(form.get("client_secret")).toBe("app-secret");
    expect(new Headers(revoke?.[1]?.headers).get("authorization")).toBeNull();
  });

  it("registers all three adapters in the connection service and routes access tokens by provider", async () => {
    const vault = memoryVault([]);
    const service = createConnectionService({
      service: vault.service as any,
      store: intentStore() as any,
      deliver: vi.fn(async () => ({ status: "queued" as const, deliveryId: "delivery-1" })),
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: ORIGIN },
    });
    const ids = (await service.runtime.catalogue()).map((manifest) => manifest.id);
    expect(ids).toEqual(expect.arrayContaining(["dropbox", "onedrive", "box"]));
    await expect(service.runtime.cloudDriveReadiness({ provider: "box", caller: CALLER })).resolves.toEqual({
      status: "missing_connection",
    });
    // Google Drive takes the same token path now, through the Google Workspace adapter, which
    // looks the connection up in Vault rather than calling the drive unsupported.
    const drive = service.runtime.cloudDriveAccessToken({ provider: "gdrive", connectionId: "x", caller: CALLER });
    await expect(drive).rejects.toThrow();
    await expect(drive).rejects.not.toThrow(/unsupported cloud drive/u);
  });
});
