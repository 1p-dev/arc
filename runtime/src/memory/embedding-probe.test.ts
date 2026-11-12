import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { EmbeddingProbeDeps } from "./embedding-probe.js";
import type { EmbeddingProvider, EmbeddingProviderResult } from "./embeddings.js";
import { mockPublicPinnedHostname } from "./test-helpers/ssrf.js";

const KEY = "AIzaSyProbe0123456789abcdefghijklmnopq"; // secret-scan-ok: a made-up key, struck out by the code under test
const CFG = {} as PlayerOneConfig;

type ProbeModule = typeof import("./embedding-probe.js");
type AccessModule = typeof import("../agents/providers/provider-access.js");
let probe: ProbeModule;
let access: AccessModule;

beforeEach(async () => {
  vi.resetModules();
  access = await import("../agents/providers/provider-access.js");
  probe = await import("./embedding-probe.js");
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function provider(overrides: Partial<EmbeddingProvider> = {}): EmbeddingProvider {
  return {
    id: "gemini",
    model: "gemini-embedding-2",
    embedQuery: vi.fn(async () => [0.1, 0.2, 0.3, 0.4]),
    embedBatch: vi.fn(async () => [[0.1]]),
    ...overrides,
  };
}

function deps(overrides: Partial<EmbeddingProbeDeps> = {}): EmbeddingProbeDeps {
  let clock = 0;
  return {
    createProvider: vi.fn(
      async (): Promise<EmbeddingProviderResult> => ({
        provider: provider(),
        requestedProvider: "gemini",
      }),
    ),
    resolveAccess: vi.fn(async () => ({
      ok: true as const,
      provider: "google",
      apiKey: KEY,
      profileId: "google:default",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    })),
    now: () => (clock += 10),
    deadlineMs: 15_000,
    ...overrides,
  };
}

describe("probeEmbeddingModel", () => {
  it("makes one tiny call to the named model on its provider and reports the model, the vector's length and the time", async () => {
    const embedQuery = vi.fn(async () => [0.1, 0.2, 0.3, 0.4]);
    const d = deps({
      createProvider: vi.fn(async () => ({ provider: provider({ embedQuery }), requestedProvider: "gemini" })),
    });
    const result = await probe.probeEmbeddingModel({ provider: "google", model: "gemini-embedding-2", cfg: CFG }, d);
    expect(result).toMatchObject({
      ok: true,
      provider: "google",
      model: "gemini-embedding-2",
      dimensions: 4,
    });
    expect(typeof (result as { latencyMs: number }).latencyMs).toBe("number");
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(embedQuery).toHaveBeenCalledWith("ping");
  });

  it("pins the provider and the model and allows no fallback", async () => {
    const d = deps();
    // The page names Google by the catalogue's id; memory search calls it gemini.
    await probe.probeEmbeddingModel({ provider: "google", model: "gemini-embedding-2", cfg: CFG, agentDir: "/a" }, d);
    expect(d.createProvider).toHaveBeenCalledWith({
      config: CFG,
      agentDir: "/a",
      provider: "gemini",
      model: "gemini-embedding-2",
      fallback: "none",
    });
  });

  it("says what the provider's connection lacks, in the seam's words, and sends nothing", async () => {
    const embedQuery = vi.fn();
    for (const [reason, text] of [
      ["not-connected", "Google Gemini is not connected."],
      ["switched-off", "Google Gemini is switched off on the Providers page."],
      ["unavailable", "Google Gemini has no account that can serve right now."],
      ["needs-api-key", "Google Gemini is connected by a sign-in, and embeddings need an API key."],
    ] as const) {
      const result = await probe.probeEmbeddingModel(
        { provider: "google", model: "gemini-embedding-2", cfg: CFG },
        deps({
          createProvider: async () => ({
            provider: null,
            requestedProvider: "gemini",
            unavailable: { reason, provider: "google" },
          }),
        }),
      );
      expect(result).toMatchObject({ ok: false, kind: reason });
      expect((result as { message: string }).message).toContain(text);
      // The probe is about one model: the memory-search consequence is not its news.
      expect((result as { message: string }).message).not.toContain("matches by text only");
    }
    expect(embedQuery).not.toHaveBeenCalled();
  });

  it("reports a refused key as auth, with the provider's message and neither the key nor a key in an address", async () => {
    const failing = provider({
      embedQuery: async () => {
        throw new Error(
          `gemini embeddings failed: 400 API key not valid: ${KEY}. See https://generativelanguage.googleapis.com/v1beta/models/x:embedContent?key=${KEY}#h=abc123`,
        );
      },
    });
    const result = await probe.probeEmbeddingModel(
      { provider: "google", model: "gemini-embedding-2", cfg: CFG },
      deps({ createProvider: async () => ({ provider: failing, requestedProvider: "gemini" }) }),
    );
    expect(result).toMatchObject({ ok: false, provider: "google", model: "gemini-embedding-2", kind: "failed" });
    const text = JSON.stringify(result);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("key=");
    expect(text).not.toContain("abc123");
    expect(text).toContain("API key not valid");

    const refused = provider({
      embedQuery: async () => {
        throw new Error(`openai embeddings failed: 401 Incorrect API key provided: ${KEY}`);
      },
    });
    const auth = await probe.probeEmbeddingModel(
      { provider: "openai", model: "text-embedding-3-small", cfg: CFG },
      deps({ createProvider: async () => ({ provider: refused, requestedProvider: "openai" }) }),
    );
    expect(auth).toMatchObject({ ok: false, kind: "auth" });
    expect(JSON.stringify(auth)).not.toContain(KEY);
  });

  it("makes one attempt, with no retry", async () => {
    const embedQuery = vi.fn(async () => {
      throw new Error("mistral embeddings failed: 503 overloaded");
    });
    const result = await probe.probeEmbeddingModel(
      { provider: "mistral", model: "mistral-embed", cfg: CFG },
      deps({ createProvider: async () => ({ provider: provider({ embedQuery }), requestedProvider: "mistral" }) }),
    );
    expect(result).toMatchObject({ ok: false, kind: "failed", message: "mistral embeddings failed: 503 overloaded" });
    expect(embedQuery).toHaveBeenCalledTimes(1);
  });

  it("gives up at the deadline and says so", async () => {
    const hanging = provider({ embedQuery: () => new Promise<number[]>(() => {}) });
    const result = await probe.probeEmbeddingModel(
      { provider: "openai", model: "text-embedding-3-small", cfg: CFG },
      deps({ createProvider: async () => ({ provider: hanging, requestedProvider: "openai" }), deadlineMs: 20 }),
    );
    expect(result).toMatchObject({ ok: false, kind: "timeout" });
  });

  it("calls an answer with no vector a failure, not a pass", async () => {
    const result = await probe.probeEmbeddingModel(
      { provider: "openai", model: "text-embedding-3-small", cfg: CFG },
      deps({
        createProvider: async () => ({
          provider: provider({ embedQuery: async () => [] }),
          requestedProvider: "openai",
        }),
      }),
    );
    expect(result).toMatchObject({ ok: false, kind: "failed" });
  });

  it("refuses a provider the page does not offer, without creating anything", async () => {
    const d = deps();
    const result = await probe.probeEmbeddingModel({ provider: "ollama", model: "nomic", cfg: CFG }, d);
    expect(result).toMatchObject({ ok: false, kind: "unavailable" });
    expect(d.createProvider).not.toHaveBeenCalled();
  });

  it("reports a provider that could not even be made, with the key struck out", async () => {
    const result = await probe.probeEmbeddingModel(
      { provider: "google", model: "gemini-embedding-2", cfg: CFG },
      deps({
        createProvider: async () => {
          throw new Error(`could not build the client for ${KEY}`);
        },
      }),
    );
    expect(result).toMatchObject({ ok: false, kind: "failed" });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

describe("probeEmbeddingModel on memory search's own path", () => {
  const defaultGemini = () => realCatalogue.kindDefault("embedding", "google", "embedding").id;

  function connect(connections: Record<string, string>) {
    vi.spyOn(access, "resolveProviderAccess").mockImplementation(async ({ provider: id }) => {
      const key = connections[id];
      return key
        ? {
            ok: true,
            provider: id,
            apiKey: key,
            profileId: `${id}:default`,
            baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          }
        : { ok: false, provider: id, reason: "not-connected" };
    });
  }

  it("embeds with the connection's key at the connection's endpoint and reports the vector", async () => {
    const fetchMock = vi.fn(async (_input?: unknown, _init?: unknown) => ({
      ok: true,
      status: 200,
      json: async () => ({ embedding: { values: [1, 2, 3] } }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    connect({ google: KEY });

    const result = await probe.probeEmbeddingModel({ provider: "google", model: defaultGemini(), cfg: CFG });

    expect(result).toMatchObject({ ok: true, provider: "google", model: defaultGemini(), dimensions: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe(`https://generativelanguage.googleapis.com/v1beta/models/${defaultGemini()}:embedContent`);
    expect(((init as RequestInit).headers as Record<string, string>)["x-goog-api-key"]).toBe(KEY);
  });

  it("does not fall back to another connected provider when the named one is not connected", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    mockPublicPinnedHostname();
    connect({ openai: "sk-other-0123456789abcdefghij" }); // secret-scan-ok: an inert fixture

    const result = await probe.probeEmbeddingModel({ provider: "google", model: defaultGemini(), cfg: CFG });

    expect(result).toMatchObject({ ok: false, kind: "not-connected" });
    expect((result as { message: string }).message).toContain("Google Gemini is not connected");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports the provider's refusal from the real client with the key struck out", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 400,
        text: async () => `API key not valid. Please pass a valid API key: ${KEY}`,
      })),
    );
    mockPublicPinnedHostname();
    connect({ google: KEY });

    const result = await probe.probeEmbeddingModel({ provider: "gemini", model: defaultGemini(), cfg: CFG });

    expect(result).toMatchObject({ ok: false, kind: "failed" });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect((result as { message: string }).message).toContain("API key not valid");
  });
});
