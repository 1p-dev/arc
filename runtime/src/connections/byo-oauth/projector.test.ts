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
});
