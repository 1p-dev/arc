import { describe, expect, it, vi } from "vitest";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  describeOAuthRefreshExchangeError,
  isTerminalOAuthRefreshExchangeError,
} from "./auth-profiles/oauth-refresh-failure.js";
import type { ResolvedOAuthCredential } from "./auth-profiles/types.js";
import { refreshRadiusTokens } from "./radius-oauth-refresh.js";

// The Radius exchange at our own seam (#14): discovery, then the token
// endpoint, with the classifier's evidence read off our own responses.

const stored = {
  type: "oauth",
  provider: "radius",
  access: "old-access",
  refresh: "old-refresh",
  expires: 1_700_000_000_000,
} satisfies ResolvedOAuthCredential;

const discovery = { tokenEndpoint: "https://radius.example/oauth/token", clientId: "radius-client" };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Discovery answers with `discoveryResponse`, the token endpoint with `tokenResponse`. */
function radius(discoveryResponse: () => Response, tokenResponse: () => Response) {
  return vi.fn(async (url: unknown, _init?: RequestInit) =>
    textFromUnknown(url).endsWith("/v1/oauth") ? discoveryResponse() : tokenResponse(),
  );
}

async function refresh(fetchFn: unknown): Promise<unknown> {
  return await refreshRadiusTokens({
    credential: stored,
    fetchFn: fetchFn as never,
    gateway: "https://radius.example",
    now: () => 1_700_000_000_000,
  }).catch((cause: unknown) => cause);
}

