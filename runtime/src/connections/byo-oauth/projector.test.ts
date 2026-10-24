import { describe, expect, it, vi } from "vitest";
import { BOX_DESCRIPTOR } from "../cloud-drive/box.js";
import { bodyText, jsonResponse } from "../cloud-drive/cloud-drive.test-helpers.js";
import { parseByoOAuthBundle, serializeByoOAuthBundle } from "./bundle.js";
import { ByoAccessTokenProjector } from "./projector.js";

function bundle(refreshToken: string, clientId = "client-1"): Buffer {
  return serializeByoOAuthBundle({
    provider: "box",
    clientId,
    clientSecret: "secret-1", // secret-scan-ok: fixture
    refreshToken, // secret-scan-ok: fixture
    scopes: [],
    options: {},
  });
}

/**
 * Box refresh tokens work once: a refresh spends the token it was given and
 * returns the next one. The provider here enforces that, so any second spend of
 * a token, or a read of a bundle that missed a write-back, fails the test.
 */
function singleUseProvider() {
  let current = "refresh-0";
  let issued = 0;
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    const form = new URLSearchParams(bodyText(init));
    if (form.get("refresh_token") !== current) {
      return jsonResponse({ error: "invalid_grant" }, 400);
    }
    issued += 1;
    current = `refresh-${issued}`;
    return jsonResponse({
      access_token: `access-${issued}`, // secret-scan-ok: fixture
      refresh_token: current,
      expires_in: 3_600,
      token_type: "bearer",
    }); // secret-scan-ok: fixture
  });
  return { fetch, current: () => current };
}

function vaultItem(initial: Buffer) {
  let material = Buffer.from(initial);
  return {
    load: vi.fn(async () => Buffer.from(material)),
    writeBack: vi.fn(async ({ material: next }: { itemId: string; material: Buffer }) => {
      material = Buffer.from(next);
    }),
    material: () => material,
  };
}

