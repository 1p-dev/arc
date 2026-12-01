import { describe, expect, it } from "vitest";
import type { RouterAccountNameAssignment } from "../../src/agents/providers/router-provider.types.js";
import { assignCliProxyAccountPrefixes } from "./src/management-write.js";

// A-1201-12: the one management write. It sends `{name, prefix}` and nothing else, only to the router's own
// credentials/fields route, never names an account whose models already show a prefix, and stops at the first failure.

const ROOT = "https://router.example.test";
const MANAGEMENT_KEY = "test-management-key"; // secret-scan-ok: inert fixture

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const FILES = [
  { auth_index: "r1", name: "claude-one@example.test.json" },
  { auth_index: "r2", name: "claude-two@example.test.json" },
  { auth_index: "r3", name: "codex-three@example.test.json" },
];

function router(
  options: { models?: Record<string, string[]>; patchStatus?: Record<string, number>; redirect?: boolean } = {},
) {
  const calls: Array<{ method: string; path: string; query: string; body?: unknown; auth?: string }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ method, path: url.pathname, query: url.search, ...(body ? { body } : {}), auth });
    if (options.redirect) {
      return new Response("", { status: 302, headers: { Location: "https://elsewhere.example.test/" } });
    }
    if (method === "GET" && url.pathname === "/v8/management/credentials") {
      return json({ files: FILES });
    }
    if (method === "GET" && url.pathname === "/v8/management/credentials/models") {
      const name = url.searchParams.get("name") ?? "";
      const ref = FILES.find((f) => f.name === name)?.auth_index ?? "";
      return json({ models: (options.models?.[ref] ?? ["claude-opus-5-5"]).map((id) => ({ id })) });
    }
    if (method === "PATCH" && url.pathname === "/v8/management/credentials/fields") {
      const name = (body as { name: string }).name;
      const ref = FILES.find((f) => f.name === name)?.auth_index ?? "";
      const status = options.patchStatus?.[ref] ?? 200;
      return status === 200 ? json({ status: "ok" }) : json({ error: "nope" }, status);
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function run(fetchFn: typeof fetch, assignments: RouterAccountNameAssignment[]) {
  return assignCliProxyAccountPrefixes({
    provider: "cliproxy",
    token: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
    routerRoot: ROOT,
    timeoutMs: 5_000,
    fetchFn,
    assignments,
  });
}

describe("assignCliProxyAccountPrefixes", () => {
  it("writes only name and prefix to credentials/fields, one account at a time, with the key", async () => {
    const r = router();
    const result = await run(r.fetchFn, [
      { ref: "r1", prefix: "a1" },
      { ref: "r2", prefix: "a2" },
    ]);
    expect(result).toEqual({
      ok: true,
      results: [
        { ref: "r1", prefix: "a1", outcome: "named" },
        { ref: "r2", prefix: "a2", outcome: "named" },
      ],
    });
    const patches = r.calls.filter((c) => c.method === "PATCH");
    expect(patches).toEqual([
      expect.objectContaining({
        path: "/v8/management/credentials/fields",
        body: { name: "claude-one@example.test.json", prefix: "a1" },
      }),
      expect.objectContaining({ body: { name: "claude-two@example.test.json", prefix: "a2" } }),
    ]);
    expect(r.calls.every((c) => c.auth === `Bearer ${MANAGEMENT_KEY}`)).toBe(true);
  });

  it("never names an account whose models show a slash, whatever it is asked", async () => {
    const r = router({ models: { r1: ["claude-opus-5-5", "work/claude-opus-5-5"], r2: [] } });
    const result = await run(r.fetchFn, [
      { ref: "r1", prefix: "a1" },
      { ref: "r2", prefix: "a2" },
      { ref: "r3", prefix: "a3" },
    ]);
    expect(result.results).toEqual([
      { ref: "r1", prefix: "a1", outcome: "skipped", reason: "named_or_unknown" },
      { ref: "r2", prefix: "a2", outcome: "skipped", reason: "named_or_unknown" },
      { ref: "r3", prefix: "a3", outcome: "named" },
    ]);
    expect(r.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("stops at the first failed write and leaves the rest undone", async () => {
    const r = router({ patchStatus: { r2: 500 } });
    const result = await run(r.fetchFn, [
      { ref: "r1", prefix: "a1" },
      { ref: "r2", prefix: "a2" },
      { ref: "r3", prefix: "a3" },
    ]);
    expect(result).toEqual({
      ok: false,
      error: "Naming answered HTTP 500",
      results: [
        { ref: "r1", prefix: "a1", outcome: "named" },
        { ref: "r2", prefix: "a2", outcome: "failed", status: 500, reason: "write" },
      ],
    });
    expect(r.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
  });

  it("skips an account the route can't name (config-sourced 404, plugin-made 409) and names the rest", async () => {
    const r = router({ patchStatus: { r1: 404, r2: 409 } });
    const result = await run(r.fetchFn, [
      { ref: "r1", prefix: "a1" },
      { ref: "r2", prefix: "a2" },
      { ref: "r3", prefix: "a3" },
    ]);
    expect(result).toEqual({
      ok: true,
      results: [
        { ref: "r1", prefix: "a1", outcome: "skipped", status: 404, reason: "not_writable" },
        { ref: "r2", prefix: "a2", outcome: "skipped", status: 409, reason: "not_writable" },
        { ref: "r3", prefix: "a3", outcome: "named" },
      ],
    });
  });

  it("skips an account the credentials list itself shows with a prefix (review-773 P3-1)", async () => {
    const r = router();
    const listed = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "GET" && url.pathname === "/v8/management/credentials") {
        return json({ files: FILES.map((f) => (f.auth_index === "r1" ? { ...f, prefix: "work" } : f)) });
      }
      return await r.fetchFn(input, init);
    }) as typeof fetch;
    const result = await run(listed, [
      { ref: "r1", prefix: "a1" },
      { ref: "r2", prefix: "a2" },
    ]);
    expect(result.results).toEqual([
      { ref: "r1", prefix: "a1", outcome: "skipped", reason: "named_or_unknown" },
      { ref: "r2", prefix: "a2", outcome: "named" },
    ]);
    expect(r.calls.filter((c) => c.method === "PATCH").map((c) => (c.body as { name: string }).name)).toEqual([
      "claude-two@example.test.json",
    ]);
  });

  it("takes a name back with an empty prefix, without reading models", async () => {
    const r = router();
    const result = await run(r.fetchFn, [{ ref: "r1", prefix: "" }]);
    expect(result).toEqual({ ok: true, results: [{ ref: "r1", prefix: "", outcome: "cleared" }] });
    expect(r.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /v8/management/credentials",
      "PATCH /v8/management/credentials/fields",
    ]);
  });

  it("refuses a name Arc does not give before any request", async () => {
    const r = router();
    for (const prefix of ["A1", "a/1", "x".repeat(9), "a1 ", "a1\u0000"]) {
      const result = await run(r.fetchFn, [{ ref: "r1", prefix }]);
      expect(result.ok).toBe(false);
    }
    expect(r.calls).toEqual([]);
  });

  it("skips a ref the router does not list", async () => {
    const r = router();
    const result = await run(r.fetchFn, [{ ref: "nope", prefix: "a1" }]);
    expect(result).toEqual({
      ok: true,
      results: [{ ref: "nope", prefix: "a1", outcome: "skipped", reason: "not_listed" }],
    });
    expect(r.calls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("follows no redirect and sends no key over plain http to another host", async () => {
    const redirected = await run(router({ redirect: true }).fetchFn, [{ ref: "r1", prefix: "a1" }]);
    expect(redirected.ok).toBe(false);
    const r = router();
    const plain = await assignCliProxyAccountPrefixes({
      provider: "cliproxy",
      token: MANAGEMENT_KEY, // secret-scan-ok: inert fixture
      routerRoot: "http://router.example.test",
      timeoutMs: 5_000,
      fetchFn: r.fetchFn,
      assignments: [{ ref: "r1", prefix: "a1" }],
    });
    expect(plain).toMatchObject({ ok: false, error: "Router address refused for the management key" });
    expect(r.calls).toEqual([]);
  });
});
