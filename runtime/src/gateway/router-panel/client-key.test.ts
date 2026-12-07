import { afterEach, describe, expect, it } from "vitest";
import {
  addRotatedRouterClientKey,
  addRouterClientKey,
  removeRouterClientKey,
  removeRouterMintedClientKeysOnDisconnect,
  routerManagementWriteRoot,
  verifyRouterClientKey,
} from "./client-key.js";
import { resetRouterManagementHoldsForTests } from "./management-hold.js";

// T-ed83194ae649: Arc's one write to a CLIProxyAPI router's config. The client key travels in a body only, never in a
// URL; the management key goes to the router root alone; a redirect is never followed; a held key sends nothing.

const FAKE_MGMT = "fake-management-key"; // secret-scan-ok: test fake
const FAKE_CLIENT = "fake-client-key"; // secret-scan-ok: test fake

type Call = { url: string; method: string; body?: string; auth?: string; redirect?: string };

function stubRouter(answers: Array<{ status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: input instanceof Request ? input.url : input instanceof URL ? input.href : input,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
      auth: headers.Authorization,
      redirect: init?.redirect,
    });
    const next = answers.shift() ?? { status: 500 };
    return new Response(next.body === undefined ? "" : JSON.stringify(next.body), { status: next.status });
  }) as typeof fetch;
  return { calls, fetchFn };
}

const params = (fetchFn: typeof fetch, routerRoot = "https://router.example.test") => ({
  provider: "cliproxy",
  routerRoot,
  managementKeyItemId: "mgmt-1",
  readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
  clientKey: FAKE_CLIENT,
  fetchFn,
});

describe("router client keys", () => {
  afterEach(() => resetRouterManagementHoldsForTests());

  it("adds the key with an idempotent PATCH, the key in the body only", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 200, body: { status: "ok" } }]);
    await expect(addRouterClientKey(params(fetchFn))).resolves.toEqual({ ok: true });
    expect(calls).toEqual([
      {
        url: "https://router.example.test/v0/management/api-keys",
        method: "PATCH",
        body: JSON.stringify({ old: FAKE_CLIENT, new: FAKE_CLIENT }),
        auth: `Bearer ${FAKE_MGMT}`,
        redirect: "manual",
      },
    ]);
  });

  it("keeps a reverse-proxy path prefix on the root", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 200 }]);
    await addRouterClientKey(params(fetchFn, "https://example.test/router"));
    expect(calls[0]?.url).toBe("https://example.test/router/v0/management/api-keys");
  });

  it("removes by index, never by value in the URL", async () => {
    const { calls, fetchFn } = stubRouter([
      { status: 200, body: { "api-keys": ["someone-else", FAKE_CLIENT] } },
      { status: 200 },
    ]);
    await expect(removeRouterClientKey(params(fetchFn))).resolves.toEqual({ ok: true });
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", "https://router.example.test/v0/management/api-keys"],
      ["DELETE", "https://router.example.test/v0/management/api-keys?index=1"],
    ]);
    expect(calls.some((call) => call.url.includes(FAKE_CLIENT))).toBe(false);
  });

  it("counts a key that is not there as removed, and deletes nothing", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 200, body: { "api-keys": ["someone-else"] } }]);
    await expect(removeRouterClientKey(params(fetchFn))).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["plain http to another computer", "http://router.example.test"],
    ["credentials in the root", "https://user:pw@router.example.test"], // pii-ok: a userinfo URL the test refuses
    ["a query", "https://router.example.test/?a=1"],
    ["a fragment", "https://router.example.test/#x"],
    ["not a URL", "router"],
  ])("sends nothing for %s", async (_name, root) => {
    const { calls, fetchFn } = stubRouter([{ status: 200 }]);
    const result = await addRouterClientKey(params(fetchFn, root));
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it("allows plain http to this computer", () => {
    expect(routerManagementWriteRoot("http://127.0.0.1:8317")?.href).toBe("http://127.0.0.1:8317/");
    expect(routerManagementWriteRoot("http://localhost:8317")).toBeDefined();
  });

  it("treats a redirect as a failure", async () => {
    const { fetchFn } = stubRouter([{ status: 302 }]);
    const result = await addRouterClientKey(params(fetchFn));
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("redirect") });
  });

  it("says when the router refuses the management key, and then holds it", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 401, body: { error: "invalid management key" } }]);
    const first = await addRouterClientKey(params(fetchFn));
    expect(first).toMatchObject({ ok: false, message: expect.stringContaining("refused the management key") });
    const second = await addRouterClientKey(params(fetchFn));
    expect(second.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("sends nothing when the management key can't be read", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 200 }]);
    const result = await addRouterClientKey({
      ...params(fetchFn),
      readManagementKey: async () => ({ ok: false as const, code: "locked" as const, message: "Vault is locked" }),
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Vault is locked") });
    expect(calls).toEqual([]);
  });

  // review-750 P3-6: an address that can't take the key is refused before the Vault is read.
  it("reads no management key for an address it would refuse", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 200 }]);
    let reads = 0;
    const readManagementKey = async () => {
      reads += 1;
      return { ok: true as const, secret: FAKE_MGMT };
    };
    for (const fn of [addRouterClientKey, removeRouterClientKey]) {
      const result = await fn({ ...params(fetchFn, "http://router.example.test"), readManagementKey });
      expect(result.ok).toBe(false);
    }
    expect(reads).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("router client key live verification", () => {
  it("passes on HTTP 200 from GET /v1/models and retries transient 401s while the router reloads", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 401 }, { status: 200, body: { data: [] } }]);
    const waited: number[] = [];
    const result = await verifyRouterClientKey({
      routerRoot: "http://127.0.0.1:8317",
      clientKey: FAKE_CLIENT,
      fetchFn,
      retryDelaysMs: [100, 200],
      sleep: async (ms) => {
        waited.push(ms);
      },
    });
    expect(result).toEqual({ ok: true });
    expect(waited).toEqual([100]);
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:8317/v1/models",
        method: "GET",
        body: undefined,
        auth: `Bearer ${FAKE_CLIENT}`,
        redirect: "manual",
      },
      {
        url: "http://127.0.0.1:8317/v1/models",
        method: "GET",
        body: undefined,
        auth: `Bearer ${FAKE_CLIENT}`,
        redirect: "manual",
      },
    ]);
  });

  it("fails plainly when GET /v1/models never returns 200, without leaking the client key", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 401 }, { status: 401 }]);
    const result = await verifyRouterClientKey({
      routerRoot: "https://router.example.test",
      clientKey: FAKE_CLIENT,
      fetchFn,
      retryDelaysMs: [50],
      sleep: async () => {},
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("HTTP 401") });
    expect(JSON.stringify(result)).not.toContain(FAKE_CLIENT);
    expect(calls).toHaveLength(2);
  });

  it("refuses a redirect immediately without following or retrying", async () => {
    const { calls, fetchFn } = stubRouter([{ status: 302 }, { status: 200 }]);
    const result = await verifyRouterClientKey({
      routerRoot: "https://router.example.test",
      clientKey: FAKE_CLIENT,
      fetchFn,
      retryDelaysMs: [50],
      sleep: async () => {},
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("redirect") });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe("manual");
  });
});