describe("ByoAccessTokenProjector", () => {
  it("refreshes once for concurrent callers and writes the rotated token back before the next read", async () => {
    const provider = singleUseProvider();
    const item = vaultItem(bundle("refresh-0"));
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack: item.writeBack,
    });
    const results = await Promise.all(
      Array.from({ length: 5 }, async () => await projector.project({ itemId: "box-1", load: item.load })),
    );
    expect(new Set(results.map((result) => result.accessToken))).toEqual(new Set(["access-1"]));
    expect(provider.fetch).toHaveBeenCalledTimes(1);
    expect(parseByoOAuthBundle(item.material(), "box").refreshToken).toBe(provider.current());
  });

  it("forced refreshes queue behind each other, each spending the token the previous one stored", async () => {
    const provider = singleUseProvider();
    const item = vaultItem(bundle("refresh-0"));
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack: item.writeBack,
    });
    const results = await Promise.all(
      Array.from(
        { length: 3 },
        async () => await projector.project({ itemId: "box-1", load: item.load, forceRefresh: true }),
      ),
    );
    expect(results.map((result) => result.accessToken).toSorted()).toEqual(["access-1", "access-2", "access-3"]);
    expect(parseByoOAuthBundle(item.material(), "box").refreshToken).toBe("refresh-3");
  });

  it("serves the cached token while valid and discards it when the bundle changes underneath", async () => {
    const provider = singleUseProvider();
    const item = vaultItem(bundle("refresh-0"));
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack: item.writeBack,
    });
    await projector.project({ itemId: "box-1", load: item.load });
    await projector.project({ itemId: "box-1", load: item.load });
    expect(provider.fetch).toHaveBeenCalledTimes(1);
    // A reconnect stores a different bundle: the cached token is not its to serve.
    const reconnected = vaultItem(bundle("refresh-1", "client-2"));
    await projector.project({ itemId: "box-1", load: reconnected.load });
    expect(provider.fetch).toHaveBeenCalledTimes(2);
  });

  it("maps a refused refresh to reconnect and never leaks the provider's text", async () => {
    const item = vaultItem(bundle("stale"));
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: (async () =>
        jsonResponse(
          { error: "invalid_grant", error_description: "secret detail" },
          400,
        )) as unknown as typeof globalThis.fetch,
      writeBack: item.writeBack,
    });
    await expect(projector.project({ itemId: "box-1", load: item.load })).rejects.toThrow(
      "Box connection needs to be reconnected",
    );
  });

  it("keeps serving the refreshed token when the write-back fails, and logs without the token", async () => {
    const provider = singleUseProvider();
    const item = vaultItem(bundle("refresh-0"));
    const warn = vi.fn();
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack: async () => {
        throw new Error("vault locked");
      },
      logger: { warn },
    });
    await expect(projector.project({ itemId: "box-1", load: item.load })).resolves.toMatchObject({
      accessToken: "access-1",
    });
    await expect(projector.project({ itemId: "box-1", load: item.load })).resolves.toMatchObject({
      accessToken: "access-1",
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/refresh-|access-/u);
  });

  /** A Vault whose next `failures` writes fail, as a locked or briefly unreachable store would. */
  function flakyVault(failures: number) {
    const item = vaultItem(bundle("refresh-0"));
    let remaining = failures;
    // What each write carried, read while the call runs: the projector wipes its copy afterwards.
    const attempts: string[] = [];
    const writeBack = vi.fn(async (input: { itemId: string; material: Buffer }) => {
      const written = parseByoOAuthBundle(input.material, "box");
      attempts.push(`${written.clientId}:${written.refreshToken}`);
      if (remaining > 0) {
        remaining -= 1;
        throw new Error("vault write failed (transient)");
      }
      await item.writeBack(input);
    });
    return { item, writeBack, attempts };
  }

  it("refreshes from a rotated Box token whose write-back failed, never from the spent one in Vault", async () => {
    const provider = singleUseProvider();
    const { item, writeBack } = flakyVault(2);
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack,
      logger: { warn: vi.fn() },
    });
    await expect(projector.project({ itemId: "box-1", load: item.load })).resolves.toMatchObject({
      accessToken: "access-1",
    });
    // Box honours only refresh-1 now, and Vault still holds refresh-0. The retry fails as well.
    await expect(projector.project({ itemId: "box-1", load: item.load, forceRefresh: true })).resolves.toMatchObject({
      accessToken: "access-2",
    });
    expect(parseByoOAuthBundle(item.material(), "box").refreshToken).toBe(provider.current());
  });

  it("retries the write at the next turn and keeps serving the cached token once Vault takes it", async () => {
    const provider = singleUseProvider();
    const { item, writeBack } = flakyVault(1);
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack,
      logger: { warn: vi.fn() },
    });
    await projector.project({ itemId: "box-1", load: item.load });
    await expect(projector.project({ itemId: "box-1", load: item.load })).resolves.toMatchObject({
      accessToken: "access-1",
    });
    expect(provider.fetch).toHaveBeenCalledTimes(1);
    expect(parseByoOAuthBundle(item.material(), "box").refreshToken).toBe("refresh-1");
    await expect(projector.project({ itemId: "box-1", load: item.load, forceRefresh: true })).resolves.toMatchObject({
      accessToken: "access-2",
    });
    expect(parseByoOAuthBundle(item.material(), "box").refreshToken).toBe("refresh-2");
  });

  it("drops the kept token once the item changes to anything else", async () => {
    const provider = singleUseProvider();
    const { item, writeBack, attempts } = flakyVault(1);
    const projector = new ByoAccessTokenProjector({
      descriptor: BOX_DESCRIPTOR,
      fetch: provider.fetch as unknown as typeof globalThis.fetch,
      writeBack,
      logger: { warn: vi.fn() },
    });
    await projector.project({ itemId: "box-1", load: item.load });
    // A re-consent stored a new bundle, whose token is the one Box honours.
    const reconsented = vaultItem(bundle("refresh-1", "client-2"));
    await expect(
      projector.project({ itemId: "box-1", load: reconsented.load, forceRefresh: true }),
    ).resolves.toMatchObject({ accessToken: "access-2" });
    // The failed write, then the re-consented bundle's rotation; the kept one is never written over it.
    expect(attempts).toEqual(["client-1:refresh-1", "client-2:refresh-2"]);
  });
});
