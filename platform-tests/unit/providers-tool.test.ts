import { beforeEach, describe, expect, it, vi } from "vitest";

// Capture every runtime RPC the tool issues, with canned responses.
const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

/**
 * The tool moved to the runtime in chunk 11 and imports the loopback client
 * DIRECTLY, so a mock of `player-one/plugin-sdk/player-one-gateway` would be INERT here --
 * the suite would pass while every call opened a real connection. The mock
 * follows the import.
 *
 * Enumerated rather than spread over `importOriginal`: the real client's graph
 * reaches the session tools and fails at import inside a unit suite.
 */
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: async (fn: (c: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.discover")
          return { result: { reachable: true, status: 200, models: ["glm-4.5", "glm-5"] } };
        if (method === "providers.list") return { providers: [{ id: "anthropic" }] };
        if (method === "providers.testAccount")
          return {
            result: {
              ok: true,
              provider: params.provider,
              account: params.account ?? "brave:default",
              via: "own",
              method: "Ran a 1-result Brave search",
              detail: "1 result",
              latencyMs: 412,
            },
          };
        if (method === "onboard.status")
          return {
            providers: [
              { id: "anthropic:default", provider: "anthropic" },
              {
                id: "anthropic:work",
                provider: "anthropic",
                disabled: { until: null, setAt: 1_787_200_000_000, note: "on holiday" },
              },
            ],
            accountOrder: { anthropic: ["anthropic:default", "anthropic:work"] },
          };
        if (method === "routing.get")
          return {
            unavailable: [
              {
                modelKey: "example-provider/glm-5",
                reason: "operator_ignored",
              },
            ],
          };
        if (method === "providers.available")
          return {
            providers: [
              { id: "anthropic", label: "Anthropic", authKinds: ["api_key"], connectableByAgent: true },
              { id: "fal", label: "fal", authKinds: ["api_key"], connectableByAgent: true },
              { id: "vllm", label: "vLLM", authKinds: ["api_key"], connectableByAgent: true },
              {
                id: "cliproxy",
                label: "CLIProxyAPI",
                authKinds: ["api_key"],
                connectableByAgent: true,
                card: {
                  auth: "api_key",
                  description: "Connect your own CLIProxyAPI router with its address and client key",
                  keyPlaceholder: "CLIProxyAPI client key",
                  baseUrlField: {
                    label: "Router address",
                    placeholder: "https://router.example.com",
                  },
                },
              },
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
          const label = typeof params.profileLabel === "string" ? params.profileLabel : "default";
          return { ok: true, profileId: `${String(provider.id)}:${label}` };
        }
        return {};
      },
    }),
}));

import { createProvidersTool } from "../../runtime/src/agents/tools/providers.js";

type Result = Record<string, unknown>;
// Invoke through the REAL runtime call shape: execute(toolCallId, params, ...).
// (A single-arg call would mask the positional-signature bug this guards against.)
const run = (input: Record<string, unknown>): Promise<Result> =>
  (createProvidersTool().execute as (id: string, p: Record<string, unknown>) => Promise<Result>)("call_test", input);

const capturedRef = { source: "vault", provider: "player-one", id: "captured-item-1" } as const;

