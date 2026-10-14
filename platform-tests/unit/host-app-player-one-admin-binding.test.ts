import { describe, expect, it } from "vitest";

import { PlayerOneAdminClient } from "../../runtime/src/platform/player-one-admin/client.js";
import {
  ensureStableBinding,
  releasePublicAllocation,
} from "../../runtime/src/agents/tools/host-app/player-one-admin-binding.js";

const config = { baseUrl: "https://admin.example", instanceToken: "instance-token" };

function response(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  } as Response;
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  authorization?: string;
}

function makeFetch(handlers: Record<string, (body?: Record<string, unknown>) => Response>) {
  const calls: Call[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const path = url.startsWith(config.baseUrl) ? url.slice(config.baseUrl.length) : url;
    const body = typeof init?.body === "string"
      ? (JSON.parse(init.body) as Record<string, unknown>)
      : undefined;
    const headers = new Headers(init?.headers);
    calls.push({
      method,
      path,
      body,
      authorization: headers.get("authorization") ?? undefined,
    });
    const key = `${method} ${path}`;
    for (const [pattern, handler] of Object.entries(handlers)) {
      if (pattern.endsWith("*") ? key.startsWith(pattern.slice(0, -1)) : pattern === key) {
        return handler(body);
      }
    }
    throw new Error(`unhandled request: ${key}`);
  };
  return {
    client: new PlayerOneAdminClient(config, fetchImpl as typeof fetch),
    calls,
  };
}