describe("router client key rotation and disconnect cleanup", () => {
  afterEach(() => resetRouterManagementHoldsForTests());

  it("adds the new key beside the old one after GETting the list, leaving the old key on the router (T-1206)", async () => {
    const NEW_KEY = "new-rotated-client-key"; // secret-scan-ok: test fake
    const { calls, fetchFn } = stubRouter([
      { status: 200, body: { "api-keys": [FAKE_CLIENT] } },
      { status: 200, body: { status: "ok" } },
    ]);
    const result = await addRotatedRouterClientKey({
      provider: "cliproxy",
      routerRoot: "https://router.example.test",
      managementKeyItemId: "mgmt-1",
      readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
      oldClientKey: FAKE_CLIENT,
      newClientKey: NEW_KEY,
      fetchFn,
    });
    expect(result).toEqual({ ok: true, oldKeyPresent: true });
    expect(calls).toEqual([
      {
        url: "https://router.example.test/v0/management/api-keys",
        method: "GET",
        body: undefined,
        auth: `Bearer ${FAKE_MGMT}`,
        redirect: "manual",
      },
      {
        url: "https://router.example.test/v0/management/api-keys",
        method: "PATCH",
        body: JSON.stringify({ old: NEW_KEY, new: NEW_KEY }),
        auth: `Bearer ${FAKE_MGMT}`,
        redirect: "manual",
      },
    ]);

    // When the operator already removed the old key from CLIProxyAPI, oldKeyPresent is false.
    const absent = stubRouter([
      { status: 200, body: { "api-keys": ["other-app-key"] } },
      { status: 200, body: { status: "ok" } },
    ]);
    const absentResult = await addRotatedRouterClientKey({
      provider: "cliproxy",
      routerRoot: "https://router.example.test",
      managementKeyItemId: "mgmt-1",
      readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
      oldClientKey: FAKE_CLIENT,
      newClientKey: NEW_KEY,
      fetchFn: absent.fetchFn,
    });
    expect(absentResult).toEqual({ ok: true, oldKeyPresent: false });

    // The same key twice is refused before anything is sent.
    const same = stubRouter([]);
    const sameResult = await addRotatedRouterClientKey({
      provider: "cliproxy",
      routerRoot: "https://router.example.test",
      managementKeyItemId: "mgmt-1",
      readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
      oldClientKey: FAKE_CLIENT,
      newClientKey: FAKE_CLIENT,
      fetchFn: same.fetchFn,
    });
    expect(sameResult.ok).toBe(false);
    expect(same.calls).toEqual([]);
  });

  it("holds management key on 401 with zero retries during addRotatedRouterClientKey and never leaks keys", async () => {
    const NEW_KEY = "new-rotated-client-key"; // secret-scan-ok: test fake
    const { calls, fetchFn } = stubRouter([{ status: 401 }, { status: 200 }]);
    const first = await addRotatedRouterClientKey({
      provider: "cliproxy",
      routerRoot: "https://router.example.test",
      managementKeyItemId: "mgmt-1",
      readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
      oldClientKey: FAKE_CLIENT,
      newClientKey: NEW_KEY,
      fetchFn,
    });
    expect(first).toMatchObject({ ok: false, message: expect.stringContaining("HTTP 401") });
    expect(JSON.stringify(first)).not.toContain(FAKE_CLIENT);
    expect(JSON.stringify(first)).not.toContain(NEW_KEY);
    expect(JSON.stringify(first)).not.toContain(FAKE_MGMT);
    expect(calls).toHaveLength(1);
    const second = await addRotatedRouterClientKey({
      provider: "cliproxy",
      routerRoot: "https://router.example.test",
      managementKeyItemId: "mgmt-1",
      readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
      oldClientKey: FAKE_CLIENT,
      newClientKey: NEW_KEY,
      fetchFn,
    });
    expect(second.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("removes minted client key from router on disconnect and reports leftovers without retrying 401", async () => {
    const { calls, fetchFn } = stubRouter([
      { status: 200, body: { "api-keys": ["keep-me", FAKE_CLIENT] } },
      { status: 200 },
    ]);
    const leftovers = await removeRouterMintedClientKeysOnDisconnect(
      {
        provider: "cliproxy",
        labels: ["default"],
        routerRoot: "https://router.example.test",
        managementKeyItemId: "mgmt-1",
      },
      {
        readMintedKey: async () => ({
          ok: true,
          sourceId: "router-minted:cliproxy:default",
          ref: { source: "vault", provider: "player-one", id: "minted-1" },
          item: {} as never,
          boundEndpoint: "https://router.example.test/v1",
          value: FAKE_CLIENT,
        }),
        readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
        fetchFn,
      },
    );
    expect(leftovers).toEqual([]);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://router.example.test/v0/management/api-keys"],
      ["DELETE", "https://router.example.test/v0/management/api-keys?index=1"],
    ]);

    // When router returns 401, reports leftover plainly with zero retries and no key leak.
    const refused = stubRouter([{ status: 401 }, { status: 200 }]);
    const failedLeftovers = await removeRouterMintedClientKeysOnDisconnect(
      {
        provider: "cliproxy",
        labels: ["default", "work"],
        routerRoot: "https://router.example.test",
        managementKeyItemId: "mgmt-1",
      },
      {
        readMintedKey: async ({ label }) => ({
          ok: true,
          sourceId: `router-minted:cliproxy:${label}`,
          ref: { source: "vault", provider: "player-one", id: `minted-${label}` },
          item: {} as never,
          boundEndpoint: "https://router.example.test/v1",
          value: FAKE_CLIENT,
        }),
        readManagementKey: async () => ({ ok: true as const, secret: FAKE_MGMT }),
        fetchFn: refused.fetchFn,
      },
    );
    expect(failedLeftovers).toHaveLength(2);
    expect(failedLeftovers[0]?.message).toContain("HTTP 401");
    expect(JSON.stringify(failedLeftovers)).not.toContain(FAKE_CLIENT);
    expect(JSON.stringify(failedLeftovers)).not.toContain(FAKE_MGMT);
    // Second label hit the 401 hold immediately -> still only 1 HTTP call total!
    expect(refused.calls).toHaveLength(1);
  });
});