describe("providers tool", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("discover routes to providers.discover and returns models, NOT the provider list", async () => {
    const res = await run({
      action: "discover",
      name: "Example provider",
      baseUrl: "https://api.example.com",
      credentialRef: capturedRef,
      apiType: "openai",
    });
    expect(res.status).toBe("ok");
    expect(res.models).toEqual(["glm-4.5", "glm-5"]);
    expect(res.unavailableModels).toEqual([
      {
        modelKey: "example-provider/glm-5",
        reason: "operator_ignored",
      },
    ]);
    expect(res.providers).toBeUndefined();
    const disc = requests.find((r) => r.method === "providers.discover");
    expect(disc, "must call providers.discover").toBeTruthy();
    expect(disc?.params.credentialRef).toEqual(capturedRef);
    expect(disc?.params).not.toHaveProperty("apiKey");
  });

  it("includes automatic-routing model skips in the provider overview", async () => {
    const res = await run({ action: "list" });

    expect(res.status).toBe("ok");
    expect(res.unavailableModels).toEqual([
      {
        modelKey: "example-provider/glm-5",
        reason: "operator_ignored",
      },
    ]);
  });

  it("available routes to providers.available and returns the catalogue", async () => {
    const res = await run({ action: "available" });
    expect(res.status).toBe("ok");
    expect(Array.isArray(res.providers)).toBe(true);
    expect((res.providers as Array<{ id: string }>).some((p) => p.id === "anthropic")).toBe(true);
    expect(requests.find((r) => r.method === "providers.available")).toBeTruthy();
  });

  it("connects a KNOWN provider by id under the canonical id + account label", async () => {
    const res = await run({
      action: "connect",
      provider: "anthropic",
      credentialRef: capturedRef,
      label: "work",
    });
    expect(res.status).toBe("ok");
    const conn = requests.find((r) => r.method === "providers.connect");
    // Canonical ID, untouched native ref, and account label for multi-instance.
    expect((conn?.params.provider as Record<string, unknown>)?.id).toBe("anthropic");
    expect(conn?.params.credentialRef).toEqual(capturedRef);
    expect(conn?.params).not.toHaveProperty("apiKey");
    expect(conn?.params.profileLabel).toBe("work");
    expect(res.profile).toBe("anthropic:work");
  });

  it("refuses to connect an OAuth-only provider and points to the UI", async () => {
    const res = await run({
      action: "connect",
      provider: "claude-code",
      credentialRef: capturedRef,
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("oauth_required");
    // never calls connect for an oauth provider
    expect(requests.find((r) => r.method === "providers.connect")).toBeUndefined();
  });

  it("links a native ref for a custom provider and saves with discovery:true", async () => {
    const res = await run({
      action: "connect",
      name: "z.ai",
      baseUrl: "https://api.z.ai/api/paas/v4",
      credentialRef: capturedRef,
      apiType: "openai",
    });
    expect(res.status).toBe("ok");
    const conn = requests.find((r) => r.method === "providers.connect");
    expect(conn?.params.credentialRef).toEqual(capturedRef);
    expect(conn?.params).not.toHaveProperty("apiKey");
    expect((conn?.params.provider as Record<string, unknown>)?.discovery).toBe(true);
  });

  it("rejects a legacy vault token without calling the gateway", async () => {
    const res = await run({
      action: "discover",
      baseUrl: "https://x",
      credentialRef: "vault:missing",
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("invalid_credential_ref");
    expect(requests).toHaveLength(0);
  });

  it("rejects a raw key without calling the gateway", async () => {
    const res = await run({ action: "discover", baseUrl: "https://x", apiKey: "sk-raw-key" });
    expect(res.status).toBe("error");
    expect(res.error).toBe("raw_credential_rejected");
    expect(requests).toHaveLength(0);
  });

  it("rejects raw credential fields before non-credential actions", async () => {
    const res = await run({ action: "list", token: "vault:legacy-token" });
    expect(res.status).toBe("error");
    expect(res.error).toBe("raw_credential_rejected");
    expect(requests).toHaveLength(0);
  });

  // The gateway lets a fresh form-card capture go to a custom endpoint only
  // for the agent that asked for it (vault/provider-credential-destination.ts),
  // so each link names the asking agent, from the tool's context, never a param.
  it("names the asking agent on every link, from its context and not from params", async () => {
    const asMain = (input: Record<string, unknown>) =>
      (createProvidersTool({ agentId: "main" }).execute as (id: string, p: Record<string, unknown>) => Promise<Result>)(
        "call_test",
        input,
      );
    await asMain({ action: "connect", provider: "fal", credentialRef: capturedRef, requestedBy: "someone-else" });
    await asMain({ action: "connect", name: "My proxy", baseUrl: "https://llm.internal", credentialRef: capturedRef });
    await asMain({ action: "discover", name: "My proxy", baseUrl: "https://llm.internal", credentialRef: capturedRef });
    const linked = requests.filter((r) => r.method === "providers.connect" || r.method === "providers.discover");
    expect(linked).toHaveLength(3);
    for (const request of linked) {
      expect(request.params.requestedBy).toBe("main");
    }
    requests.length = 0;
    await run({ action: "connect", provider: "fal", credentialRef: capturedRef });
    expect(requests.find((r) => r.method === "providers.connect")?.params).not.toHaveProperty("requestedBy");
  });

  it("links an image-provider credential without exposing plaintext", async () => {
    const res = await run({ action: "connect", provider: "fal", credentialRef: capturedRef });
    expect(res.status).toBe("ok");
    const conn = requests.find((request) => request.method === "providers.connect");
    expect((conn?.params.provider as Record<string, unknown>)?.id).toBe("fal");
    expect(conn?.params.credentialRef).toEqual(capturedRef);
    expect(JSON.stringify(conn?.params)).not.toMatch(/apiKey|vault:|sk-/);
  });

  // The URL the tool sends to discover/connect. z.ai's base already carries its API
  // version (/api/paas/v4), so blindly appending /v1 yields /api/paas/v4/v1 -> 404.
  it("does not corrupt a base URL that already has an API version path (z.ai)", async () => {
    await run({
      action: "discover",
      name: "z.ai",
      baseUrl: "https://api.z.ai/api/paas/v4",
      credentialRef: capturedRef,
      apiType: "openai",
    });
    const base = (requests.find((r) => r.method === "providers.discover")?.params.provider as Record<string, unknown>)
      ?.baseUrl;
    expect(base).toBe("https://api.z.ai/api/paas/v4");
  });

  // The read half of the account on/off control. The state already reaches the
  // tool -- onboard.status carries `disabled` per account and `list` returns
  // those rows -- but nothing NAMED it, so an agent asked "is the work account
  // on?" had no idea the field existed and would answer from the account list
  // as though every account were live. Turning one off stays the operator's,
  // in the UI; seeing that it is off is the agent's job.
  it("list surfaces a switched-off account so the agent can see it, and names the field", async () => {
    const res = await run({ action: "list" });
    expect(res.status).toBe("ok");
    const accounts = res.accounts as Array<{ id: string; disabled?: { until: number | null } }>;
    const off = accounts.find((a) => a.id === "anthropic:work");
    expect(off?.disabled).toMatchObject({ until: null });
    // Discoverability is the whole fix: an undocumented field is an invisible one.
    expect(String(res.note ?? "")).toContain("disabled");
  });

  // No-false-claims ({a21}'s precedent, operator ruling "readonly agents yes"):
  // the tool description must state that it cannot switch an account on or
  // off, so the assistant never offers a capability it does not have. If a
  // write action is ever added, this test is the deliberate stop sign.
  it("says plainly that it cannot switch an account on or off", () => {
    const description = String((createProvidersTool() as unknown as { description: string }).description);
    expect(description).toMatch(/CANNOT change it/);
    expect(description).toContain("Admin → Accounts & Pools");
    const actions = (
      createProvidersTool() as unknown as {
        parameters: { properties: { action: { enum: string[] } } };
      }
    ).parameters.properties.action.enum;
    expect(actions).not.toContain("disable_account");
    expect(actions).not.toContain("enable_account");
  });

  // Canon sweep defect 3 (PLAN.md §8): a cooldown lift aimed at ONE account
  // must clear only that account. The runtime RPC already distinguishes
  // profileId (one account) from provider (every account of that provider);
  // the tool only exposed `provider`, so an agent lifting one account either
  // wiped its siblings' backoff state or, passing the profileId it read from
  // action=cooldowns into `provider`, silently cleared nothing.
  it("clear_cooldown with profileId clears exactly that account", async () => {
    const res = await run({ action: "clear_cooldown", profileId: "openai-codex:abc-123" });
    expect(res.status).toBe("ok");
    const clear = requests.find((r) => r.method === "cooldowns.clear");
    expect(clear, "must call cooldowns.clear").toBeTruthy();
    expect(clear?.params.profileId).toBe("openai-codex:abc-123");
    expect(clear?.params).not.toHaveProperty("provider");
  });

  it("clear_cooldown refuses a profileId-shaped value passed as provider", async () => {
    // "openai-codex:abc" can never match a provider id in the runtime's
    // clear-by-provider branch; it would clear nothing while reporting ok.
    const res = await run({ action: "clear_cooldown", provider: "openai-codex:abc-123" });
    expect(res.status).toBe("error");
    expect(requests.find((r) => r.method === "cooldowns.clear")).toBeUndefined();
  });

  it("clear_cooldown by provider still lifts provider-wide, explicitly", async () => {
    const res = await run({ action: "clear_cooldown", provider: "openai-codex" });
    expect(res.status).toBe("ok");
    const clear = requests.find((r) => r.method === "cooldowns.clear");
    expect(clear?.params.provider).toBe("openai-codex");
    expect(String(res.note ?? "")).toContain("EVERY account");
  });

  // The Accounts page's Test, for an agent: the same call, so the heal and shakedown skills read the same answer.
  it("test runs the provider's own test of one account through providers.testAccount", async () => {
    const res = await run({ action: "test", profileId: "brave:default" });
    expect(res.status).toBe("ok");
    const call = requests.find((r) => r.method === "providers.testAccount");
    expect(call?.params).toEqual({ provider: "brave", account: "brave:default" });
    expect(res.result).toMatchObject({ ok: true, method: "Ran a 1-result Brave search", detail: "1 result" });
  });

  it("test with only a provider tests the account that would serve it", async () => {
    const res = await run({ action: "test", provider: "brave" });
    expect(res.status).toBe("ok");
    expect(requests.find((r) => r.method === "providers.testAccount")?.params).toEqual({ provider: "brave" });
  });

  it("test needs an account or a provider", async () => {
    const res = await run({ action: "test" });
    expect(res.status).toBe("error");
    expect(requests.find((r) => r.method === "providers.testAccount")).toBeUndefined();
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

  it("forwards a normalized baseUrl for cliproxy (a user-address provider) and refuses baseUrl for other providers", async () => {
    const okRes = await run({
      action: "connect",
      provider: "cliproxy",
      baseUrl: "https://router.example.com",
      label: "my-router",
      credentialRef: capturedRef,
    });
    expect(okRes.status).toBe("ok");
    expect(okRes.baseUrl).toBe("https://router.example.com/v1");
    const conn = requests.find((r) => r.method === "providers.connect");
    expect(conn?.params.provider).toEqual({
      id: "cliproxy",
      type: "cliproxy",
      baseUrl: "https://router.example.com/v1",
      api: "openai-completions",
      discovery: true,
    });
    expect(conn?.params.profileLabel).toBe("my-router");

    // Providers whose plugin does not declare a user-set address must refuse caller-supplied baseUrl.
    for (const provider of ["anthropic", "vllm"]) {
      requests.length = 0;
      const refused = await run({
        action: "connect",
        provider,
        baseUrl: "https://evil.example",
        credentialRef: capturedRef,
      });
      expect(refused.status, provider).toBe("error");
      expect(refused.error, provider).toBe("invalid_params");
      expect(
        requests.find((r) => r.method === "providers.connect"),
        provider,
      ).toBeUndefined();
    }

    // Invalid cliproxy URLs (non-http(s) or embedded credentials) fail closed before calling the gateway.
    for (const badUrl of [
      "ftp://router.example.com",
      "https://user:pass@router.example.com", // secret-scan-ok: hostile URL fixture
    ]) {
      requests.length = 0;
      const refused = await run({
        action: "connect",
        provider: "cliproxy",
        baseUrl: badUrl,
        credentialRef: capturedRef,
      });
      expect(refused.status, badUrl).toBe("error");
      expect(refused.error, badUrl).toBe("invalid_params");
      expect(
        requests.find((r) => r.method === "providers.connect"),
        badUrl,
      ).toBeUndefined();
    }
  });

  it("discover forwards params.provider and normalizes cliproxy URLs so provenance matches connect", async () => {
    const res = await run({
      action: "discover",
      provider: "cliproxy",
      baseUrl: "https://router.example.com",
      credentialRef: capturedRef,
    });
    expect(res.status).toBe("ok");
    const disc = requests.find((r) => r.method === "providers.discover");
    expect(disc?.params.provider).toEqual({
      id: "cliproxy",
      type: "cliproxy",
      api: "openai-completions",
      baseUrl: "https://router.example.com/v1",
    });
  });

  it("discover refuses credentialRef without provider or name instead of falling back to discover-probe", async () => {
    const res = await run({
      action: "discover",
      baseUrl: "https://router.example.com",
      credentialRef: capturedRef,
    });
    expect(res.status).toBe("error");
    expect(res.error).toBe("invalid_params");
    expect(requests.find((r) => r.method === "providers.discover")).toBeUndefined();
  });
});
