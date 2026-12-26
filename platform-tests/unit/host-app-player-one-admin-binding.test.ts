import { describe, expect, it } from "vitest";
import {
  describePublicUrl,
  ensureStableBinding,
  liveBindingsFor,
  releasePublicAllocation,
  uncheckedBinding,
} from "../../runtime/src/agents/tools/host-app/player-one-admin-binding.js";
import { PlayerOneAdminClient } from "../../runtime/src/platform/player-one-admin/client.js";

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
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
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

const allocated = (over: Record<string, unknown> = {}) => ({
  port: 5173,
  domain: "abc.t.example.com",
  bindingId: "g1",
  kind: "allocated" as const,
  ...over,
});

const changedBy = (kind: "installation" | "person" | "admin", isActive: boolean, at = "2026-11-26T10:00:00Z") => ({
  isActive,
  by: { kind },
  at,
});

const mutations = (calls: Call[]) => calls.filter((call) => call.method !== "GET").map((c) => `${c.method} ${c.path}`);

describe("Player One Admin stable binding", () => {
  it("mints a new domain on first allocation", async () => {
    const fixture = makeFetch({
      "POST /api/sidecar/sites": () => response({ domain: "abc.t.example.com", port: 5173 }),
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true }]),
    });

    await expect(ensureStableBinding(undefined, 5173, fixture.client)).resolves.toEqual(allocated());
    expect(fixture.calls.every((call) => call.authorization === "Bearer instance-token")).toBe(true);
  });

  it("leaves a correct existing binding untouched", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true }]),
    });

    await expect(ensureStableBinding(allocated(), 5173, fixture.client)).resolves.toEqual(allocated());
    expect(mutations(fixture.calls)).toEqual([]);
  });

  // ADR-056 rule 6: a rename keeps the binding's id. Finding it by the old name
  // made a second site under that name at every restart.
  it("finds a site renamed in the dashboard by its id and keeps the new name", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "shop.t.example.com", isActive: true }]),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding).toEqual(allocated({ domain: "shop.t.example.com" }));
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("finds an old record with no id by its name", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g7", port: 5173, domain: "abc.t.example.com", isActive: true }]),
    });

    const binding = await ensureStableBinding(allocated({ bindingId: undefined }), 5173, fixture.client);

    expect(binding).toEqual(allocated({ bindingId: "g7" }));
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("moves the site to a changed port instead of deleting and making it again", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 9999, domain: "abc.t.example.com", isActive: true },
          { id: "p1", port: 9999, domain: "shop.example.org", isActive: true },
        ]),
      "POST /api/sidecar/sites/9999/move": (body) =>
        response({
          port: body!.port,
          bindings: [
            { id: "g1", port: body!.port, domain: "abc.t.example.com", isActive: true },
            { id: "p1", port: body!.port, domain: "shop.example.org", isActive: true },
          ],
        }),
    });

    const binding = await ensureStableBinding(allocated({ port: 9999 }), 5173, fixture.client);

    expect(binding).toEqual(allocated());
    expect(mutations(fixture.calls)).toEqual(["POST /api/sidecar/sites/9999/move"]);
    expect(fixture.calls.find((call) => call.method === "POST")?.body).toEqual({ port: 5173 });
  });

  it("keeps the binding and says it is not routing when the move fails", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 9999, domain: "abc.t.example.com", isActive: true }]),
      "POST /api/sidecar/sites/9999/move": () => response({ error: "port taken" }, false, 409),
    });

    const binding = await ensureStableBinding(allocated({ port: 9999 }), 5173, fixture.client);

    expect(binding).toMatchObject({ domain: "abc.t.example.com", bindingId: "g1", port: 9999 });
    expect(binding.notRouting?.reason).toContain("could not move to port 5173");
    expect(mutations(fixture.calls)).toEqual(["POST /api/sidecar/sites/9999/move"]);
  });

  // Frank, 2026-11-26: a site a person turned off stays off at restart, and the agent says so.
  it("leaves a site a person turned off off, and says so", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          {
            id: "g1",
            port: 5173,
            domain: "abc.t.example.com",
            isActive: false,
            status: "off",
            changes: [
              changedBy("person", false, "2026-11-26T10:00:00Z"),
              changedBy("installation", true, "2026-11-25T08:00:00Z"),
            ],
          },
        ]),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding).toMatchObject({ domain: "abc.t.example.com", bindingId: "g1", personChange: { kind: "off" } });
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("leaves a site an admin turned off off", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.example.com", isActive: false, changes: [changedBy("admin", false)] },
        ]),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding.personChange?.kind).toBe("off");
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("keeps the first time it saw a site off across restarts", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.example.com", isActive: false, changes: [changedBy("person", false)] },
        ]),
    });

    const binding = await ensureStableBinding(
      allocated({ personChange: { kind: "off", since: 42 } }),
      5173,
      fixture.client,
    );

    expect(binding.personChange).toEqual({ kind: "off", since: 42 });
  });

  it("is routed again once a person turns the site back on", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true, changes: [changedBy("person", true)] },
        ]),
    });

    const binding = await ensureStableBinding(
      allocated({ personChange: { kind: "off", since: 42 } }),
      5173,
      fixture.client,
    );

    expect(binding).toEqual(allocated());
  });

  it("turns on a binding that is off with no person's change, in place", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: false }]),
      "PUT /api/sidecar/bindings/g1": () =>
        response({ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true }),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding).toEqual(allocated());
    expect(mutations(fixture.calls)).toEqual(["PUT /api/sidecar/bindings/g1"]);
  });

  it("reports not-routing when a binding cannot be turned on", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: false }]),
      "PUT /api/sidecar/bindings/g1": () => response({ error: "no" }, false, 500),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding.notRouting?.reason).toContain("not active");
  });

  // Frank, 2026-11-26: a site a person removed is not made again; the app is left without a public address.
  it("does not make a removed site again, and says so", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
    });

    const binding = await ensureStableBinding(allocated(), 5173, fixture.client);

    expect(binding).toMatchObject({ domain: "abc.t.example.com", personChange: { kind: "removed" } });
    expect(binding.bindingId).toBeUndefined();
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("takes an address a person gave the app's port after removing its own", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "p9", port: 5173, domain: "shop.example.org", isActive: true, createdBy: { kind: "person" } }]),
    });

    const binding = await ensureStableBinding(
      allocated({ bindingId: undefined, personChange: { kind: "removed", since: 42 } }),
      5173,
      fixture.client,
    );

    expect(binding).toEqual(allocated({ bindingId: "p9", domain: "shop.example.org" }));
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("never makes a binding after the first allocation", async () => {
    for (const bindings of [[], [{ id: "x", port: 1, domain: "other.t.example.com", isActive: true }]]) {
      const fixture = makeFetch({
        "GET /api/sidecar/bindings": () => response(bindings),
      });
      await ensureStableBinding(allocated(), 5173, fixture.client);
      expect(mutations(fixture.calls)).toEqual([]);
    }
  });

  // #188: the plan counts SITES and a site is released by STOPPING it, keyed on the port.
  // ADR-056 rule 12: the stop removes every address on the port, a person's own domain
  // included; Frank, 2026-11-26: the tool says which went.
  it("stops the site and names every address the stop removes", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([
          { id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true },
          { id: "p1", port: 5173, domain: "shop.example.org", isActive: true },
          { id: "z1", port: 8000, domain: "other.t.example.com", isActive: true },
        ]),
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    const result = await releasePublicAllocation(allocated(), fixture.client);

    expect(result).toEqual({ released: ["abc.t.example.com", "shop.example.org"], errors: [] });
    expect(mutations(fixture.calls)).toEqual(["POST /api/sidecar/sites/5173/stop"]);
  });

  it("stops the site when the bindings cannot be read, and says other addresses may have gone unnamed", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response({ error: "down" }, false, 503),
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    const result = await releasePublicAllocation(allocated({ bindingId: undefined }), fixture.client);

    // Review P3 2: the stop removes every address on the port, so say the list is incomplete.
    expect(result.released).toEqual(["abc.t.example.com"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("could not read");
  });

  it("never deletes a binding on teardown, a custom one included", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "apps.customer.com", isActive: true }]),
      "POST /api/sidecar/sites/5173/stop": () => response(undefined),
    });

    await releasePublicAllocation(allocated({ domain: "apps.customer.com", kind: "custom" }), fixture.client);

    expect(mutations(fixture.calls)).toEqual(["POST /api/sidecar/sites/5173/stop"]);
  });

  it("has nothing to stop when no address is on the port", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response([]),
    });

    const result = await releasePublicAllocation(
      allocated({ personChange: { kind: "removed", since: 1 } }),
      fixture.client,
    );

    expect(result).toEqual({ released: [], errors: [] });
    expect(mutations(fixture.calls)).toEqual([]);
  });

  it("reports a failed release instead of swallowing it", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true }]),
      "POST /api/sidecar/sites/5173/stop": () => response({ error: "boom" }, false, 500),
    });

    const result = await releasePublicAllocation(allocated(), fixture.client);

    expect(result.released).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("5173");
  });

  it("no-ops without a binding", async () => {
    const fixture = makeFetch({});
    const result = await releasePublicAllocation(undefined, fixture.client);
    expect(result).toEqual({ released: [], errors: [] });
    expect(fixture.calls).toEqual([]);
  });
});

