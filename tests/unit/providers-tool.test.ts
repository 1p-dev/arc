import { beforeEach, describe, expect, it, vi } from "vitest";

// Capture every gateway RPC the tool issues, with canned responses.
const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: async (fn: (c: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.discover")
          return { result: { reachable: true, status: 200, models: ["glm-4.5", "glm-5"] } };
        if (method === "providers.list") return { providers: [{ id: "anthropic" }] };
        if (method === "providers.available")
          return {
            providers: [
              { id: "anthropic", label: "Anthropic", authKinds: ["api_key"], connectableByAgent: true },
              {
                id: "claude-code",
                label: "Claude Subscription",
                authKinds: ["oauth"],
                connectableByAgent: false,
              },
              { id: "custom", label: "Custom", authKinds: ["api_key"], connectableByAgent: true, custom: true },
            ],
          };
        if (method === "providers.connect") {
          const provider = (params.provider as Record<string, unknown>) ?? {};
          const label =
            typeof params.profileLabel === "string" ? params.profileLabel : "default";
          return { ok: true, profileId: `${String(provider.id)}:${label}` };
        }
        return {};
      },
    }),
}));

vi.mock("../../plugin/src/vault.js", () => ({
  vaultResolve: (token: string) => (token === "vault:good" ? "sk-resolved-123" : null),
}));

import { createProvidersTool } from "../../plugin/src/tools/providers.js";

type Result = Record<string, unknown>;
// Invoke through the REAL runtime call shape: execute(toolCallId, params, ...).
// (A single-arg call would mask the positional-signature bug this guards against.)
const run = (input: Record<string, unknown>): Promise<Result> =>
  (createProvidersTool().execute as (id: string, p: Record<string, unknown>) => Promise<Result>)(
    "call_test",
    input,
  );

describe("providers tool", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("discover routes to providers.discover and returns models, NOT the provider list", async () => {
    const res = await run({
      action: "discover",
      baseUrl: "https://api.example.com",
      apiKey: "vault:good",
      apiType: "openai",
    });
    expect(res.status).toBe("ok");
    expect(res.models).toEqual(["glm-4.5", "glm-5"]);
    expect(res.providers).toBeUndefined();
    const disc = requests.find((r) => r.method === "providers.discover");
    expect(disc, "must call providers.discover").toBeTruthy();
    // vault ref resolved before the call
    expect(disc?.params.apiKey).toBe("sk-resolved-123");
  });

  it("available routes to providers.available and returns the catalogue", async () => {
    const res = await run({ action: "available" });
    expect(res.status).toBe("ok");
    expect(Array.isArray(res.providers)).toBe(true);
    expect((res.providers as Array<{ id: string }>).some((p) => p.id === "anthropic")).toBe(true);
    expect(requests.find((r) => r.method === "providers.available")).toBeTruthy();
  });

  it("connects a KNOWN provider by id under the canonical id + account label", async () => {
    const res = await run({ action: "connect", provider: "anthropic", apiKey: "vault:good", label: "work" });
    expect(res.status).toBe("ok");
    const conn = requests.find((r) => r.method === "providers.connect");
    // canonical id (not a slug), resolved key, and the account label for multi-instance
    expect((conn?.params.provider as Record<string, unknown>)?.id).toBe("anthropic");
    expect(conn?.params.apiKey).toBe("sk-resolved-123");
    expect(conn?.params.profileLabel).toBe("work");
    expect(res.profile).toBe("anthropic:work");
  });

  it("refuses to connect an OAuth-only provider and points to the UI", async () => {
    const res = await run({ action: "connect", provider: "claude-code", apiKey: "vault:good" });
    expect(res.status).toBe("error");
    expect(res.error).toBe("oauth_required");
    // never calls connect for an oauth provider
    expect(requests.find((r) => r.method === "providers.connect")).toBeUndefined();
  });

  it("resolves a vault ref on connect and saves with discovery:true", async () => {
    const res = await run({
      action: "connect",
      name: "z.ai",
      baseUrl: "https://api.z.ai/api/paas/v4",
      apiKey: "vault:good",
      apiType: "openai",
    });
    expect(res.status).toBe("ok");
    const conn = requests.find((r) => r.method === "providers.connect");
    expect(conn?.params.apiKey).toBe("sk-resolved-123");
    expect((conn?.params.provider as Record<string, unknown>)?.discovery).toBe(true);
  });

  it("errors clearly (no fallback) when a vault ref can't be resolved", async () => {
    const res = await run({ action: "discover", baseUrl: "https://x", apiKey: "vault:missing" });
    expect(res.status).toBe("error");
    expect(res.error).toBe("key_unresolved");
  });

  it("a raw key passes through unchanged", async () => {
    await run({ action: "discover", baseUrl: "https://x", apiKey: "sk-raw-key" });
    expect(requests.find((r) => r.method === "providers.discover")?.params.apiKey).toBe("sk-raw-key");
  });

  // The URL the tool sends to discover/connect. z.ai's base already carries its API
  // version (/api/paas/v4), so blindly appending /v1 yields /api/paas/v4/v1 -> 404.
  it("does not corrupt a base URL that already has an API version path (z.ai)", async () => {
    await run({
      action: "discover",
      baseUrl: "https://api.z.ai/api/paas/v4",
      apiKey: "sk-raw",
      apiType: "openai",
    });
    const base = (
      requests.find((r) => r.method === "providers.discover")?.params.provider as Record<
        string,
        unknown
      >
    )?.baseUrl;
    expect(base).toBe("https://api.z.ai/api/paas/v4");
  });

  it("disconnect removes a connected provider via providers.delete (not by editing files)", async () => {
    const res = await run({ action: "disconnect", provider: "anthropic" });
    expect(res.status).toBe("ok");
    expect(res.id).toBe("anthropic");
    const del = requests.find((r) => r.method === "providers.delete");
    expect(del, "must call providers.delete").toBeTruthy();
    expect(del?.params.id).toBe("anthropic");
  });

  it("disconnect errors (and never deletes) when the id isn't connected", async () => {
    const res = await run({ action: "disconnect", provider: "ghost-id" });
    expect(res.status).toBe("error");
    expect(res.error).toBe("not_found");
    expect(requests.find((r) => r.method === "providers.delete")).toBeUndefined();
  });
});
