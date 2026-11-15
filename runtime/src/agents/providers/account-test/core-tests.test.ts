import { describe, expect, it, vi } from "vitest";
import type { AccountTestContext } from "./contract.js";
import { CORE_ACCOUNT_TESTS, typesafeAccountTest, voyageAccountTest } from "./core-tests.js";

// An inert fixture value, never a real key.
const KEY = "fixture-core-account-key"; // secret-scan-ok: inert fixture

function ctx(baseUrl?: string): AccountTestContext {
  return {
    connection: { apiKey: KEY, ...(baseUrl ? { baseUrl } : {}) },
    signal: new AbortController().signal,
    timeoutSeconds: 15,
  };
}

/** A fetch that answers one recorded response and records the request. */
function recorded(body: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: url.toString(), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

describe("the core's own account tests, for providers with no plugin", () => {
  it("names TypeSafe and Voyage", () => {
    expect(Object.keys(CORE_ACCOUNT_TESTS).toSorted()).toEqual(["typesafe", "voyage"]);
  });

  it("TypeSafe: checks the key with its free /v1/models on the connection's endpoint", async () => {
    const { calls, fetchFn } = recorded({ object: "list", data: [{ id: "jev-1" }] });
    const outcome = await typesafeAccountTest(fetchFn)(ctx("https://api.typesafe.ai/v1"));
    expect(calls[0]?.url).toBe("https://api.typesafe.ai/v1/models");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    expect(outcome).toEqual({ ok: true, method: "Checked the key with TypeSafe's /v1/models", detail: "1 model" });
  });

  it("TypeSafe: a refused key is auth, in TypeSafe's words", async () => {
    const { fetchFn } = recorded({ error: { message: "Invalid API key" } }, 401);
    const outcome = await typesafeAccountTest(fetchFn)(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Invalid API key" });
  });

  it("Voyage: embeds one word with its cheapest embedding model", async () => {
    const { calls, fetchFn } = recorded({ object: "list", data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] });
    const outcome = await voyageAccountTest(fetchFn)(ctx("https://api.voyageai.com/v1/"));
    expect(calls[0]?.url).toBe("https://api.voyageai.com/v1/embeddings");
    const body = calls[0]?.init.body;
    const sent = JSON.parse(typeof body === "string" ? body : "{}") as { model: string; input: string[] };
    expect(sent.input).toEqual(["ping"]);
    expect(sent.model).toMatch(/^voyage-/);
    expect(outcome).toEqual({ ok: true, method: `Embedded one word with ${sent.model}`, detail: "4 dimensions" });
  });

  it("Voyage: a refused key is auth, in Voyage's words", async () => {
    const { fetchFn } = recorded({ detail: "Provided API key is invalid." }, 401);
    const outcome = await voyageAccountTest(fetchFn)(ctx());
    expect(outcome).toMatchObject({ ok: false, reason: "auth", message: "HTTP 401: Provided API key is invalid." });
  });
});
