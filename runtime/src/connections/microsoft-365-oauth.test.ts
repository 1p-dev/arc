import { describe, expect, it, vi } from "vitest";
import {
  MICROSOFT_365_BROKER_CONSUMER,
  MICROSOFT_365_MAIL_SCOPES,
  MICROSOFT_365_RECONNECT_MESSAGE,
  MICROSOFT_365_REFRESH_FAILED_MESSAGE,
  Microsoft365AccessTokenProjector,
  fingerprintMaterial,
  isMicrosoft365OAuthBundle,
  microsoft365AccountEmailFromIdToken,
  microsoft365MailScopesGranted,
  microsoft365TokenEndpoint,
  normalizeMicrosoft365Tenant,
  parseMicrosoft365OAuthBundle,
  requestMicrosoft365Token,
  serializeMicrosoft365OAuthBundle,
} from "./microsoft-365-oauth.js";

const TENANT = "11111111-2222-3333-4444-555555555555";

function bundle(overrides: Partial<Parameters<typeof serializeMicrosoft365OAuthBundle>[0]> = {}): Buffer {
  return serializeMicrosoft365OAuthBundle({
    tenant: TENANT,
    clientId: "app-client-id", // secret-scan-ok: fixture
    clientSecret: "app-client-secret", // secret-scan-ok: fixture
    refreshToken: "refresh-1", // secret-scan-ok: fixture
    scopes: [...MICROSOFT_365_MAIL_SCOPES],
    accountEmail: "Ian@Example.com",
    ...overrides,
  });
}

function formBody(init?: RequestInit): string {
  return typeof init?.body === "string" ? init.body : "";
}

