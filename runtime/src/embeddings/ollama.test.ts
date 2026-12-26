import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { ProviderAccess } from "../agents/providers/provider-access.js";
import type { PlayerOneConfig } from "../config/config.js";

let createOllamaEmbeddingProvider: typeof import("./ollama.js").createOllamaEmbeddingProvider;

// Ollama's key, when it has one, is its connection's, through the provider
// access seam (plan one-provider-connection, phase 7). The seam is replaced
// here: with no connection it answers not-connected.
type ResolveProviderAccess = (params: {
  provider: string;
  cfg?: PlayerOneConfig;
  agentDir?: string;
}) => Promise<ProviderAccess>;
const resolveProviderAccessMock = vi.hoisted(() => vi.fn<ResolveProviderAccess>());
const isProviderSwitchedOffMock = vi.hoisted(() => vi.fn<(provider: string) => boolean>());

const NOT_CONNECTED: ProviderAccess = { ok: false, provider: "ollama", reason: "not-connected" };

beforeEach(async () => {
  vi.useRealTimers();
  vi.doUnmock("undici");
  vi.resetModules();
  resolveProviderAccessMock.mockResolvedValue(NOT_CONNECTED);
  isProviderSwitchedOffMock.mockReturnValue(false);
  vi.doMock("../agents/providers/provider-access.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../agents/providers/provider-access.js")>()),
    resolveProviderAccess: resolveProviderAccessMock,
    isProviderSwitchedOff: isProviderSwitchedOffMock,
  }));
  ({ createOllamaEmbeddingProvider } = await import("./ollama.js"));
});

afterEach(() => {
  vi.doUnmock("undici");
  vi.doUnmock("../agents/providers/provider-access.js");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("embeddings-ollama", () => {
  it("calls /api/embeddings and returns normalized vectors", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ embedding: [3, 4] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { provider } = await createOllamaEmbeddingProvider({
      config: {
        models: { providers: { ollama: { baseUrl: "http://127.0.0.1:11434", models: [] } } },
      } as unknown as PlayerOneConfig,
      provider: "ollama",
      model: "local-embed-fixture",
    });

    const v = await provider.embedQuery("hi");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // normalized [3,4] => [0.6,0.8]
    expect(v[0]).toBeCloseTo(0.6, 5);
    expect(v[1]).toBeCloseTo(0.8, 5);
  });

  it("refuses an unset model: Ollama is self-hosted, so the catalogue names no default", async () => {
    await expect(
      createOllamaEmbeddingProvider({
        config: {} as unknown as PlayerOneConfig,
        provider: "ollama",
        model: "",
      }),
    ).rejects.toThrow(/Admin > Routing & Models > Other Uses > Memory search/);
  });

  it("resolves baseUrl/headers from models.providers.ollama, the key from the Ollama connection, and strips /v1", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ embedding: [1, 0] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    resolveProviderAccessMock.mockResolvedValue({
      ok: true,
      provider: "ollama",
      apiKey: "ollama-connection-key", // secret-scan-ok: inert fixture
      profileId: "ollama:default",
    });

    const config = {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            // Retired, and never read: the key is the connection's.
            apiKey: "ollama-inline-key", // secret-scan-ok: inert fixture
            headers: {
              "X-Provider-Header": "provider",
            },
          },
        },
      },
    } as unknown as PlayerOneConfig;
    const { provider } = await createOllamaEmbeddingProvider({
      config,
      agentDir: "/tmp/player-one-agent-fixture",
      provider: "ollama",
      model: "local-embed-fixture",
    });

    await provider.embedQuery("hello");

    expect(resolveProviderAccessMock).toHaveBeenCalledWith({
      provider: "ollama",
      cfg: config,
      agentDir: "/tmp/player-one-agent-fixture",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:11434/api/embeddings",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Authorization: "Bearer ollama-connection-key", // secret-scan-ok: inert fixture
          "X-Provider-Header": "provider",
        }),
      }),
    );
  });

  it("never reads OLLAMA_API_KEY or an inline models.providers.ollama.apiKey: without a connection no key is sent", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ embedding: [1, 0] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.stubEnv("OLLAMA_API_KEY", "ollama-env"); // secret-scan-ok: inert fixture

    const { provider } = await createOllamaEmbeddingProvider({
      config: {
        models: {
          providers: {
            ollama: {
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKey: { source: "env", provider: "default", id: "OLLAMA_API_KEY" },
              models: [],
            },
          },
        },
      } as unknown as PlayerOneConfig,
      provider: "ollama",
      model: "local-embed-fixture",
    });

    await provider.embedQuery("hello");

    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:11434/api/embeddings", expect.anything());
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.headers).not.toHaveProperty("Authorization");
  });

  it("refuses, naming the account, when the Ollama account is off for this turn: never called without its key (T-1207)", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ embedding: [1, 0] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const sentence = "Ollama (Lab box) is not used for other people's work. Turn it on in its account window.";
    resolveProviderAccessMock.mockResolvedValue({
      ok: false,
      provider: "ollama",
      reason: "not-for-others",
      profileId: "ollama:lab",
      refusal: "not_for_others",
      message: sentence,
    });

    const attempt = (async () => {
      const { provider } = await createOllamaEmbeddingProvider({
        config: {
          models: { providers: { ollama: { baseUrl: "https://ollama.example.test", models: [] } } },
        } as unknown as PlayerOneConfig,
        provider: "ollama",
        model: "local-embed-fixture",
      });
      return await provider.embedQuery("hello");
    })();

    await expect(attempt).rejects.toThrow(sentence);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the provider is switched off, with no account stored", true, NOT_CONNECTED],
    ["its account is switched off", false, { ok: false, provider: "ollama", reason: "switched-off" } as ProviderAccess],
  ])("sends nothing when %s, and says so as a value", async (_when, providerOff, access) => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    isProviderSwitchedOffMock.mockReturnValue(providerOff);
    resolveProviderAccessMock.mockResolvedValue(access);
    await expect(
      createOllamaEmbeddingProvider({
        config: {} as PlayerOneConfig,
        provider: "ollama",
        model: "local-embed-fixture",
      }),
    ).rejects.toMatchObject({
      name: "OllamaAccessRefusedError",
      unavailable: { reason: "switched-off", provider: "ollama" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
