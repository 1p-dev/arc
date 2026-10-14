import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { createVaultApi, type VaultItemMetadata } from "@/gateway/vaultApi";

const metadata: VaultItemMetadata = {
  kind: "api-key",
  title: "Example API key",
  description: "Used by the example integration.",
  tags: ["example"],
  aliases: ["EXAMPLE_API_KEY"],
};

describe("vault HTTP API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes a valid site-assist definition", async () => {
    const [listModule, detailsModule] = await Promise.all([
      import("@/components/settings/VaultSection"),
      import("@/components/settings/VaultItemDetails"),
    ]);
    expect(listModule.VaultSection).toBeTypeOf("function");
    expect(detailsModule.VaultItemDetails).toBeTypeOf("function");
  });

  it("captures material through the isolated upload channel", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ uploadPath: "/__jobs__/vault/capture/one-use-nonce" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            receipt: {
              id: "receipt-1",
              ref: { source: "vault", provider: "player-one", id: "item-1" },
              itemVersion: 1,
              capturedAt: 1,
            },
            item: {
              ref: { source: "vault", provider: "player-one", id: "item-1" },
              status: "active",
              currentVersion: 1,
              policyEpoch: 1,
              createdAt: 1,
              updatedAt: 1,
              metadata,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = {
      httpBaseUrl: "https://gateway.example.test",
      token: "device-token", // secret-scan-ok
    } as GatewayClient;

    await createVaultApi(gateway, { projectId: "project-current" }).create(
      metadata,
      "raw-secret-value",
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [beginUrl, beginInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [uploadUrl, uploadInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(beginUrl).toBe("https://gateway.example.test/__jobs__/vault/capture/begin");
    expect(JSON.parse(String(beginInit.body))).toEqual({
      operation: "create",
      projectId: "project-current",
      metadata,
    });
    expect(String(beginInit.body)).not.toContain("raw-secret-value");
    expect(uploadUrl).toBe("https://gateway.example.test/__jobs__/vault/capture/one-use-nonce");
    expect(uploadInit.method).toBe("PUT");
    expect(uploadInit.headers).toMatchObject({
      "Content-Type": "application/octet-stream",
    });
    expect(uploadInit.body).toBeInstanceOf(Blob);
    const uploadedMaterial = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(uploadInit.body as Blob);
    });
    expect(uploadedMaterial).toBe("raw-secret-value");
  });

  it("requests a bounded searchable item page with an opaque cursor", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          items: [],
          total: 27,
          nextCursor: "opaque-next-page",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = {
      httpBaseUrl: "https://gateway.example.test",
      token: "device-token", // secret-scan-ok
    } as GatewayClient;

    const page = await createVaultApi(gateway).items({
      query: "openai primary",
      kind: "api-key",
      cursor: "opaque-current-page",
      limit: 50,
    });

    expect(page).toEqual({ items: [], total: 27, nextCursor: "opaque-next-page" });
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      action: "items",
      query: "openai primary",
      kind: "api-key",
      cursor: "opaque-current-page",
      limit: 50,
    });
  });

  it("scopes management calls to the selected project and loads one item", async () => {
    const item = {
      ref: { source: "vault" as const, provider: "player-one" as const, id: "item-1" },
      projectId: "project-current",
      status: "active",
      currentVersion: 1,
      createdAt: 1,
      updatedAt: 1,
      metadata,
    };
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, item }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = {
      httpBaseUrl: "https://gateway.example.test",
      token: "device-token", // secret-scan-ok
    } as GatewayClient;

    await expect(
      createVaultApi(gateway, { projectId: "project-current" }).item(item.ref),
    ).resolves.toMatchObject({ projectId: "project-current" });
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      action: "item",
      ref: item.ref,
      projectId: "project-current",
    });
  });

  it("preflights references and sends a distinct force-delete confirmation", async () => {
    const ref = { source: "vault" as const, provider: "player-one" as const, id: "item-1" };
    const references = [
      {
        referenceId: "voice:default",
        kind: "integration-link" as const,
        source: "voice-credentials",
        location: "Voice credential default",
      },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, references }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, deleted: ref, forced: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = {
      httpBaseUrl: "https://gateway.example.test",
      token: "device-token", // secret-scan-ok
    } as GatewayClient;
    const api = createVaultApi(gateway, { projectId: "project-current" });

    await expect(api.references(ref)).resolves.toEqual(references);
    await expect(api.delete(ref, { force: true })).resolves.toMatchObject({ forced: true });

    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      action: "references",
      ref,
      projectId: "project-current",
    });
    expect(JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body))).toEqual({
      action: "delete",
      ref,
      force: true,
      confirm: "force-delete:item-1",
      projectId: "project-current",
    });
  });

  it("releases a live broker session through the selected project", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, revoked: true, brokerRevoked: true }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = {
      httpBaseUrl: "https://gateway.example.test",
      token: "device-token", // secret-scan-ok
    } as GatewayClient;

    await expect(
      createVaultApi(gateway, { projectId: "project-current" }).revokeSession("session-1"),
    ).resolves.toMatchObject({ revoked: true, brokerRevoked: true });
    expect(JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body))).toEqual({
      action: "session_revoke",
      sessionId: "session-1",
      projectId: "project-current",
    });
  });
});
