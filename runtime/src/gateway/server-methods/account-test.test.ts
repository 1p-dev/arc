import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ProviderAccountTest } from "../../agents/providers/account-test/contract.js";
import { clearRouterManagementViews, setRouterManagementView } from "../../agents/providers/router-management-view.js";
import { accountTestHandlers } from "./account-test.js";

const mocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntime: vi.fn<() => AuthProfileStore>(),
  findProviderOwnTest: vi.fn<(provider: string) => ProviderAccountTest | undefined>(),
  resolveAccountConnection: vi.fn(),
  providerAccessStatus: vi.fn(),
  testMemoryAccount: vi.fn(),
  probeProviderAccount: vi.fn(),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: mocks.loadAuthProfileStoreForRuntime,
}));
vi.mock("../../agents/providers/account-test/own-tests.js", () => ({
  findProviderOwnTest: mocks.findProviderOwnTest,
}));
vi.mock("../../agents/providers/provider-access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/provider-access.js")>()),
  resolveAccountConnection: mocks.resolveAccountConnection,
  providerAccessStatus: mocks.providerAccessStatus,
}));
vi.mock("../../memory-providers/accounts/test.js", () => ({ testMemoryAccount: mocks.testMemoryAccount }));
vi.mock("../../agents/providers/account-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/account-probe.js")>()),
  probeProviderAccount: mocks.probeProviderAccount,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

// Inert fixture values, never real keys.
const BRAVE_KEY = "fixture-brave-account-key"; // secret-scan-ok: inert fixture
const OPENAI_KEY = "fixture-openai-account-key-0001"; // secret-scan-ok: inert fixture

function store(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "brave:default": { type: "api_key", provider: "brave", key: "fixture" },
      "openai:default": { type: "api_key", provider: "openai", key: OPENAI_KEY },
      "anthropic:sub": {
        type: "oauth",
        provider: "anthropic",
        access: "fixture-access", // secret-scan-ok: inert fixture
        refresh: "fixture-refresh", // secret-scan-ok: inert fixture
        expires: Date.now() + 3_600_000,
      },
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "fixture-router-key" },
      "cliproxy:a1": {
        type: "api_key",
        provider: "cliproxy",
        key: "fixture-router-key",
        metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a1" },
      },
      "cliproxy:a2": {
        type: "api_key",
        provider: "cliproxy",
        key: "fixture-router-key",
        metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a2" },
      },
      "cliproxy:a6": {
        type: "api_key",
        provider: "cliproxy",
        key: "fixture-router-key",
        metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a6" },
      },
      "cliproxy:a9": {
        type: "api_key",
        provider: "cliproxy",
        key: "fixture-router-key",
        metadata: { routerDerivedFrom: "cliproxy:default", routerPrefix: "a9" },
      },
    },
  };
}

type Reply = { ok: boolean; payload?: { result?: Record<string, unknown> }; error?: { message?: string } };

async function invoke(params: Record<string, unknown>, catalog: unknown[] = []): Promise<Reply> {
  let reply: Reply | undefined;
  await accountTestHandlers["providers.testAccount"]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      reply = { ok, payload, error } as Reply;
    },
    context: { loadGatewayModelCatalog: async () => catalog },
  } as never);
  if (!reply) {
    throw new Error("handler did not respond");
  }
  return reply;
}

afterEach(() => {
  clearRouterManagementViews();
});

beforeEach(() => {
  vi.clearAllMocks();
  clearRouterManagementViews();
  mocks.providerAccessStatus.mockReturnValue({ ok: false, provider: "brave", reason: "not-connected" });
  mocks.loadAuthProfileStoreForRuntime.mockReturnValue(store());
  mocks.resolveAccountConnection.mockResolvedValue({
    ok: true,
    provider: "brave",
    profileId: "brave:default",
    apiKey: BRAVE_KEY,
    baseUrl: "https://api.search.brave.com/res/v1",
  });
});

