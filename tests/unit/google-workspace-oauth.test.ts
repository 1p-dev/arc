import { describe, expect, it, vi } from "vitest";
import {
  GOOGLE_WORKSPACE_BROKER_CONSUMER,
  GoogleWorkspaceAccessTokenProjector,
  serializeGoogleWorkspaceOAuthBundle,
} from "../../easyclaw/src/connections/google-workspace-oauth.js";

function projectionInput(material: Buffer, itemVersion = 1) {
  return {
    material,
    binding: {
      consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER,
      policy: {
        protocol: "http",
        transport: "proxy",
        scheme: "https",
        host: "www.googleapis.com",
        port: 443,
        methods: ["GET"],
        pathPrefixes: ["/drive/v3/"],
        injection: { type: "bearer" },
        envAliases: ["GOOGLE_WORKSPACE_CLI_TOKEN"],
        allowPrivateNetwork: false,
      },
    },
    session: {
      itemId: "google-workspace-item",
      itemVersion,
      consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER,
    },
    context: { consumer: GOOGLE_WORKSPACE_BROKER_CONSUMER },
  } as any;
}

describe("Google Workspace OAuth material projection", () => {
  it("leaves non-Google broker material unchanged", async () => {
    const fetch = vi.fn();
    const projector = new GoogleWorkspaceAccessTokenProjector({ fetch: fetch as any });
    const material = Buffer.from("ordinary-secret"); // secret-scan-ok
    const input = projectionInput(material);
    input.binding.consumer = "another-consumer";

    await expect(projector.project(input)).resolves.toBe(material);
    expect(fetch).not.toHaveBeenCalled();
    material.fill(0);
  });

  it("stores only durable OAuth material in the vault bundle", () => {
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar", "openid"],
      accountEmail: "operator@example.test", // pii-ok: reserved test domain
    });

    const parsed = JSON.parse(material.toString("utf8")) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      version: 1,
      provider: GOOGLE_WORKSPACE_BROKER_CONSUMER,
      clientId: "client-id.apps.googleusercontent.com",
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar", "openid"],
      accountEmail: "operator@example.test", // pii-ok: reserved test domain
    });
    expect(parsed).not.toHaveProperty("accessToken");
    expect(parsed).not.toHaveProperty("expiresAt");
    expect(() =>
      serializeGoogleWorkspaceOAuthBundle({
        clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
        clientSecret: "client-secret", // secret-scan-ok
        refreshToken: "refresh-token", // secret-scan-ok
        scopes: ["https://www.googleapis.com/auth/calendar"],
        accountEmail: "invalid-email",
      }),
    ).toThrow("Google Workspace OAuth material is incomplete");
    material.fill(0);
  });

  it("never projects a Google refresh bundle through another consumer", async () => {
    const projector = new GoogleWorkspaceAccessTokenProjector({ fetch: vi.fn() as any });
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const input = projectionInput(material);
    input.binding.consumer = "another-consumer";

    await expect(projector.project(input)).rejects.toThrow(
      "Google Workspace OAuth material requires the Google Workspace consumer",
    );
    material.fill(0);
  });

  it("refreshes once, caches the access token in memory and returns only the token", async () => {
    let now = 1_000_000;
    // Declared with the arguments the projector passes, so `mock.calls[0][1]` is
    // the RequestInit this case reads rather than an element of an empty tuple.
    const fetch = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          access_token: "temporary-access-token", // secret-scan-ok
          expires_in: 3600,
          token_type: "Bearer",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const projector = new GoogleWorkspaceAccessTokenProjector({ fetch, now: () => now });
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });

    const first = await projector.project(projectionInput(material));
    const second = await projector.project(projectionInput(material));

    expect(first.toString("utf8")).toBe("temporary-access-token");
    expect(second.toString("utf8")).toBe("temporary-access-token");
    expect(fetch).toHaveBeenCalledTimes(1);
    const request = fetch.mock.calls[0]?.[1];
    if (!request) throw new Error("the projector did not call fetch with a request init");
    expect(request.method).toBe("POST");
    expect(String(request.body)).toContain("grant_type=refresh_token");
    expect(String(request.body)).toContain("refresh_token=refresh-token"); // secret-scan-ok
    expect(String(request.body)).not.toContain("temporary-access-token");

    first.fill(0);
    second.fill(0);
    now += 3_600_000;
    projector.clear();
    material.fill(0);
  });

  it("coalesces concurrent refreshes and refreshes again after the cached token expires", async () => {
    let now = 2_000_000;
    let refreshCount = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetch = vi.fn(async () => {
      await gate;
      refreshCount += 1;
      return new Response(
        JSON.stringify({
          access_token: `temporary-token-${refreshCount}`, // secret-scan-ok
          expires_in: 120,
          token_type: "Bearer",
        }),
        { status: 200 },
      );
    });
    const projector = new GoogleWorkspaceAccessTokenProjector({
      fetch,
      now: () => now,
      refreshSkewMs: 30_000,
    });
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const input = projectionInput(material, 4);

    const first = projector.project(input);
    const second = projector.project(input);
    release();
    const tokens = await Promise.all([first, second]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(tokens[0]?.toString("utf8")).toBe(tokens[1]?.toString("utf8"));
    tokens.forEach((token) => token.fill(0));

    now += 91_000;
    const refreshed = await projector.project(input);
    expect(fetch).toHaveBeenCalledTimes(2);
    refreshed.fill(0);
    projector.clear();
    material.fill(0);
  });

  it("removes an access token from the in-memory cache when it expires", async () => {
    vi.useFakeTimers();
    try {
      let refreshCount = 0;
      const fetch = vi.fn(async () => {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            access_token: `short-token-${refreshCount}`, // secret-scan-ok
            expires_in: 1,
            token_type: "Bearer",
          }),
          { status: 200 },
        );
      });
      const projector = new GoogleWorkspaceAccessTokenProjector({
        fetch,
        refreshSkewMs: 0,
      });
      const material = serializeGoogleWorkspaceOAuthBundle({
        clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
        clientSecret: "client-secret", // secret-scan-ok
        refreshToken: "refresh-token", // secret-scan-ok
        scopes: ["https://www.googleapis.com/auth/calendar"],
      });
      const input = projectionInput(material);

      const first = await projector.project(input);
      expect(first.toString("utf8")).toBe("short-token-1");
      first.fill(0);
      await vi.advanceTimersByTimeAsync(1_000);

      const second = await projector.project(input);
      expect(second.toString("utf8")).toBe("short-token-2");
      expect(fetch).toHaveBeenCalledTimes(2);
      second.fill(0);
      projector.clear();
      material.fill(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed for malformed bundles and rejected refreshes", async () => {
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    const projector = new GoogleWorkspaceAccessTokenProjector({ fetch });

    await expect(
      projector.project(projectionInput(Buffer.from('{"provider":"google-workspace"}'))),
    ).rejects.toThrow("Google Workspace OAuth bundle is invalid");

    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    await expect(projector.project(projectionInput(material))).rejects.toThrow(
      "Google Workspace connection needs to be reconnected",
    );
    projector.clear();
    material.fill(0);
  });

  it("rejects a projected token for a non-Google or overly broad binding", async () => {
    const fetch = vi.fn();
    const projector = new GoogleWorkspaceAccessTokenProjector({ fetch: fetch as any });
    const material = serializeGoogleWorkspaceOAuthBundle({
      clientId: "client-id.apps.googleusercontent.com", // secret-scan-ok
      clientSecret: "client-secret", // secret-scan-ok
      refreshToken: "refresh-token", // secret-scan-ok
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const external = projectionInput(material);
    external.binding.policy.host = "example.test";
    await expect(projector.project(external)).rejects.toThrow(
      "Google Workspace vault binding is invalid",
    );

    const broad = projectionInput(material);
    broad.binding.policy.pathPrefixes = ["/"];
    await expect(projector.project(broad)).rejects.toThrow(
      "Google Workspace vault binding is invalid",
    );
    expect(fetch).not.toHaveBeenCalled();
    material.fill(0);
  });
});