describe("hosting list's public address", () => {
  // #395 review follow-up: only the gateway's start reconciles bindings, and only
  // for apps it starts, so a hint must not promise more.
  it("says a restart fixes it only for a running app", () => {
    const shown = describePublicUrl(
      allocated(),
      [{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: false, status: "off" }],
      5173,
    );
    expect(String(shown.publicUrlProblem)).toContain("stopped or failed app is not checked");
  });

  it("reads the live bindings for list with a short timeout, and answers undefined when they fail", async () => {
    const calls: unknown[] = [];
    const client = {
      getBindings: async (options: unknown) => {
        calls.push(options);
        throw new Error("timed out");
      },
    } as unknown as Parameters<typeof liveBindingsFor>[1];

    await expect(liveBindingsFor([{ app: { urlBinding: allocated() } }], client)).resolves.toBeUndefined();
    expect(calls).toEqual([{ timeoutMs: 3000 }]);
  });

  it("gives no URL for a removed site, and says why", () => {
    const shown = describePublicUrl(
      allocated({ bindingId: undefined, personChange: { kind: "removed", since: 1 } }),
      undefined,
    );
    expect(shown.publicUrl).toBeNull();
    expect(String(shown.publicUrlProblem)).toContain("removed in the dashboard");
  });

  it("says an address the platform could not be asked about was not checked, never that it is dead", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () => response({ error: "busy" }, false, 503),
    });
    const error = await ensureStableBinding(allocated(), 5173, fixture.client).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(mutations(fixture.calls)).toEqual([]);

    const record = uncheckedBinding(allocated(), error);
    expect(record.notRouting).toBeUndefined();
    const shown = describePublicUrl(record, undefined, 5173);
    expect(shown.publicUrl).toBe("https://abc.t.example.com/");
    expect(shown).not.toHaveProperty("publicUrlRouting");
    expect(shown).not.toHaveProperty("publicUrlProblem");
    expect(String(shown.publicUrlUnchecked)).toContain("could not check this address");
    expect(String(shown.publicUrlUnchecked)).toContain("most likely works");
  });

  it("does not say an unchecked address most likely works when the app has moved to another port", () => {
    const shown = describePublicUrl(uncheckedBinding(allocated(), new Error("no answer")), undefined, 5174);
    expect(String(shown.publicUrlUnchecked)).toContain("last set to port 5173 and the app now runs on port 5174");
    expect(String(shown.publicUrlUnchecked)).not.toContain("most likely works");
  });

  it("drops the not-checked mark once the platform answers", async () => {
    const fixture = makeFetch({
      "GET /api/sidecar/bindings": () =>
        response([{ id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true }]),
    });
    const record = uncheckedBinding(allocated(), new Error("no answer"));
    const binding = await ensureStableBinding(record, 5173, fixture.client);
    expect(binding).not.toHaveProperty("unchecked");
  });

  it("says a site a person turned off routes nothing", () => {
    const shown = describePublicUrl(allocated({ personChange: { kind: "off", since: 1 } }), undefined);
    expect(shown).toMatchObject({ publicUrl: "https://abc.t.example.com/", publicUrlRouting: false });
    expect(String(shown.publicUrlProblem)).toContain("Turned off in the dashboard");
  });

  it("shows the platform's status and the app's other addresses", () => {
    const shown = describePublicUrl(allocated(), [
      { id: "g1", port: 5173, domain: "abc.t.example.com", isActive: true, status: "live" },
      { id: "p1", port: 5173, domain: "shop.example.org", isActive: false, status: "waiting-for-dns" },
      { id: "z1", port: 8000, domain: "other.t.example.com", isActive: true, status: "live" },
    ]);
    expect(shown).toEqual({
      publicUrl: "https://abc.t.example.com/",
      publicUrlStatus: "live",
      otherPublicUrls: ["https://shop.example.org/"],
    });
  });

  it("answers from the record of the last gateway start when the platform did not, and says so", () => {
    const shown = describePublicUrl(allocated(), undefined, 5173);
    expect(shown.publicUrl).toBe("https://abc.t.example.com/");
    expect(String(shown.publicUrlAsOf)).toContain("last gateway start");
  });

  // Review P2 (5d06abdb, 26 Nov): list read the boot record, so a rename after boot
  // showed the dead old address as live.
  it("shows the address a site has now after a rename since the last boot", () => {
    const shown = describePublicUrl(
      allocated(),
      [{ id: "g1", port: 5173, domain: "new.t.example.com", isActive: true, status: "live" }],
      5173,
    );
    expect(shown).toEqual({ publicUrl: "https://new.t.example.com/", publicUrlStatus: "live" });
  });

  it("shows a site a person turned back on since the last boot as on", () => {
    const shown = describePublicUrl(
      allocated({ personChange: { kind: "off", since: 1 } }),
      [
        {
          id: "g1",
          port: 5173,
          domain: "abc.t.example.com",
          isActive: true,
          status: "live",
          changes: [changedBy("person", true)],
        },
      ],
      5173,
    );
    expect(shown).toEqual({ publicUrl: "https://abc.t.example.com/", publicUrlStatus: "live" });
  });

  it("shows a site a person turned off since the last boot as off", () => {
    const shown = describePublicUrl(
      allocated(),
      [
        {
          id: "g1",
          port: 5173,
          domain: "abc.t.example.com",
          isActive: false,
          status: "off",
          changes: [changedBy("person", false)],
        },
      ],
      5173,
    );
    expect(shown).toMatchObject({
      publicUrl: "https://abc.t.example.com/",
      publicUrlStatus: "off",
      publicUrlRouting: false,
    });
    expect(String(shown.publicUrlProblem)).toContain("Turned off in the dashboard");
  });

  it("shows a site removed since the last boot as removed", () => {
    const shown = describePublicUrl(
      allocated(),
      [{ id: "z1", port: 8000, domain: "other.t.example.com", isActive: true }],
      5173,
    );
    expect(shown.publicUrl).toBeNull();
    expect(String(shown.publicUrlProblem)).toContain("removed in the dashboard");
  });

  it("says a site still on another port than the app routes nothing", () => {
    const shown = describePublicUrl(
      allocated({ port: 9999, notRouting: { since: 1, reason: "the site could not move to port 5173: port taken" } }),
      [{ id: "g1", port: 9999, domain: "abc.t.example.com", isActive: true, status: "live" }],
      5173,
    );
    expect(shown).toMatchObject({ publicUrl: "https://abc.t.example.com/", publicUrlRouting: false });
    expect(String(shown.publicUrlProblem)).toContain("port 9999");
  });

  // Review P3 1: a record with no id listed its own address as another one.
  it("never lists an old record's own address among the app's other addresses", () => {
    const shown = describePublicUrl(
      allocated({ bindingId: undefined }),
      [
        { id: "g7", port: 5173, domain: "abc.t.example.com", isActive: true, status: "live" },
        { id: "p1", port: 5173, domain: "shop.example.org", isActive: true, status: "live" },
      ],
      5173,
    );
    expect(shown).toEqual({
      publicUrl: "https://abc.t.example.com/",
      publicUrlStatus: "live",
      otherPublicUrls: ["https://shop.example.org/"],
    });
  });
});