function idToken(claims: Record<string, unknown>): string {
  const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${segment({ alg: "none" })}.${segment(claims)}.sig`;
}

/**
 * A fake Microsoft token endpoint. Each call answers the next scripted
 * response and records the form body it was sent, so a test can assert both
 * the request the runtime made and what it did with the answer.
 */
function tokenEndpoint(responses: Array<{ status?: number; body: Record<string, unknown> } | Error>) {
  const requests: Array<{ url: string; body: URLSearchParams }> = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), body: new URLSearchParams(formBody(init)) });
    const next = responses.shift();
    if (!next) {
      throw new Error("no scripted token response left");
    }
    if (next instanceof Error) {
      throw next;
    }
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, requests, calls: fetch };
}

describe("Microsoft 365 OAuth bundle", () => {
  it("round-trips the durable bundle with normalised tenant, scopes and mailbox", () => {
    const parsed = parseMicrosoft365OAuthBundle(bundle({ tenant: ` ${TENANT.toUpperCase()} ` }));
    expect(parsed).toEqual({
      version: 1,
      provider: MICROSOFT_365_BROKER_CONSUMER,
      tenant: TENANT,
      clientId: "app-client-id",
      clientSecret: "app-client-secret", // secret-scan-ok: fixture
      refreshToken: "refresh-1", // secret-scan-ok: fixture
      scopes: [...MICROSOFT_365_MAIL_SCOPES].toSorted(),
      accountEmail: "ian@example.com",
    });
    expect(isMicrosoft365OAuthBundle(bundle())).toBe(true);
  });

  it("rejects anything but the strict shape: extra keys, foreign providers, missing tokens, stray fields", () => {
    const strict = JSON.parse(bundle().toString("utf8")) as Record<string, unknown>;
    for (const broken of [
      { ...strict, accessToken: "leaked" }, // secret-scan-ok: fixture
      { ...strict, provider: "google-workspace" },
      { ...strict, refreshToken: "" },
      { ...strict, tenant: "bad tenant!" },
      { ...strict, scopes: [] },
      { ...strict, accountEmail: "not-an-address" },
      { ...strict, version: 2 },
    ]) {
      expect(() => parseMicrosoft365OAuthBundle(Buffer.from(JSON.stringify(broken)))).toThrow(
        "Microsoft 365 OAuth bundle is invalid",
      );
    }
    expect(isMicrosoft365OAuthBundle(Buffer.from("not json"))).toBe(false);
    expect(() =>
      serializeMicrosoft365OAuthBundle({ ...JSON.parse(bundle().toString("utf8")), refreshToken: "" }),
    ).toThrow("Microsoft 365 OAuth material is incomplete");
  });

  it("accepts the authority forms Microsoft documents and refuses the rest", () => {
    expect(normalizeMicrosoft365Tenant(undefined)).toBe("common");
    expect(normalizeMicrosoft365Tenant(" Organizations ")).toBe("organizations");
    expect(normalizeMicrosoft365Tenant("contoso.onmicrosoft.com")).toBe("contoso.onmicrosoft.com");
    expect(normalizeMicrosoft365Tenant(TENANT)).toBe(TENANT);
    for (const bad of ["a/b", "../common", "tenant id", "x".repeat(300)]) {
      expect(() => normalizeMicrosoft365Tenant(bad)).toThrow("Microsoft 365 tenant must be");
    }
    expect(microsoft365TokenEndpoint("organizations")).toBe(
      "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    );
  });

  it("reads the mailbox from the ID token claims without trusting anything else in it", () => {
    expect(microsoft365AccountEmailFromIdToken(idToken({ preferred_username: "Ian@Example.com" }))).toBe(
      "ian@example.com",
    );
    expect(microsoft365AccountEmailFromIdToken(idToken({ email: "a@b.c", preferred_username: "x@y.z" }))).toBe("a@b.c");
    expect(microsoft365AccountEmailFromIdToken(idToken({ preferred_username: "not an address" }))).toBeUndefined();
    expect(microsoft365AccountEmailFromIdToken("garbage")).toBeUndefined();
    expect(microsoft365AccountEmailFromIdToken(undefined)).toBeUndefined();
  });

  it("requires both mailbox scopes, case-insensitively", () => {
    expect(microsoft365MailScopesGranted([...MICROSOFT_365_MAIL_SCOPES].map((scope) => scope.toUpperCase()))).toBe(
      true,
    );
    expect(microsoft365MailScopesGranted([MICROSOFT_365_MAIL_SCOPES[0]])).toBe(false);
  });
});

describe("requestMicrosoft365Token", () => {
  it("exchanges an authorisation code at the tenant's v2.0 endpoint and returns the mailbox", async () => {
    const endpoint = tokenEndpoint([
      {
        body: {
          token_type: "Bearer",
          expires_in: 3599,
          access_token: "access-1", // secret-scan-ok: fixture
          refresh_token: "refresh-1", // secret-scan-ok: fixture
          scope: MICROSOFT_365_MAIL_SCOPES.join(" "),
          id_token: idToken({ preferred_username: "ian@example.com" }),
        },
      },
    ]);
    const result = await requestMicrosoft365Token({
      fetch: endpoint.fetch,
      timeoutMs: 1_000,
      tenant: TENANT,
      clientId: "app-client-id",
      clientSecret: "app-client-secret", // secret-scan-ok: fixture
      scopes: ["openid", "offline_access", ...MICROSOFT_365_MAIL_SCOPES],
      grant: { type: "authorization_code", code: "one-use-code", redirectUri: "https://t.example/oauth/cb" },
    });
    expect(result).toEqual({
      accessToken: "access-1",
      expiresIn: 3599,
      refreshToken: "refresh-1",
      scopes: [...MICROSOFT_365_MAIL_SCOPES].toSorted(),
      accountEmail: "ian@example.com",
    });
    const request = endpoint.requests[0];
    expect(request?.url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(Object.fromEntries(request.body)).toEqual({
      client_id: "app-client-id",
      client_secret: "app-client-secret", // secret-scan-ok: fixture
      scope: `openid offline_access ${MICROSOFT_365_MAIL_SCOPES.join(" ")}`,
      grant_type: "authorization_code",
      code: "one-use-code",
      redirect_uri: "https://t.example/oauth/cb",
    });
  });

  it("reduces provider errors to Microsoft's own codes and never carries the description", async () => {
    const endpoint = tokenEndpoint([
      { status: 400, body: { error: "invalid_grant", error_description: "AADSTS70000: secret-ish detail" } },
      { status: 400, body: { error: "something_new", error_description: "unexpected" } },
      { status: 200, body: { access_token: "x", expires_in: -1 } }, // secret-scan-ok: fixture
      new Error("ECONNREFUSED"),
    ]);
    const call = () =>
      requestMicrosoft365Token({
        fetch: endpoint.fetch,
        timeoutMs: 1_000,
        tenant: "common",
        clientId: "c",
        clientSecret: "s", // secret-scan-ok: fixture
        scopes: [...MICROSOFT_365_MAIL_SCOPES],
        grant: { type: "refresh_token", refreshToken: "r" }, // secret-scan-ok: fixture
      });
    await expect(call()).rejects.toThrow(/^invalid_grant$/);
    await expect(call()).rejects.toThrow(/^token_exchange_failed$/);
    await expect(call()).rejects.toThrow(/^token_exchange_failed$/);
    await expect(call()).rejects.toThrow(/^token_endpoint_unreachable$/);
  });
});

describe("requestMicrosoft365Token under its deadline", () => {
  it("reads a token reply that never finishes as unreachable, with the deadline as its cause", async () => {
    let requestSignal: AbortSignal | undefined;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requestSignal = init?.signal ?? undefined;
      // Headers arrive at once; the body never finishes.
      return new Response(new ReadableStream({ start() {} }), { status: 200 });
    });

    const error = await requestMicrosoft365Token({
      fetch: fetch as unknown as typeof globalThis.fetch,
      timeoutMs: 20,
      tenant: "common",
      clientId: "c",
      clientSecret: "s", // secret-scan-ok: fixture
      scopes: [...MICROSOFT_365_MAIL_SCOPES],
      grant: { type: "refresh_token", refreshToken: "r" }, // secret-scan-ok: fixture
    }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      message: "token_endpoint_unreachable",
      cause: { name: "TimeoutError", message: "Microsoft 365 token request timed out after 20ms" },
    });
    expect(requestSignal?.aborted).toBe(true);
  });
});

describe("Microsoft365AccessTokenProjector", () => {
  function projector(
    endpoint: ReturnType<typeof tokenEndpoint>,
    options: Partial<ConstructorParameters<typeof Microsoft365AccessTokenProjector>[0]> = {},
  ) {
    let now = 1_000_000;
    const instance = new Microsoft365AccessTokenProjector({
      fetch: endpoint.fetch,
      now: () => now,
      refreshSkewMs: 60_000,
      requestTimeoutMs: 1_000,
      ...options,
    });
    return { instance, advance: (ms: number) => (now += ms) };
  }

  const refreshed = (accessToken: string, refreshToken?: string) => ({
    body: {
      token_type: "Bearer",
      expires_in: 3600,
      access_token: accessToken, // secret-scan-ok: fixture
      ...(refreshToken ? { refresh_token: refreshToken } : {}), // secret-scan-ok: fixture
      scope: MICROSOFT_365_MAIL_SCOPES.join(" "),
    },
  });

  it("refreshes with the stored refresh token and scopes, then serves the cached token until it nears expiry", async () => {
    const endpoint = tokenEndpoint([refreshed("access-1"), refreshed("access-2")]);
    const { instance, advance } = projector(endpoint);
    const material = bundle();

    const first = await instance.projectBundle({ material, itemId: "item-1" });
    expect(first.token.toString("utf8")).toBe("access-1");
    expect(first.expiresAt).toBe(1_000_000 + 3_600_000);
    expect(first.accountEmail).toBe("ian@example.com");
    expect(Object.fromEntries(endpoint.requests[0].body)).toMatchObject({
      grant_type: "refresh_token",
      refresh_token: "refresh-1", // secret-scan-ok: fixture
      client_id: "app-client-id",
      scope: [...MICROSOFT_365_MAIL_SCOPES].toSorted().join(" "),
    });

    advance(3_600_000 - 61_000);
    const second = await instance.projectBundle({ material, itemId: "item-1" });
    expect(second.token.toString("utf8")).toBe("access-1");
    expect(endpoint.calls).toHaveBeenCalledTimes(1);

    advance(2_000);
    const third = await instance.projectBundle({ material, itemId: "item-1" });
    expect(third.token.toString("utf8")).toBe("access-2");
    expect(endpoint.calls).toHaveBeenCalledTimes(2);
    instance.clear();
  });

  it("coalesces concurrent refreshes into one request", async () => {
    const endpoint = tokenEndpoint([refreshed("access-1")]);
    const { instance } = projector(endpoint);
    const material = bundle();
    const results = await Promise.all([
      instance.projectBundle({ material, itemId: "item-1" }),
      instance.projectBundle({ material, itemId: "item-1" }),
      instance.projectBundle({ material, itemId: "item-1" }),
    ]);
    expect(results.map((result) => result.token.toString("utf8"))).toEqual(["access-1", "access-1", "access-1"]);
    expect(endpoint.calls).toHaveBeenCalledTimes(1);
    instance.clear();
  });

  it("writes a rotated refresh token back and keeps serving the cached token afterwards", async () => {
    // Microsoft returns a new refresh token on every refresh. The rotated
    // bundle goes to the write-back hook, and a later call with the bundle the
    // hook stored is a cache hit, not a second refresh: the projector keys on
    // the bytes it handed over.
    const endpoint = tokenEndpoint([refreshed("access-1", "refresh-2"), refreshed("access-2", "refresh-3")]);
    const stored: Buffer[] = [];
    const onRefreshTokenRotated = vi.fn(async ({ itemId, material }: { itemId: string; material: Buffer }) => {
      expect(itemId).toBe("item-1");
      stored.push(Buffer.from(material));
    });
    const { instance, advance } = projector(endpoint, { onRefreshTokenRotated });

    const first = await instance.projectBundle({ material: bundle(), itemId: "item-1" });
    expect(first.token.toString("utf8")).toBe("access-1");
    expect(onRefreshTokenRotated).toHaveBeenCalledTimes(1);
    const rotated = parseMicrosoft365OAuthBundle(stored[0]);
    expect(rotated).toMatchObject({
      tenant: TENANT,
      clientId: "app-client-id",
      refreshToken: "refresh-2", // secret-scan-ok: fixture
      accountEmail: "ian@example.com",
    });

    const again = await instance.projectBundle({ material: stored[0], itemId: "item-1" });
    expect(again.token.toString("utf8")).toBe("access-1");
    expect(endpoint.calls).toHaveBeenCalledTimes(1);

    // Next refresh uses the rotated token, not the original.
    advance(3_600_000);
    const next = await instance.projectBundle({ material: stored[0], itemId: "item-1" });
    expect(next.token.toString("utf8")).toBe("access-2");
    expect(Object.fromEntries(endpoint.requests[1].body)).toMatchObject({ refresh_token: "refresh-2" }); // secret-scan-ok: fixture
    expect(parseMicrosoft365OAuthBundle(stored[1]).refreshToken).toBe("refresh-3");
    instance.clear();
  });

  it("keeps the token usable when the write-back fails, and refreshes again from the old bundle", async () => {
    const endpoint = tokenEndpoint([refreshed("access-1", "refresh-2"), refreshed("access-2", "refresh-3")]);
    const warn = vi.fn();
    const { instance, advance } = projector(endpoint, {
      onRefreshTokenRotated: async () => {
        throw new Error("vault unavailable");
      },
      logger: { warn },
    });
    const material = bundle();
    const first = await instance.projectBundle({ material, itemId: "item-1" });
    expect(first.token.toString("utf8")).toBe("access-1");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("rotated refresh token was not stored"));
    // The bundle on disk is unchanged, so its fingerprint still matches the cache.
    expect((await instance.projectBundle({ material, itemId: "item-1" })).token.toString("utf8")).toBe("access-1");
    expect(endpoint.calls).toHaveBeenCalledTimes(1);
    advance(3_600_000);
    expect((await instance.projectBundle({ material, itemId: "item-1" })).token.toString("utf8")).toBe("access-2");
    expect(Object.fromEntries(endpoint.requests[1].body)).toMatchObject({ refresh_token: "refresh-1" }); // secret-scan-ok: fixture
    instance.clear();
  });

  it("drops the cached token when a different bundle arrives under the same item", async () => {
    const endpoint = tokenEndpoint([refreshed("access-old"), refreshed("access-new")]);
    const { instance } = projector(endpoint);
    await instance.projectBundle({ material: bundle(), itemId: "item-1" });
    const reconnected = bundle({ refreshToken: "refresh-reconnected" }); // secret-scan-ok: fixture
    expect(fingerprintMaterial(reconnected)).not.toBe(fingerprintMaterial(bundle()));
    const result = await instance.projectBundle({ material: reconnected, itemId: "item-1" });
    expect(result.token.toString("utf8")).toBe("access-new");
    expect(Object.fromEntries(endpoint.requests[1].body)).toMatchObject({ refresh_token: "refresh-reconnected" }); // secret-scan-ok: fixture
    instance.clear();
  });

  it("names a reconnect when Microsoft refuses the grant, and a plain failure otherwise", async () => {
    const endpoint = tokenEndpoint([
      { status: 400, body: { error: "invalid_grant" } },
      { status: 503, body: { error: "temporarily_unavailable" } },
      new Error("network down"),
    ]);
    const { instance } = projector(endpoint);
    await expect(instance.projectBundle({ material: bundle(), itemId: "item-1" })).rejects.toThrow(
      MICROSOFT_365_RECONNECT_MESSAGE,
    );
    await expect(instance.projectBundle({ material: bundle(), itemId: "item-1" })).rejects.toThrow(
      MICROSOFT_365_REFRESH_FAILED_MESSAGE,
    );
    await expect(instance.projectBundle({ material: bundle(), itemId: "item-1" })).rejects.toThrow(
      MICROSOFT_365_REFRESH_FAILED_MESSAGE,
    );
  });

  it("refreshes on demand when the caller forces it", async () => {
    const endpoint = tokenEndpoint([refreshed("access-1"), refreshed("access-2")]);
    const { instance } = projector(endpoint);
    const material = bundle();
    await instance.projectBundle({ material, itemId: "item-1" });
    const forced = await instance.projectBundle({ material, itemId: "item-1", forceRefresh: true });
    expect(forced.token.toString("utf8")).toBe("access-2");
    expect(endpoint.calls).toHaveBeenCalledTimes(2);
    instance.clear();
  });
});
