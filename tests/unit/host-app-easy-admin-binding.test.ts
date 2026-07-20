import { describe, expect, it } from "vitest";

import { EasyAdminClient } from "../../plugin/src/easy-admin/client.js";
import {
  ensureStableBinding,
  releasePublicAllocation,
} from "../../plugin/src/tools/host-app/easy-admin-binding.js";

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
    client: new EasyAdminClient(config, fetchImpl as typeof fetch),
    calls,
  };
}

describe("Easy Admin stable binding", () => {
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

  it("falls back to a fresh URL when Easy Admin rejects an allocated domain", async () => {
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

  it("keeps a custom domain instead of falling back", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
      "POST /api/sidecar/bindings": () => response({ error: "nope" }, false, 400),
    });
    const existing = {
      port: 5173,
      domain: "app.acme.com",
      kind: "custom" as const,
    };

    await expect(ensureStableBinding(existing, 5173, fixture.client)).rejects.toThrow(
      "Failed to create binding",
    );
  });

  // #188: the plan counts SITES and a site is released by STOPPING it. Easy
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
