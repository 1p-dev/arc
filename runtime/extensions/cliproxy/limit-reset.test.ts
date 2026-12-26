import type { ProviderLimitResetCall } from "player-one/plugin-sdk/provider-usage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearProviderLimitResetsForTests,
  registerProviderLimitResets,
} from "../../src/infra/provider-usage.limit-reset-support.js";
import { requestCliProxyManagement } from "./src/management-api.js";

const ORIGIN = "https://chatgpt.com";
const declared = (change: Partial<ProviderLimitResetCall> = {}): ProviderLimitResetCall => ({
  method: "GET",
  url: `${ORIGIN}/declared`,
  headers: () => ({ "User-Agent": "declared" }),
  ...change,
});

function send(call: ProviderLimitResetCall, extra: { body?: Record<string, unknown> } = {}) {
  const fetchFn = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json({}));
  const sent = requestCliProxyManagement({
    root: new URL("http://127.0.0.1:8317"),
    route: "vendorLimitReset",
    managementKey: "test-management-key", // secret-scan-ok: inert fixture
    fetchFn: fetchFn as unknown as typeof fetch,
    signal: new AbortController().signal,
    limitReset: { vendor: "codex", provider: "example", authIndex: "idx-1", call, ids: { resetId: "r_1" } },
    ...extra,
  });
  return { sent, fetchFn };
}

afterEach(() => clearProviderLimitResetsForTests());

describe("a limit reset request through the router's relay", () => {
  it("is what the provider's plugin declared, plus the account's handle and the router's own token marker", async () => {
    const call = declared();
    registerProviderLimitResets("example", { calls: [call] });
    const { sent, fetchFn } = send(call);
    await sent;
    expect(JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body))).toEqual({
      auth_index: "idx-1",
      method: "GET",
      url: `${ORIGIN}/declared`,
      header: { "User-Agent": "declared", Authorization: expect.stringContaining("$TOKEN$") },
    });
  });

  it("carries the declared body, and nothing the relay could take for more", async () => {
    const call = declared({ method: "POST", body: { reset: "{resetId}" } });
    registerProviderLimitResets("example", { calls: [call] });
    const { sent, fetchFn } = send(call);
    await sent;
    const relayed = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(Object.keys(relayed).toSorted()).toEqual(["auth_index", "data", "header", "method", "url"]);
    expect(relayed.data).toBe(JSON.stringify({ reset: "r_1" }));
  });

  it.each([
    ["on another host", declared({ url: "https://example.test/x" })],
    ["over plain http", declared({ url: "http://chatgpt.com/declared" })],
    ["with a sign-in of its own", declared({ headers: () => ({ authorization: "Bearer x" }) })],
    ["with the token marker in a header", declared({ headers: () => ({ "X-Copy": "$TOKEN$" }) })],
  ])("is never sent %s", async (_name, call) => {
    registerProviderLimitResets("example", { calls: [call] });
    const { sent, fetchFn } = send(call);
    await expect(sent).rejects.toThrow(/not allowed/u);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is never sent undeclared, or with a body from its caller", async () => {
    const undeclared = send(declared());
    await expect(undeclared.sent).rejects.toThrow(/not declared/u);
    const call = declared();
    registerProviderLimitResets("example", { calls: [call] });
    const withBody = send(call, { body: { auth_index: "idx-1", method: "POST", url: `${ORIGIN}/other` } });
    await expect(withBody.sent).rejects.toThrow(/its own route/u);
    expect(undeclared.fetchFn).not.toHaveBeenCalled();
    expect(withBody.fetchFn).not.toHaveBeenCalled();
  });
});
