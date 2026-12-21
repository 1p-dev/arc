/** @vitest-environment jsdom */

/**
 * The wiring of the platform sign-in calls in `createPlayerOneAuthApi`
 * (private-repo/1p/plans/platform-sign-in/PLAN.md, "UI"). Every consumer test replaces the
 * client wholesale, so the path, method, body shape and headers the runtime
 * expects are pinned here against a stubbed fetch: a typo in the route or a
 * renamed body field would otherwise pass the whole suite.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { isSelfHostedInstall, resetSelfHostedForTests } from "@/lib/self-hosted";
import { createPlayerOneAuthApi } from "@/gateway/playerOneAuthApi";

const BASE = "https://instance.example.test";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(...answers: Response[]) {
  const fetchMock = vi.fn();
  for (const answer of answers) fetchMock.mockResolvedValueOnce(answer);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function callOf(fetchMock: ReturnType<typeof vi.fn>, index = 0): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[index] as [string, RequestInit];
  return { url, init };
}

function loginAnswer() {
  return {
    token: "session-from-platform", // secret-scan-ok: test fixture
    bootstrapToken: "bootstrap-1", // secret-scan-ok: test fixture
    gatewayUrl: "wss://gw.example.test/ws",
    expiresInMs: 3_600_000,
    user: { id: "sub-1", username: "ada@example.test", role: "admin" }, // pii-ok: synthetic fixture
  };
}

describe("createPlayerOneAuthApi: the platform sign-in calls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("oidcComplete posts the code, verifier and device as JSON to /api/auth/oidc/complete, with no bearer", async () => {
    const fetchMock = stubFetch(json(loginAnswer()));
    // A trailing slash on the origin is dropped, not doubled into the path.
    const api = createPlayerOneAuthApi(`${BASE}/`, () => "");

    const result = await api.oidcComplete({
      code: "code-for-the-happy-path-0001",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      deviceId: "device-1",
    });

    expect(result).toEqual(loginAnswer());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init } = callOf(fetchMock);
    expect(url).toBe(`${BASE}/api/auth/oidc/complete`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      code: "code-for-the-happy-path-0001",
      codeVerifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      deviceId: "device-1",
    });
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    // Public route: nobody is signed in yet, and an empty token adds no header.
    expect(headers.Authorization).toBeUndefined();
  });

  it("oidcComplete surfaces the gateway's refusal as the HTTP error, status and body intact", async () => {
    stubFetch(json({ error: "Invalid or expired code" }, 400));
    const api = createPlayerOneAuthApi(BASE, () => "");

    await expect(
      api.oidcComplete({ code: "code-the-gateway-refuses-004", codeVerifier: "v".repeat(43), deviceId: "device-1" }),
    ).rejects.toMatchObject({
      name: "PlayerOneAuthHttpError",
      status: 400,
      body: { error: "Invalid or expired code" },
    });
  });

  it("logout posts with the session bearer and surfaces endSessionUrl when the runtime sends one", async () => {
    const fetchMock = stubFetch(
      json({ message: "Logged out", endSessionUrl: "https://auth.example.test/connect/endsession?state=abc" }),
    );
    const api = createPlayerOneAuthApi(BASE, () => "session-1");

    const result = await api.logout();

    expect(result).toEqual({
      message: "Logged out",
      endSessionUrl: "https://auth.example.test/connect/endsession?state=abc",
    });
    const { url, init } = callOf(fetchMock);
    expect(url).toBe(`${BASE}/api/auth/logout`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer session-1");
  });

  it("logout answers a password instance's plain acknowledgement as is, with nowhere further to go", async () => {
    stubFetch(json({ message: "Logged out" }));
    const api = createPlayerOneAuthApi(BASE, () => "session-1");

    const result = await api.logout();

    expect(result).toEqual({ message: "Logged out" });
    expect(result.endSessionUrl).toBeUndefined();
  });

  it.each([
    ["null", null],
    ["a string", "ok"],
    ["a boolean", true],
    ["a number", 1],
  ])("logout answers an empty record for a JSON body that is %s", async (_label, body) => {
    stubFetch(json(body));
    const api = createPlayerOneAuthApi(BASE, () => "session-1");

    expect(await api.logout()).toEqual({});
  });

  it("logout still throws when the runtime refuses, so the caller's local clear is its own decision", async () => {
    stubFetch(json({ error: "Unauthorized" }, 401));
    const api = createPlayerOneAuthApi(BASE, () => "session-1");

    await expect(api.logout()).rejects.toMatchObject({ name: "PlayerOneAuthHttpError", status: 401 });
  });

  it("gatewayStatus passes the runtime's signIn through, and fails open without one when nothing answers", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        json({ gatewayReachable: true, signIn: { methods: ["platform"], platform: { ready: true } } }),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const api = createPlayerOneAuthApi(BASE, () => "");

    expect(await api.gatewayStatus()).toEqual({
      gatewayReachable: true,
      signIn: { methods: ["platform"], platform: { ready: true } },
    });
    expect(callOf(fetchMock).url).toBe(`${BASE}/api/auth/gateway-status`);
    // The one answer with no `signIn`: the client's own, when the runtime
    // could not be reached. The form keeps the method it last knew.
    expect(await api.gatewayStatus()).toEqual({ gatewayReachable: true });
  });

  it("remembers selfHosted: true across network outages and clears it when a hosted server answers", async () => {
    resetSelfHostedForTests();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            gatewayReachable: true,
            signIn: { methods: ["password"] },
            selfHosted: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ gatewayReachable: true, signIn: { methods: ["password"] } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = createPlayerOneAuthApi(BASE, () => "");

    expect(isSelfHostedInstall()).toBe(false);
    await api.gatewayStatus();
    expect(isSelfHostedInstall()).toBe(true);

    // Network error (fail-open) preserves the remembered self-hosted flag.
    await api.gatewayStatus();
    expect(isSelfHostedInstall()).toBe(true);

    // A hosted server answering without selfHosted clears it.
    await api.gatewayStatus();
    expect(isSelfHostedInstall()).toBe(false);
    resetSelfHostedForTests();
  });
});