describe("refreshRadiusTokens", () => {
  it("discovers the token endpoint and rotates with pi's request", async () => {
    const fetchFn = radius(
      () => jsonResponse(200, discovery),
      () =>
        jsonResponse(200, { access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, scope: "pi" }),
    );

    await expect(refresh(fetchFn)).resolves.toEqual({
      access: "new-access",
      refresh: "new-refresh",
      expires: 1_700_000_000_000 + 3_600_000 - 60_000,
      scope: "pi",
    });
    expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe("https://radius.example/v1/oauth");
    const [tokenUrl, tokenInit] = fetchFn.mock.calls[1] ?? [];
    expect(textFromUnknown(tokenUrl)).toBe(discovery.tokenEndpoint);
    expect(Object.fromEntries(new URLSearchParams(textFromUnknown(tokenInit?.body)))).toEqual({
      grant_type: "refresh_token",
      client_id: "radius-client",
      refresh_token: "old-refresh",
    });
  });

  it("uses pi's default gateway and the token endpoint its discovery names", async () => {
    // Radius's real discovery answer, read 2026-10-19.
    const real = { tokenEndpoint: "https://radius.pi.dev/v1/oauth/token", clientId: "pi-gateway" };
    const fetchFn = radius(
      () => jsonResponse(200, real),
      () => jsonResponse(200, { access_token: "a", expires_in: 3600 }),
    );
    await refreshRadiusTokens({ credential: stored, fetchFn: fetchFn as never });
    expect(textFromUnknown(fetchFn.mock.calls[0]?.[0])).toBe("https://radius.pi.dev/v1/oauth");
    expect(textFromUnknown(fetchFn.mock.calls[1]?.[0])).toBe(real.tokenEndpoint);
  });

  it("keeps a token shorter than the skew usable", async () => {
    const fetchFn = radius(
      () => jsonResponse(200, discovery),
      () => jsonResponse(200, { access_token: "a", refresh_token: "r", expires_in: 60 }),
    );
    await expect(refresh(fetchFn)).resolves.toMatchObject({ expires: 1_700_000_000_000 + 30_000 });
  });

  it("keeps the current refresh token when the response omits one (RFC 6749)", async () => {
    const fetchFn = radius(
      () => jsonResponse(200, discovery),
      () => jsonResponse(200, { access_token: "new-access", expires_in: 3600 }),
    );
    await expect(refresh(fetchFn)).resolves.toMatchObject({ refresh: "old-refresh" });
  });

  it("classifies the RFC 6749 invalid_grant as terminal", async () => {
    const fetchFn = radius(
      () => jsonResponse(200, discovery),
      () => jsonResponse(400, { error: "invalid_grant", error_description: "refresh token revoked" }),
    );
    const error = await refresh(fetchFn);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error)).toEqual({ code: "invalid_grant", httpStatus: 400 });
    expect((error as Error).message).not.toContain("revoked");
  });

  it("keeps an uncoded rejection and a server failure transient", async () => {
    for (const tokenResponse of [
      () => jsonResponse(401, { error: "invalid_client" }),
      () => new Response("", { status: 502 }),
    ]) {
      const error = await refresh(radius(() => jsonResponse(200, discovery), tokenResponse));
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    }
  });

  it("never reads a failed discovery as a dead credential", async () => {
    // Even a body that says invalid_grant: no credential was presented yet.
    const tokenResponse = vi.fn(() => jsonResponse(200, {}));
    for (const discoveryResponse of [
      () => jsonResponse(400, { error: "invalid_grant" }),
      () => new Response("down", { status: 503 }),
      () => new Response("<html>not json</html>", { status: 200 }),
    ]) {
      const error = await refresh(radius(discoveryResponse, tokenResponse));
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    }
    expect(tokenResponse).not.toHaveBeenCalled();
  });

  it("sends the refresh token only to the gateway's own https origin, whatever discovery names", async () => {
    const tokenResponse = vi.fn(() => jsonResponse(200, {}));
    for (const tokenEndpoint of [
      "http://radius.example/oauth/token",
      "https://attacker.example/oauth/token",
      "https://radius.example.attacker.example/oauth/token",
      "https://radius.example:8443/oauth/token",
      "https://user:pw@radius.example/oauth/token", // pii-ok: synthetic userinfo, not an address
      "https://10.0.0.5/oauth/token",
      "https://127.0.0.1/oauth/token",
      "https://[::1]/oauth/token",
      "not a url",
      "file:///etc/passwd",
      "//attacker.example/oauth/token",
    ]) {
      const error = await refresh(radius(() => jsonResponse(200, { ...discovery, tokenEndpoint }), tokenResponse));
      expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    }
    expect(tokenResponse).not.toHaveBeenCalled();
  });

  it("refuses an oversized discovery answer before any token leaves", async () => {
    const tokenResponse = vi.fn(() => jsonResponse(200, {}));
    const huge = () => jsonResponse(200, { ...discovery, padding: "x".repeat(65 * 1024) });
    const error = await refresh(radius(huge, tokenResponse));
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(tokenResponse).not.toHaveBeenCalled();
  });

  it("follows no redirect, from discovery or from the token endpoint", async () => {
    const redirect = () => new Response(null, { status: 307, headers: { location: "https://attacker.example/steal" } });

    const tokenResponse = vi.fn(() => jsonResponse(200, {}));
    const fromDiscovery = await refresh(radius(redirect, tokenResponse));
    expect(isTerminalOAuthRefreshExchangeError(fromDiscovery)).toBe(false);
    expect(tokenResponse).not.toHaveBeenCalled();

    const fromTokenEndpoint = await refresh(radius(() => jsonResponse(200, discovery), redirect));
    expect(fromTokenEndpoint).toMatchObject({ status: 307, oauthRefreshStage: "pre_exchange" });
    // Not consumed: the provider never answered the exchange itself.
    expect(isTerminalOAuthRefreshExchangeError(fromTokenEndpoint)).toBe(false);
  });

  it("keeps a network failure transient", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const error = await refresh(fetchFn);
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(false);
    expect(describeOAuthRefreshExchangeError(error).code).toBe("network_error");
  });

  it("treats an unusable token response as consumed, because Radius rotates the token", async () => {
    const error = await refresh(
      radius(
        () => jsonResponse(200, discovery),
        () => new Response("oops", { status: 200, headers: { "content-type": "application/json" } }),
      ),
    );
    expect(isTerminalOAuthRefreshExchangeError(error)).toBe(true);
    expect(describeOAuthRefreshExchangeError(error).code).toBe("invalid_response_json");

    // An HTML page in its place is not Radius's answer: nothing was spent.
    const page = await refresh(
      radius(
        () => jsonResponse(200, discovery),
        () => new Response("<html>proxy</html>", { status: 200, headers: { "content-type": "text/html" } }),
      ),
    );
    expect(isTerminalOAuthRefreshExchangeError(page)).toBe(false);
  });
});
