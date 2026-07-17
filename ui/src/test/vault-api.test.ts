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

  it("uses a reusable temporary token and never sends raw material to management", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: "vault:temporary", expiresAt: Date.now() + 1000 }), { // secret-scan-ok
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            temporaryTokenRetained: true,
            item: {
              ref: { source: "vault", provider: "easy", id: "item-1" },
              status: "active",
              currentVersion: 1,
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

    await createVaultApi(gateway).create(metadata, "raw-secret-value");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [storeUrl, storeInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const [manageUrl, manageInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(storeUrl).toBe("https://gateway.example.test/__jobs__/vault/store");
    expect(JSON.parse(String(storeInit.body))).toMatchObject({ value: "raw-secret-value" });
    expect(manageUrl).toBe("https://gateway.example.test/__jobs__/vault/admin");
    expect(JSON.parse(String(manageInit.body))).toMatchObject({
      action: "create",
      materialToken: "vault:temporary", // secret-scan-ok
      metadata,
    });
    expect(String(manageInit.body)).not.toContain("raw-secret-value");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/invalidate"))).toBe(false);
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
      ref: { source: "vault" as const, provider: "easy" as const, id: "item-1" },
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
});
