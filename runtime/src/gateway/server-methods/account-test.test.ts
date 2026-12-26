import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { ProviderAccountTest } from "../../agents/providers/account-test/contract.js";
import {
  type AccountModelList,
  recordAccountModelList,
  resetAccountModelListsForTests,
} from "../../agents/providers/router-account-lists.js";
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
      "anthropic:via:cliproxy:a1": {
        type: "api_key",
        provider: "anthropic",
        key: "fixture-router-key",
        accountKind: "subscription",
        servedModels: [
          "claude-3-5-haiku-20241022",
          "claude-3-7-sonnet-20250219",
          "claude-haiku-4-5-20251001",
          "claude-opus-4-6",
          "claude-opus-5-5",
          "claude-sonnet-5-5",
          "claude-haiku-5-5",
        ],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "ref-a1",
          label: "CLIProxyAPI",
        },
      },
      "google-antigravity:via:cliproxy:a2": {
        type: "api_key",
        provider: "google-antigravity",
        key: "fixture-router-key",
        accountKind: "subscription",
        servedModels: ["gemini-3.1-flash-image", "gemini-3-flash", "gemini-3.8-flash-tiered", "gemini-4-neon-xhigh"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a2",
          ref: "ref-a2",
          label: "CLIProxyAPI",
        },
      },
      "openai-codex:via:cliproxy:a6": {
        type: "api_key",
        provider: "openai-codex",
        key: "fixture-router-key",
        accountKind: "subscription",
        servedModels: ["gpt-5.4", "gpt-5.4-mini", "codex-auto-review", "gpt-image-1.5", "gpt-6-luna", "gpt-6.2-sol"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a6",
          ref: "ref-a6",
          label: "CLIProxyAPI",
        },
      },
      "anthropic:via:cliproxy:a9": {
        type: "api_key",
        provider: "anthropic",
        key: "fixture-router-key",
        accountKind: "subscription",
        servedModels: [],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a9",
          ref: "ref-a9",
          label: "CLIProxyAPI",
        },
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

