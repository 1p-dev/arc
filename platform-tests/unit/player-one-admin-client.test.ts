import { describe, expect, it } from "vitest";
import {
  PlayerOneAdminApiError,
  PlayerOneAdminClient,
  getPlayerOneAdminConfig,
} from "../../runtime/src/platform/player-one-admin/client.js";

interface FetchCall {
  method: string;
  path: string;
  body?: unknown;
  authorization: string | null;
}

function jsonResponse(value: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (value === undefined ? "" : JSON.stringify(value)),
  } as Response;
}

function recordingFetch(respond: (call: FetchCall) => Response = () => jsonResponse({})) {
  const calls: FetchCall[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const call: FetchCall = {
      method: init?.method ?? "GET",
      path: String(input).replace("https://admin.example", ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      authorization: headers.get("authorization"),
    };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetchImpl: fetchImpl as typeof fetch };
}

describe("PlayerOneAdminClient configuration", () => {
  it("prefers canonical environment variables and trims the base URL", () => {
    expect(
      getPlayerOneAdminConfig({
        PLAYER_ONE_ADMIN_API_URL: " https://admin.example/ ",
        PLAYER_ONE_ADMIN_INSTANCE_TOKEN: "canonical-token",
        Sidecar__AdminApiUrl: "https://old.example",
        Sidecar__InstanceToken: "old-token",
      }),
    ).toEqual({ baseUrl: "https://admin.example", instanceToken: "canonical-token" });
  });

  it("supports the ASP.NET environment names as a fallback", () => {
    expect(
      getPlayerOneAdminConfig({
        Sidecar__AdminApiUrl: "https://admin.example/",
        Sidecar__InstanceToken: "fallback-token",
      }),
    ).toEqual({ baseUrl: "https://admin.example", instanceToken: "fallback-token" });
    expect(getPlayerOneAdminConfig({ PLAYER_ONE_ADMIN_API_URL: "https://admin.example" })).toBeUndefined();
  });
});

describe("PlayerOneAdminClient operations", () => {
  it("sends every current admin contract with Bearer authentication", async () => {
    const fixture = recordingFetch((call) => {
      if (call.path === "/api/sidecar/config") {
        return jsonResponse({
          instanceId: "instance-id",
          limits: { maxSites: 3, maxCustomDomains: 2, maxStorageGb: 5 },
          plan: { code: "test", name: "Test" },
        });
      }
      if (call.path === "/api/sidecar/bindings" && call.method === "GET") {
        return jsonResponse([]);
      }
      if (call.path === "/api/sidecar/sites" && call.method === "POST") {
        return jsonResponse({ domain: "app.example", port: 3000 });
      }
      if (call.path === "/api/sidecar/domains" && call.method === "GET") {
        return jsonResponse([]);
      }
      if (call.path === "/api/sidecar/domains" && call.method === "POST") {
        return jsonResponse({
          domain: "app.example",
          type: "custom",
          verified: false,
          cnameTarget: "target.example",
          message: null,
        });
      }
      if (call.path.endsWith("/verify")) {
        return jsonResponse({ domain: "app.example", verified: true, message: null });
      }
      if (call.path === "/api/sidecar/bindings" && call.method === "POST") {
        return jsonResponse({
          id: "11111111-1111-1111-1111-111111111111",
          port: 3000,
          domain: "app.example",
          isActive: true,
        });
      }
      if (call.method === "PUT") {
        return jsonResponse({
          id: "11111111-1111-1111-1111-111111111111",
          port: 3000,
          domain: "app.example",
          isActive: false,
        });
      }
      if (call.path === "/api/sidecar/sites/3000/move") {
        return jsonResponse({ port: 3001, bindings: [] });
      }
      if (call.path === "/api/sidecar/upgrade" && call.method === "GET") {
        return jsonResponse({
          upgradeAvailable: true,
          current: { gateway: "0.3.300", ui: "0.3.300" },
          target: { name: "0.3.301", gateway: "0.3.301", ui: "0.3.301" },
          deadline: null,
          state: null,
          operationId: null,
        });
      }
      if (call.path === "/api/sidecar/upgrade" && call.method === "POST") {
        return jsonResponse({ operationId: "22222222-2222-2222-2222-222222222222" }, 202);
      }
      return jsonResponse(undefined);
    });
    const client = new PlayerOneAdminClient(
      { baseUrl: "https://admin.example/", instanceToken: "instance-token" },
      fixture.fetchImpl,
    );
    const bindingId = "11111111-1111-1111-1111-111111111111";

    await client.getConfig();
    await client.getBindings();
    await client.createSite(3000);
    await client.stopSite(3000);
    await client.postEvents([{ type: "started", message: "Ready" }]);
    await client.getDomains();
    await client.addDomain("app.example");
    await client.verifyDomain("app.example");
    await client.deleteDomain("app.example");
    await client.createBinding(3000, "app.example");
    await client.moveSite(3000, 3001);
    await client.updateBinding(bindingId, false);
    await client.deleteBinding(bindingId);
    const upgradeStatus = await client.getUpgradeStatus();
    const upgrade = await client.requestUpgrade({ userId: "user-1", userEmail: "person@example.test" });
    await client.requestUpgrade();

    expect(upgradeStatus.target?.name).toBe("0.3.301");
    expect(upgrade).toEqual({ operationId: "22222222-2222-2222-2222-222222222222" });
    expect(fixture.calls.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      { method: "GET", path: "/api/sidecar/config", body: undefined },
      { method: "GET", path: "/api/sidecar/bindings", body: undefined },
      { method: "POST", path: "/api/sidecar/sites", body: { port: 3000 } },
      { method: "POST", path: "/api/sidecar/sites/3000/stop", body: undefined },
      {
        method: "POST",
        path: "/api/sidecar/events",
        body: { events: [{ type: "started", message: "Ready" }] },
      },
      { method: "GET", path: "/api/sidecar/domains", body: undefined },
      { method: "POST", path: "/api/sidecar/domains", body: { domain: "app.example" } },
      { method: "POST", path: "/api/sidecar/domains/app.example/verify", body: undefined },
      { method: "DELETE", path: "/api/sidecar/domains/app.example", body: undefined },
      {
        method: "POST",
        path: "/api/sidecar/bindings",
        body: { port: 3000, domain: "app.example" },
      },
      { method: "POST", path: "/api/sidecar/sites/3000/move", body: { port: 3001 } },
      {
        method: "PUT",
        path: `/api/sidecar/bindings/${bindingId}`,
        body: { isActive: false },
      },
      {
        method: "DELETE",
        path: `/api/sidecar/bindings/${bindingId}`,
        body: undefined,
      },
      { method: "GET", path: "/api/sidecar/upgrade", body: undefined },
      {
        method: "POST",
        path: "/api/sidecar/upgrade",
        body: { userId: "user-1", userEmail: "person@example.test" },
      },
      // No acting user: the body is an empty object, which the control plane
      // reads as an optional request and records the caller as the instance.
      { method: "POST", path: "/api/sidecar/upgrade", body: {} },
    ]);
    expect(fixture.calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("surfaces the control plane's upgrade refusals as PlayerOneAdminApiError", async () => {
    const busy = recordingFetch(
      () =>
        ({
          ok: false,
          status: 409,
          text: async () =>
            JSON.stringify({ message: "Instance already has an active operation", operation: { id: "op-1" } }),
        }) as Response,
    );
    const busyClient = new PlayerOneAdminClient(
      { baseUrl: "https://admin.example", instanceToken: "instance-token" },
      busy.fetchImpl,
    );
    const busyError = await busyClient.requestUpgrade({ userId: "user-1" }).catch((caught) => caught);
    expect(busyError).toBeInstanceOf(PlayerOneAdminApiError);
    expect(busyError).toMatchObject({ status: 409, method: "POST", path: "/api/sidecar/upgrade" });
    expect(JSON.parse(busyError.body)).toMatchObject({ message: "Instance already has an active operation" });

    const refused = recordingFetch(
      () =>
        ({
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ message: "Nothing is published to this channel" }),
        }) as Response,
    );
    const refusedClient = new PlayerOneAdminClient(
      { baseUrl: "https://admin.example", instanceToken: "instance-token" },
      refused.fetchImpl,
    );
    const refusedError = await refusedClient.requestUpgrade().catch((caught) => caught);
    expect(refusedError).toBeInstanceOf(PlayerOneAdminApiError);
    expect(refusedError).toMatchObject({
      status: 400,
      message: 'Failed to request upgrade: {"message":"Nothing is published to this channel"}',
    });
    // The instance token rides the Authorization header only: never the error.
    expect(String(refusedError.message)).not.toContain("instance-token");
    expect(refusedError.body).not.toContain("instance-token");
  });

  it("preserves an upstream status and body in PlayerOneAdminApiError", async () => {
    const fixture = recordingFetch(() => ({
      ok: false,
      status: 429,
      text: async () => "quota reached",
    } as Response));
    const client = new PlayerOneAdminClient(
      { baseUrl: "https://admin.example", instanceToken: "instance-token" },
      fixture.fetchImpl,
    );

    const error = await client.createSite(3000).catch((caught) => caught);

    expect(error).toBeInstanceOf(PlayerOneAdminApiError);
    expect(error).toMatchObject({
      status: 429,
      body: "quota reached",
      method: "POST",
      path: "/api/sidecar/sites",
      message: "Failed to create site: quota reached",
    });
  });
});

describe("PlayerOneAdminClient binding reads", () => {
  const config = { baseUrl: "https://admin.example", instanceToken: "instance-token" };

  // A hung platform must not hold hosting list or the boot reconcile open (#395 review follow-up).
  it("abandons a bindings read that does not answer within its timeout", async () => {
    const hung = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const client = new PlayerOneAdminClient(config, hung);

    const started = Date.now();
    await expect(client.getBindings({ timeoutMs: 20 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("gives every bindings read a timeout, and a mutation none", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return { ok: true, status: 200, text: async () => "[]" } as Response;
    }) as typeof fetch;
    const client = new PlayerOneAdminClient(config, fetchImpl);

    await client.getBindings();
    await client.stopSite(3000);

    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeUndefined();
  });
});

describe("PlayerOneAdminClient sign-up welcome", () => {
  const config = { baseUrl: "https://admin.example", instanceToken: "instance-token" };

  it("reads 200 JSON with Bearer auth, returns null on 204, and surfaces 404 as PlayerOneAdminApiError", async () => {
    const welcome = {
      callMe: "Mila",
      interests: ["coding"],
      teamSize: "small",
      teamName: "Acme Robotics",
      answeredAt: "2026-12-15T00:39:34.058Z",
    };
    let mode: "ok" | "empty" | "not_found" = "ok";
    const fixture = recordingFetch(() => {
      if (mode === "ok") {
        return jsonResponse(welcome, 200);
      }
      if (mode === "empty") {
        return jsonResponse(undefined, 204);
      }
      return { ok: false, status: 404, text: async () => "" } as Response;
    });
    const client = new PlayerOneAdminClient(config, fixture.fetchImpl);

    expect(await client.getSignUpWelcome()).toEqual(welcome);

    mode = "empty";
    expect(await client.getSignUpWelcome()).toBeNull();

    mode = "not_found";
    const error = await client.getSignUpWelcome().catch((caught) => caught);
    expect(error).toBeInstanceOf(PlayerOneAdminApiError);
    expect(error).toMatchObject({ status: 404, method: "GET", path: "/api/sidecar/sign-up-welcome" });

    expect(fixture.calls).toHaveLength(3);
    expect(fixture.calls.every((call) => call.method === "GET" && call.path === "/api/sidecar/sign-up-welcome")).toBe(
      true,
    );
    expect(fixture.calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("abandons a sign-up welcome read that does not answer within its timeout", async () => {
    const hung = (async (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const client = new PlayerOneAdminClient(config, hung);

    const started = Date.now();
    await expect(client.getSignUpWelcome({ timeoutMs: 20 })).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