describe("providers.testAccount", () => {
  it("runs Brave's own test on the Brave account, where the old Test found no models", async () => {
    mocks.findProviderOwnTest.mockReturnValue(async (ctx) => ({
      ok: true,
      method: "Ran a 1-result Brave search",
      detail: ctx.connection.apiKey === BRAVE_KEY ? "1 result" : "the wrong key",
    }));
    const reply = await invoke({ provider: "brave", account: "brave:default" });
    expect(reply.ok).toBe(true);
    expect(mocks.resolveAccountConnection).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "brave", profileId: "brave:default" }),
    );
    expect(reply.payload?.result).toMatchObject({
      ok: true,
      provider: "brave",
      account: "brave:default",
      via: "own",
      method: "Ran a 1-result Brave search",
      detail: "1 result",
    });
  });

  it("strikes the key out when Brave's answer echoes it", async () => {
    mocks.findProviderOwnTest.mockReturnValue(async (ctx) => ({
      ok: false,
      method: "Ran a 1-result Brave search",
      reason: "auth",
      message: `HTTP 422: token ${ctx.connection.apiKey} is invalid, see https://api.search.brave.com/x?token=${ctx.connection.apiKey}`,
    }));
    const reply = await invoke({ provider: "brave", account: "brave:default" });
    expect(reply.payload?.result).toMatchObject({ ok: false, reason: "auth" });
    expect(JSON.stringify(reply)).not.toContain(BRAVE_KEY);
  });

  it("strikes the account's own key out of a failed chat test's words", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "openai",
      model: "openai/gpt-cheap",
      profileId: "openai:default",
      status: "auth",
      reason: "auth",
      error: `401 Incorrect API key provided: ${OPENAI_KEY}`,
      latencyMs: 12,
    });
    const reply = await invoke({ provider: "openai", account: "openai:default" }, [
      { provider: "openai", id: "gpt-cheap", name: "GPT Cheap", cost: { input: 0.1, output: 0.2 } },
    ]);
    expect(reply.payload?.result).toMatchObject({ ok: false, via: "chat", reason: "auth" });
    expect(JSON.stringify(reply)).not.toContain(OPENAI_KEY);
  });

  it("refuses a provider or an account id that is not an id, before reading anything", async () => {
    for (const params of [
      { provider: "brave\nevt=forged", account: "brave:default" },
      { provider: "brave", account: "brave:default\nevt=forged" },
      { provider: "../brave" },
    ]) {
      const reply = await invoke(params);
      expect(reply.ok).toBe(false);
    }
    expect(mocks.loadAuthProfileStoreForRuntime).not.toHaveBeenCalled();
  });

  it("tests the account that would serve when the caller names only the provider (a Web Search row)", async () => {
    mocks.providerAccessStatus.mockReturnValue({ ok: true, provider: "brave", profileId: "brave:default" });
    mocks.findProviderOwnTest.mockReturnValue(async () => ({ ok: true, method: "Ran a 1-result Brave search" }));
    const reply = await invoke({ provider: "brave" });
    expect(mocks.providerAccessStatus).toHaveBeenCalledWith(expect.objectContaining({ provider: "brave" }));
    expect(mocks.resolveAccountConnection).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "brave", profileId: "brave:default" }),
    );
    expect(reply.payload?.result).toMatchObject({ ok: true, account: "brave:default", via: "own" });
  });

  it("pins to the provider's stored account when the seam would hand none out (a sign-in only)", async () => {
    mocks.providerAccessStatus.mockReturnValue({ ok: false, provider: "anthropic", reason: "needs-api-key" });
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "anthropic",
      model: "anthropic/claude-cheap",
      profileId: "anthropic:sub",
      status: "ok",
      latencyMs: 9,
    });
    const reply = await invoke({ provider: "anthropic" }, [
      { provider: "anthropic", id: "claude-cheap", name: "Claude Cheap", cost: { input: 0.1, output: 0.2 } },
    ]);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(expect.objectContaining({ profileId: "anthropic:sub" }));
    expect(reply.payload?.result).toMatchObject({ ok: true, via: "chat", account: "anthropic:sub" });
  });

  it("refuses an account of another provider, so one provider's test never reads another's key", async () => {
    const reply = await invoke({ provider: "brave", account: "openai:default" });
    expect(reply.ok).toBe(false);
    expect(reply.error?.message).toMatch(/does not belong to provider/);
    expect(mocks.resolveAccountConnection).not.toHaveBeenCalled();
    expect(mocks.findProviderOwnTest).not.toHaveBeenCalled();
  });

  it("needs a provider", async () => {
    const reply = await invoke({ account: "brave:default" });
    expect(reply.ok).toBe(false);
  });

  it("talks to the provider's cheapest chat row when it has one", async () => {
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "openai",
      model: "openai/gpt-cheap",
      profileId: "openai:default",
      status: "ok",
      latencyMs: 12,
    });
    const reply = await invoke({ provider: "openai", account: "openai:default" }, [
      { provider: "openai", id: "gpt-cheap", name: "GPT Cheap", cost: { input: 0.1, output: 0.2 } },
      { provider: "openai", id: "gpt-dear", name: "GPT Dear", cost: { input: 5, output: 15 } },
    ]);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", model: "gpt-cheap", profileId: "openai:default" }),
    );
    expect(reply.payload?.result).toMatchObject({
      ok: true,
      via: "chat",
      method: "Sent a one-line chat to openai/gpt-cheap",
    });
    expect(mocks.findProviderOwnTest).not.toHaveBeenCalled();
  });

  it("tests a memory account by its memory provider's own check", async () => {
    mocks.testMemoryAccount.mockResolvedValue({
      ok: true,
      provider: "fold-cloud",
      account: "fold-cloud:1",
      via: "own",
      method: "Listed the spaces its token can reach",
      detail: "2 spaces",
      latencyMs: 40,
    });
    const reply = await invoke({ provider: "fold-cloud", account: "fold-cloud:1" });
    expect(mocks.testMemoryAccount).toHaveBeenCalledWith({ provider: "fold-cloud", id: "fold-cloud:1" });
    expect(reply.payload?.result).toMatchObject({ ok: true, detail: "2 spaces" });
    expect(mocks.loadAuthProfileStoreForRuntime).not.toHaveBeenCalled();
  });

  describe("derived router accounts", () => {
    const ROUTER_CATALOG = [
      { provider: "cliproxy", id: "claude-haiku-4-5", name: "Claude Haiku", cost: { input: 0.25, output: 1.25 } },
      { provider: "cliproxy", id: "claude-sonnet-4-5", name: "Claude Sonnet", cost: { input: 3, output: 15 } },
      { provider: "cliproxy", id: "gpt-5.4-mini", name: "GPT 5.4 Mini", cost: { input: 0.5, output: 2 } },
      { provider: "cliproxy", id: "gpt-5.4", name: "GPT 5.4", cost: { input: 2.5, output: 10 } },
    ];

    function seedRouterView() {
      setRouterManagementView("cliproxy", {
        observedAt: 1,
        accounts: [
          {
            ref: "ref-a1",
            type: "claude",
            signIn: true,
            label: "claude-a1",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a1",
            models: [{ id: "claude-haiku-4-5" }, { id: "a1/claude-haiku-4-5" }, { id: "claude-sonnet-4-5" }],
          },
          {
            ref: "ref-a6",
            type: "codex",
            signIn: true,
            label: "codex-a6",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a6",
            models: [{ id: "gpt-5.4" }, { id: "gpt-5.4-mini" }, { id: "a6/gpt-5.4-mini" }],
          },
          {
            ref: "ref-a9",
            type: "claude",
            signIn: true,
            label: "empty-a9",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a9",
            models: [],
          },
        ],
      });
    }

    it("picks the cheapest of the derived account's own models, not the router's globally cheapest model", async () => {
      seedRouterView();
      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "a6/gpt-5.4-mini",
        profileId: "cliproxy:a6",
        status: "ok",
        latencyMs: 14,
      });

      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:a6" }, ROUTER_CATALOG);
      expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "cliproxy",
          model: "gpt-5.4-mini",
          profileId: "cliproxy:a6",
        }),
      );
      expect(reply.payload?.result).toMatchObject({
        ok: true,
        account: "cliproxy:a6",
        via: "chat",
        model: "a6/gpt-5.4-mini",
        method: "Sent a one-line chat to a6/gpt-5.4-mini",
      });
    });

    it("fails without falling back to the router pool when the derived account lists no models", async () => {
      seedRouterView();
      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:a9" }, ROUTER_CATALOG);
      expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
      expect(reply.ok).toBe(true);
      expect(reply.payload?.result).toMatchObject({
        ok: false,
        provider: "cliproxy",
        account: "cliproxy:a9",
        via: "chat",
        reason: "unavailable",
        message: "This account lists no models on the router.",
      });
    });

    it("keeps the pool's globally cheapest model for the router's own pooled row", async () => {
      seedRouterView();
      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "cliproxy/claude-haiku-4-5",
        profileId: "cliproxy:default",
        status: "ok",
        latencyMs: 11,
      });

      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:default" }, ROUTER_CATALOG);
      expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "cliproxy",
          model: "claude-haiku-4-5",
          profileId: "cliproxy:default",
        }),
      );
      expect(reply.payload?.result).toMatchObject({
        ok: true,
        account: "cliproxy:default",
        via: "chat",
        model: "cliproxy/claude-haiku-4-5",
      });
    });

    it("picks the cheapest current curated Claude model (claude-haiku-5-5), never retired unmapped claude-3-5-haiku-20241022", async () => {
      // A sample CLIProxyAPI Claude model list: all router rows carry costUnknown: true,
      // legacy retired rows are unmapped with reasoning: false, and current curated rows carry canonicalRef + reasoning: true.
      const sampleRouterCatalog = [
        {
          provider: "cliproxy",
          id: "claude-3-5-haiku-20241022",
          name: "claude-3-5-haiku-20241022",
          reasoning: false,
          costUnknown: true,
        },
        {
          provider: "cliproxy",
          id: "claude-3-7-sonnet-20250219",
          name: "Claude 3.7 Sonnet",
          reasoning: false,
          costUnknown: true,
        },
        {
          provider: "cliproxy",
          id: "claude-haiku-4-5-20251001",
          name: "Claude 4.5 Haiku",
          reasoning: false,
          costUnknown: true,
        },
        {
          provider: "cliproxy",
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-opus-5-5",
          capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        },
        {
          provider: "cliproxy",
          id: "claude-sonnet-5-5",
          name: "Claude Sonnet 5.5",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-sonnet-5-5",
          capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        },
        {
          provider: "cliproxy",
          id: "claude-haiku-5-5",
          name: "Claude Haiku 5.5",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-haiku-5-5",
          capabilities: { agentic: "native", reasoning: "limited", chat: "native", passthrough: "native" },
        },
        {
          provider: "cliproxy",
          id: "claude-opus-4-6",
          name: "Claude Opus 4.6",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-opus-4-6",
          capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        },
        {
          provider: "cliproxy",
          id: "codex-auto-review",
          name: "codex-auto-review",
          reasoning: false,
          costUnknown: true,
        },
        { provider: "cliproxy", id: "gpt-image-1.5", name: "gpt-image-1.5", reasoning: false, costUnknown: true },
        {
          provider: "cliproxy",
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          reasoning: true,
          contextWindow: 1_050_000,
          costUnknown: true,
          canonicalRef: "openai/gpt-6-luna",
          capabilities: { agentic: "native", coding: "native", judgement: "limited" },
        },
        {
          provider: "cliproxy",
          id: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          reasoning: true,
          contextWindow: 1_050_000,
          costUnknown: true,
          canonicalRef: "openai/gpt-6.2-sol",
          capabilities: { agentic: "native", coding: "native" },
        },
        {
          provider: "cliproxy",
          id: "gemini-3.1-flash-image",
          name: "Gemini 3.1 Flash Image",
          reasoning: true,
          contextWindow: 131_072,
          costUnknown: true,
          canonicalRef: "google/gemini-3.1-flash-image",
          capabilities: { agentic: "limited", image: "native", chat: "unsupported", "tool-use": "unsupported" },
        },
        {
          provider: "cliproxy",
          id: "gemini-3-flash",
          name: "Gemini 3 Flash",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "google/gemini-3-flash-preview",
          capabilities: { agentic: "limited", chat: "native" },
        },
        {
          provider: "cliproxy",
          id: "gemini-3.8-flash-tiered",
          name: "Gemini 3.8 Flash",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "google/gemini-3.8-flash",
          capabilities: { agentic: "native", coding: "native", "tool-use": "native" },
        },
        {
          provider: "cliproxy",
          id: "gemini-4-neon-xhigh",
          name: "Gemini 4 Neon",
          reasoning: true,
          contextWindow: 1_048_576,
          costUnknown: true,
          canonicalRef: "google/gemini-4-neon",
          capabilities: { agentic: "native", coding: "native", "tool-use": "native" },
        },
      ];

      setRouterManagementView("cliproxy", {
        observedAt: 1,
        accounts: [
          {
            ref: "ref-a1",
            type: "claude",
            signIn: true,
            label: "frank@example.com",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a1",
            models: [
              { id: "claude-3-5-haiku-20241022" },
              { id: "a1/claude-3-5-haiku-20241022" },
              { id: "claude-3-7-sonnet-20250219" },
              { id: "a1/claude-3-7-sonnet-20250219" },
              { id: "claude-haiku-4-5-20251001" },
              { id: "a1/claude-haiku-4-5-20251001" },
              { id: "claude-opus-4-6" },
              { id: "a1/claude-opus-4-6" },
              { id: "claude-opus-5-5" },
              { id: "a1/claude-opus-5-5" },
              { id: "claude-sonnet-5-5" },
              { id: "a1/claude-sonnet-5-5" },
              { id: "claude-haiku-5-5" },
              { id: "a1/claude-haiku-5-5" },
            ],
          },
          {
            ref: "ref-a2",
            type: "antigravity",
            signIn: true,
            label: "d1@example.com",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a2",
            models: [
              { id: "gemini-3.1-flash-image" },
              { id: "a2/gemini-3.1-flash-image" },
              { id: "gemini-3-flash" },
              { id: "a2/gemini-3-flash" },
              { id: "gemini-3.8-flash-tiered" },
              { id: "a2/gemini-3.8-flash-tiered" },
              { id: "gemini-4-neon-xhigh" },
              { id: "a2/gemini-4-neon-xhigh" },
            ],
          },
          {
            ref: "ref-a6",
            type: "codex",
            signIn: true,
            label: "sent@example.com",
            disabled: false,
            unavailable: false,
            requiresSignIn: false,
            quotaBlocked: false,
            cooldowns: [],
            prefix: "a6",
            models: [
              { id: "codex-auto-review" },
              { id: "a6/codex-auto-review" },
              { id: "gpt-image-1.5" },
              { id: "a6/gpt-image-1.5" },
              { id: "gpt-6-luna" },
              { id: "a6/gpt-6-luna" },
              { id: "gpt-6.2-sol" },
              { id: "a6/gpt-6.2-sol" },
            ],
          },
        ],
      });

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "a1/claude-haiku-5-5",
        profileId: "cliproxy:a1",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "cliproxy", account: "cliproxy:a1" }, sampleRouterCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "cliproxy", model: "claude-haiku-5-5", profileId: "cliproxy:a1" }),
      );

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "a6/gpt-6-luna",
        profileId: "cliproxy:a6",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "cliproxy", account: "cliproxy:a6" }, sampleRouterCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "cliproxy", model: "gpt-6-luna", profileId: "cliproxy:a6" }),
      );

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "a2/gemini-3.8-flash-tiered",
        profileId: "cliproxy:a2",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "cliproxy", account: "cliproxy:a2" }, sampleRouterCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider: "cliproxy", model: "gemini-3.8-flash-tiered", profileId: "cliproxy:a2" }),
      );
    });
  });
});