beforeEach(() => {
  vi.clearAllMocks();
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

afterEach(() => {
  resetAccountModelListsForTests();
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

  it("talks to the cheapest chat row the account's own list carries", async () => {
    await recordAccountModelList("openai", "openai:default", {
      models: [{ id: "gpt-dear", name: "GPT Dear" }] as AccountModelList["models"],
      fetchedAt: 1,
    });
    mocks.probeProviderAccount.mockResolvedValue({
      provider: "openai",
      model: "openai/gpt-dear",
      profileId: "openai:default",
      status: "ok",
      latencyMs: 12,
    });
    await invoke({ provider: "openai", account: "openai:default" }, [
      { provider: "openai", id: "gpt-cheap", name: "GPT Cheap", cost: { input: 0.1, output: 0.2 } },
      { provider: "openai", id: "gpt-dear", name: "GPT Dear", cost: { input: 5, output: 15 } },
    ]);
    expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", model: "gpt-dear", profileId: "openai:default" }),
    );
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

  describe("virtual router accounts", () => {
    const VIRTUAL_CATALOG = [
      { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku", cost: { input: 0.25, output: 1.25 } },
      { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet", cost: { input: 3, output: 15 } },
      { provider: "openai-codex", id: "gpt-5.4-mini", name: "GPT 5.4 Mini", cost: { input: 0.5, output: 2 } },
      { provider: "openai-codex", id: "gpt-5.4", name: "GPT 5.4", cost: { input: 2.5, output: 10 } },
      { provider: "cliproxy", id: "claude-haiku-4-5", name: "Claude Haiku", cost: { input: 0.25, output: 1.25 } },
    ];

    it("picks the cheapest of the virtual account's own served models", async () => {
      mocks.probeProviderAccount.mockResolvedValue({
        provider: "openai-codex",
        model: "gpt-5.4-mini",
        profileId: "openai-codex:via:cliproxy:a6",
        status: "ok",
        latencyMs: 14,
      });

      const reply = await invoke(
        { provider: "openai-codex", account: "openai-codex:via:cliproxy:a6" },
        VIRTUAL_CATALOG,
      );
      expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "openai-codex",
          model: "gpt-5.4-mini",
          profileId: "openai-codex:via:cliproxy:a6",
        }),
      );
      expect(reply.payload?.result).toMatchObject({
        ok: true,
        account: "openai-codex:via:cliproxy:a6",
        via: "chat",
        model: "gpt-5.4-mini",
        method: "Sent a one-line chat to gpt-5.4-mini",
      });
    });

    it("fails without falling back to the router pool when the virtual account lists no served models", async () => {
      const reply = await invoke({ provider: "anthropic", account: "anthropic:via:cliproxy:a9" }, VIRTUAL_CATALOG);
      expect(mocks.probeProviderAccount).not.toHaveBeenCalled();
      expect(reply.ok).toBe(true);
      expect(reply.payload?.result).toMatchObject({
        ok: false,
        provider: "anthropic",
        account: "anthropic:via:cliproxy:a9",
        via: "chat",
        reason: "unavailable",
        message: "This account lists no models on the router.",
      });
    });

    it("keeps the pool's globally cheapest model for the router's own pooled row", async () => {
      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "cliproxy/claude-haiku-4-5",
        profileId: "cliproxy:default",
        status: "ok",
        latencyMs: 11,
      });

      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:default" }, VIRTUAL_CATALOG);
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
      const sampleCatalog = [
        {
          provider: "anthropic",
          id: "claude-3-5-haiku-20241022",
          name: "claude-3-5-haiku-20241022",
          reasoning: false,
          costUnknown: true,
        },
        {
          provider: "anthropic",
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-opus-5-5",
          capabilities: { agentic: "native", coding: "native", reasoning: "native" },
        },
        {
          provider: "anthropic",
          id: "claude-haiku-5-5",
          name: "Claude Haiku 5.5",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "anthropic/claude-haiku-5-5",
          capabilities: { agentic: "native", reasoning: "limited", chat: "native", passthrough: "native" },
        },
        {
          provider: "openai-codex",
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          reasoning: true,
          contextWindow: 1_050_000,
          costUnknown: true,
          canonicalRef: "openai/gpt-6-luna",
          capabilities: { agentic: "native", coding: "native", judgement: "limited" },
        },
        {
          provider: "openai-codex",
          id: "gpt-6.2-sol",
          name: "GPT-6.2 Sol",
          reasoning: true,
          contextWindow: 1_050_000,
          costUnknown: true,
          canonicalRef: "openai/gpt-6.2-sol",
          capabilities: { agentic: "native", coding: "native" },
        },
        {
          provider: "google-antigravity",
          id: "gemini-3.8-flash-tiered",
          name: "Gemini 3.8 Flash",
          reasoning: true,
          contextWindow: 1_000_000,
          costUnknown: true,
          canonicalRef: "google/gemini-3.8-flash",
          capabilities: { agentic: "native", coding: "native", "tool-use": "native" },
        },
        {
          provider: "google-antigravity",
          id: "gemini-4-neon-xhigh",
          name: "Gemini 4 Neon",
          reasoning: true,
          contextWindow: 1_048_576,
          costUnknown: true,
          canonicalRef: "google/gemini-4-neon",
          capabilities: { agentic: "native", coding: "native", "tool-use": "native" },
        },
      ];

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "anthropic",
        model: "claude-haiku-5-5",
        profileId: "anthropic:via:cliproxy:a1",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "anthropic", account: "anthropic:via:cliproxy:a1" }, sampleCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "anthropic",
          model: "claude-haiku-5-5",
          profileId: "anthropic:via:cliproxy:a1",
        }),
      );

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "openai-codex",
        model: "gpt-6-luna",
        profileId: "openai-codex:via:cliproxy:a6",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "openai-codex", account: "openai-codex:via:cliproxy:a6" }, sampleCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "openai-codex",
          model: "gpt-6-luna",
          profileId: "openai-codex:via:cliproxy:a6",
        }),
      );

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "google-antigravity",
        model: "gemini-3.8-flash-tiered",
        profileId: "google-antigravity:via:cliproxy:a2",
        status: "ok",
        latencyMs: 120,
      });
      await invoke({ provider: "google-antigravity", account: "google-antigravity:via:cliproxy:a2" }, sampleCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenLastCalledWith(
        expect.objectContaining({
          provider: "google-antigravity",
          model: "gemini-3.8-flash-tiered",
          profileId: "google-antigravity:via:cliproxy:a2",
        }),
      );
    });

    it("picks active curated claude-haiku-5-5 for the router's own cliproxy:default connection, never retired unmapped claude-3-5-haiku-20241022", async () => {
      // Mirrors model-catalog.ts output for a client-key-only CLIProxyAPI connection: costUnknown: true on every row,
      // global-only grades on mapped curated models (no grades.provider.cost), and retired unmapped rows with
      // reasoning: false and an older parsed version.
      const routerCatalog = [
        {
          provider: "cliproxy",
          id: "claude-3-5-haiku-20241022",
          name: "claude-3-5-haiku-20241022",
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
          grades: {
            global: { family: "claude-opus-5.5", name: "Claude Opus 5.5", overall: 10, speed: 4, evidence: {} },
          },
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
          grades: {
            global: { family: "claude-sonnet-5.5", name: "Claude Sonnet 5.5", overall: 7, speed: 6, evidence: {} },
          },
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
          grades: {
            global: { family: "claude-haiku-5.5", name: "Claude Haiku 5.5", overall: 4, speed: 6, evidence: {} },
          },
          canonicalRef: "anthropic/claude-haiku-5-5",
          capabilities: { agentic: "native", reasoning: "limited", chat: "native", passthrough: "native" },
        },
      ];

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "cliproxy/claude-haiku-5-5",
        profileId: "cliproxy:default",
        status: "ok",
        latencyMs: 95,
      });

      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:default" }, routerCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "cliproxy",
          model: "claude-haiku-5-5",
          profileId: "cliproxy:default",
        }),
      );
      expect(reply.payload?.result).toMatchObject({
        ok: true,
        account: "cliproxy:default",
        via: "chat",
        model: "cliproxy/claude-haiku-5-5",
      });
    });

    it("falls back to unmapped rows when a router lists no active curated canonical models", async () => {
      const unmappedRouterCatalog = [
        {
          provider: "cliproxy",
          id: "local-llama-3.3",
          name: "Local Llama 3.3",
          reasoning: false,
          costUnknown: true,
        },
      ];

      mocks.probeProviderAccount.mockResolvedValue({
        provider: "cliproxy",
        model: "cliproxy/local-llama-3.3",
        profileId: "cliproxy:default",
        status: "ok",
        latencyMs: 42,
      });

      const reply = await invoke({ provider: "cliproxy", account: "cliproxy:default" }, unmappedRouterCatalog);
      expect(mocks.probeProviderAccount).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "cliproxy",
          model: "local-llama-3.3",
          profileId: "cliproxy:default",
        }),
      );
      expect(reply.payload?.result).toMatchObject({
        ok: true,
        account: "cliproxy:default",
        via: "chat",
        model: "cliproxy/local-llama-3.3",
      });
    });
  });
});