describe("Player One Admin stable binding", () => {
  it("mints a new domain on first allocation", async () => {
    const fixture = makeFetch({
      "POST /api/sidecar/sites": () =>
        response({ domain: "abc.t.openclaw.app", port: 5173 }),
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
    });

    await expect(ensureStableBinding(undefined, 5173, fixture.client)).resolves.toEqual({
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "g1",
      kind: "allocated",
    });
    expect(fixture.calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("leaves a correct existing binding untouched", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "g1",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5173, fixture.client);

    expect(binding.domain).toBe("abc.t.openclaw.app");
    expect(fixture.calls.some((call) => call.method === "POST")).toBe(false);
    expect(fixture.calls.some((call) => call.method === "DELETE")).toBe(false);
  });

  it("points the persisted domain at a changed port", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 9999, domain: "abc.t.openclaw.app", isActive: true },
        ]),
      "DELETE /api/sidecar/bindings/*": () => response(undefined),
      "POST /api/sidecar/bindings": (body) =>
        response({ id: "g2", port: body!.port, domain: body!.domain, isActive: true }),
    });
    const existing = {
      port: 9999,
      domain: "abc.t.openclaw.app",
      bindingId: "g1",
      kind: "allocated" as const,
    };

    await expect(ensureStableBinding(existing, 5173, fixture.client)).resolves.toEqual({
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "g2",
      kind: "allocated",
    });
    expect(fixture.calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: "DELETE",
          path: "/api/sidecar/bindings/g1",
        }),
      ]),
    );
  });

  it("recreates a missing binding against the persisted domain", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
      "POST /api/sidecar/bindings": (body) =>
        response({ id: "g3", port: body!.port, domain: body!.domain, isActive: true }),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5173, fixture.client);

    expect(binding).toMatchObject({ bindingId: "g3", domain: "abc.t.openclaw.app" });
  });

  it("falls back to a fresh URL when Player One Admin rejects an allocated domain", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
      "POST /api/sidecar/bindings": () => response({ error: "cannot reuse domain" }, false, 400),
      "POST /api/sidecar/sites": () =>
        response({ domain: "new.t.openclaw.app", port: 5173 }),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5173, fixture.client);

    expect(binding).toMatchObject({ domain: "new.t.openclaw.app", kind: "allocated" });
  });

  it("keeps a custom domain instead of falling back, and says it is not routing", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
      "POST /api/sidecar/bindings": () => response({ error: "nope" }, false, 400),
    });
    const existing = {
      port: 5173,
      domain: "app.acme.com",
      kind: "custom" as const,
    };

    const binding = await ensureStableBinding(existing, 5173, fixture.client);

    // #487: it used to throw here, and the caller logged a warning and carried
    // on -- so the registry kept advertising a domain Player One Admin no longer
    // routed and every surface reported healthy. The domain is still never
    // renamed; what changed is that the failure is now stated instead of
    // thrown away.
    expect(binding.domain).toBe("app.acme.com");
    expect(binding.kind).toBe("custom");
    expect(binding.notRouting?.reason).toContain("Failed to create binding");
    expect(typeof binding.notRouting?.since).toBe("number");
  });

  /**
   * #487, the four cases below. A managed app served the provisioning page
   * while every check said healthy: the re-point deletes before it creates, and
   * when both the re-bind and the fallback failed the old binding was already
   * gone. Nothing routed the domain and the registry still advertised it.
   */
  it("restores the old binding when re-bind and fallback both fail", async () => {
    let creates = 0;
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "old", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
      "POST /api/sidecar/bindings": () => {
        creates += 1;
        // The re-point is refused; putting the original back succeeds.
        return creates === 1
          ? response({ error: "cannot reuse domain" }, false, 400)
          : response({ id: "restored", port: 5173, domain: "abc.t.openclaw.app", isActive: true });
      },
      "POST /api/sidecar/sites": () => response({ error: "unavailable" }, false, 500),
      "DELETE /api/sidecar/bindings/old": () => response(undefined),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5273, fixture.client);

    // The operator's link works again, under the same name, on the old port.
    expect(binding.domain).toBe("abc.t.openclaw.app");
    expect(binding.port).toBe(5173);
    expect(binding.notRouting).toBeUndefined();
  });

  it("keeps the domain and reports not-routing when even the restore fails", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "old", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
      "POST /api/sidecar/bindings": () => response({ error: "cannot reuse domain" }, false, 400),
      "POST /api/sidecar/sites": () => response({ error: "unavailable" }, false, 500),
      "DELETE /api/sidecar/bindings/old": () => response(undefined),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5273, fixture.client);

    // The domain survives -- it is the operator's link and the next boot should
    // reclaim it -- but nothing claims it is working.
    expect(binding.domain).toBe("abc.t.openclaw.app");
    expect(binding.notRouting?.reason).toContain("cannot reuse domain");
  });

  it("activates a binding that came back inactive", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "old", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
      "POST /api/sidecar/bindings": () =>
        response({ id: "fresh", port: 5273, domain: "abc.t.openclaw.app", isActive: false }),
      "PUT /api/sidecar/bindings/fresh": () =>
        response({ id: "fresh", port: 5273, domain: "abc.t.openclaw.app", isActive: true }),
      "DELETE /api/sidecar/bindings/old": () => response(undefined),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5273, fixture.client);

    // The reuse pre-check has always demanded isActive; the create path did not,
    // so a binding created inactive was recorded as a success while the URL
    // served nothing.
    expect(binding.notRouting).toBeUndefined();
    // PUT, not PATCH: asserting the wire method is only possible because this
    // harness drives a real PlayerOneAdminClient. A stubbed client would accept any
    // method the code chose to send.
    expect(fixture.calls.some((call) => call.method === "PUT")).toBe(true);
  });

  it("reports not-routing when an inactive binding cannot be activated", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "old", port: 5173, domain: "abc.t.openclaw.app", isActive: true },
        ]),
      "POST /api/sidecar/bindings": () =>
        response({ id: "fresh", port: 5273, domain: "abc.t.openclaw.app", isActive: false }),
      "PUT /api/sidecar/bindings/fresh": () => response({ error: "no" }, false, 500),
      "DELETE /api/sidecar/bindings/old": () => response(undefined),
    });
    const existing = {
      port: 5173,
      domain: "abc.t.openclaw.app",
      bindingId: "old",
      kind: "allocated" as const,
    };

    const binding = await ensureStableBinding(existing, 5273, fixture.client);

    // Registered, addressable, routing nothing -- the state the registry used
    // to report as a working publicUrl.
    expect(binding.notRouting?.reason).toContain("not active");
  });

  // #188: the plan counts SITES and a site is released by STOPPING it. Player One
  // Admin refuses to delete the system binding that createSite mints ("Cannot
  // delete system binding. Stop the site instead."), so a teardown that only
  // called deleteBinding never freed anything -- and bailed out completely when
  // bindingId was missing, which ensureStableBinding can legitimately persist.
  it("stops the site to release the allocation, even with no bindingId", async () => {
    const fixture = makeFetch({
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    const result = await releasePublicAllocation(
      { port: 5173, domain: "abc.t.openclaw.app", kind: "allocated" },
      fixture.client,
    );

    expect(result.errors).toEqual([]);
    expect(fixture.calls).toEqual([
      expect.objectContaining({ method: "POST", path: "/api/sidecar/sites/5173/stop" }),
    ]);
  });

  it("never tries to delete a system (allocated) binding", async () => {
    const fixture = makeFetch({
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    await releasePublicAllocation(
      { port: 5173, domain: "abc.t.openclaw.app", bindingId: "g1", kind: "allocated" },
      fixture.client,
    );

    expect(fixture.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  it("deletes a custom binding and still stops the site", async () => {
    const fixture = makeFetch({
      "DELETE /api/sidecar/bindings/*": () => response(undefined),
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    await releasePublicAllocation(
      { port: 5173, domain: "apps.customer.com", bindingId: "g1", kind: "custom" },
      fixture.client,
    );

    expect(fixture.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /api/sidecar/bindings/g1",
      "POST /api/sidecar/sites/5173/stop",
    ]);
  });

  it("reports a failed release instead of swallowing it", async () => {
    const fixture = makeFetch({
      "POST /api/sidecar/sites/5173/stop": () => response({ error: "boom" }, false, 500),
    });

    const result = await releasePublicAllocation(
      { port: 5173, domain: "abc.t.openclaw.app", kind: "allocated" },
      fixture.client,
    );

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("5173");
  });

  it("no-ops without a binding", async () => {
    const fixture = makeFetch({});
    const result = await releasePublicAllocation(undefined, fixture.client);
    expect(result.errors).toEqual([]);
    expect(fixture.calls).toEqual([]);
  });
});
