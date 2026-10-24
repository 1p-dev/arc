import { describe, expect, it, vi } from "vitest";
import { serializeByoOAuthBundle } from "../byo-oauth/bundle.js";
import { createCloudDriveConnectionAdapter } from "./adapter.js";
import { BOX_DESCRIPTOR } from "./box.js";
import { CALLER, intentStore, jsonResponse, memoryVault, urlOf } from "./cloud-drive.test-helpers.js";
import { DROPBOX_DESCRIPTOR, dropboxTeamNamespaceParams } from "./dropbox.js";
import { ONEDRIVE_DESCRIPTOR } from "./onedrive.js";
import { aggregateDriveReadiness } from "./readiness.js";
import type { CloudDriveDescriptor } from "./types.js";

function connectedItem(provider: string, id: string, accountHint?: string) {
  return {
    item: {
      id,
      projectId: "project-1",
      status: "active",
      currentVersion: 2,
      metadata: {
        kind: "oauth-bundle",
        exposure: "secure-only",
        title: provider,
        tags: [provider, "oauth", "cloud-drive"],
        aliases: [],
        provenance: { provider, ...(accountHint ? { accountHint } : {}) },
      },
    },
    material: serializeByoOAuthBundle({
      provider,
      clientId: "client-1",
      clientSecret: "secret-1", // secret-scan-ok: fixture
      refreshToken: "refresh-1", // secret-scan-ok: fixture
      scopes: [],
      options: provider === "onedrive" ? { tenant: "common" } : {},
    }),
  };
}

function adapterWith(
  descriptor: CloudDriveDescriptor,
  items: ReturnType<typeof connectedItem>[],
  probe: (url: string) => Response | Promise<Response>,
) {
  const vault = memoryVault(items);
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    if (url.includes("/token")) {
      return jsonResponse({ access_token: "access-1", expires_in: 3_600, token_type: "Bearer" }); // secret-scan-ok: fixture
    }
    return await probe(url);
  });
  return createCloudDriveConnectionAdapter(descriptor, {
    service: vault.service as any,
    store: intentStore() as any,
    deliver: vi.fn(),
    fetch: fetch as unknown as typeof globalThis.fetch,
    env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
  });
}

describe("cloud drive readiness", () => {
  it("is missing_connection with no connected account", async () => {
    const adapter = adapterWith(BOX_DESCRIPTOR, [], () => jsonResponse({}));
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toEqual({ status: "missing_connection" });
  });

  it("asks the user to choose between several accounts without spending a refresh", async () => {
    const probe = vi.fn(() => jsonResponse({}));
    const adapter = adapterWith(
      BOX_DESCRIPTOR,
      [connectedItem("box", "box-1", "a@example.com"), connectedItem("box", "box-2")],
      probe,
    );
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toEqual({
      status: "choose_account",
      accounts: [{ connectionId: "box-1", accountEmail: "a@example.com" }, { connectionId: "box-2" }],
    });
    expect(probe).not.toHaveBeenCalled();
  });

  it.each([
    [DROPBOX_DESCRIPTOR, jsonResponse({ error_summary: "expired_access_token/" }, 401), "reconnect_required"],
    [DROPBOX_DESCRIPTOR, jsonResponse({ error_summary: "missing_scope/account_info.read" }, 401), "missing_scope"],
    [ONEDRIVE_DESCRIPTOR, jsonResponse({ error: { code: "accessDenied" } }, 403), "missing_scope"],
    [ONEDRIVE_DESCRIPTOR, jsonResponse({ error: { code: "itemNotFound" } }, 404), "drive_unavailable"],
    [BOX_DESCRIPTOR, jsonResponse({}, 503), "temporarily_unavailable"],
  ] as const)("maps a refused %s probe to %s", async (descriptor, response, status) => {
    const adapter = adapterWith(descriptor, [connectedItem(descriptor.id, `${descriptor.id}-1`)], () => response);
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toMatchObject({
      status,
      connectionId: `${descriptor.id}-1`,
    });
  });

  it("is temporarily_unavailable when the provider cannot be reached", async () => {
    const adapter = adapterWith(ONEDRIVE_DESCRIPTOR, [connectedItem("onedrive", "onedrive-1")], () => {
      throw new TypeError("fetch failed");
    });
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toMatchObject({
      status: "temporarily_unavailable",
    });
  });

  it("is reconnect_required when the refresh token has been revoked", async () => {
    const vault = memoryVault([connectedItem("dropbox", "dropbox-1")]);
    const adapter = createCloudDriveConnectionAdapter(DROPBOX_DESCRIPTOR, {
      service: vault.service as any,
      store: intentStore() as any,
      deliver: vi.fn(),
      fetch: (async () => jsonResponse({ error: "invalid_grant" }, 400)) as unknown as typeof globalThis.fetch,
    });
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toMatchObject({ status: "reconnect_required" });
  });

  it("does not list an item Vault refuses this project", async () => {
    const vault = memoryVault([connectedItem("box", "box-1")]);
    vault.service.checkItemAccess.mockResolvedValue({ allowed: false } as any);
    const adapter = createCloudDriveConnectionAdapter(BOX_DESCRIPTOR, {
      service: vault.service as any,
      store: intentStore() as any,
      deliver: vi.fn(),
    });
    await expect(adapter.driveReadiness({ caller: CALLER })).resolves.toEqual({ status: "missing_connection" });
  });

  it("pins a Dropbox team namespace only when root and home differ", () => {
    expect(dropboxTeamNamespaceParams({ root_namespace_id: "9", home_namespace_id: "1" })).toEqual({
      root_namespace: "9",
    });
    expect(dropboxTeamNamespaceParams({ root_namespace_id: "1", home_namespace_id: "1" })).toEqual({});
    expect(dropboxTeamNamespaceParams(undefined)).toEqual({});
  });

  it("prefers the most actionable single-account failure", () => {
    expect(aggregateDriveReadiness([{ status: "missing_scope", connectionId: "a" }])).toEqual({
      status: "missing_scope",
      connectionId: "a",
    });
  });
});
