import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import {
  clearProviderDiscoveryBackoff,
  type DiscoverFns,
  getDiscoveredModels,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "./discovery-cache.js";
import { setProviderCredentialRefusedSink, type ProviderCredentialRefusedEvent } from "./events.js";
import type { ProviderRecord } from "./store.js";

const model = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

const rec = (over: Partial<ProviderRecord> & { id: string }): ProviderRecord => ({
  type: over.type ?? "openai_compat",
  baseUrl: "http://127.0.0.1:8000",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
  ...over,
});

afterEach(() => resetDiscoveryCacheForTests());

describe("provider discovery cache", () => {
  it("returns [] before any refresh", () => {
    expect(getDiscoveredModels("vllm")).toEqual([]);
  });

  it("caches discovered models per provider", async () => {
    const discover: DiscoverFns = {
      ollama: vi.fn(async () => [model("llama3")]),
      openaiCompat: vi.fn(async () => [model("mixtral")]),
    };
    await refreshProviderDiscovery({
      discover,
      providers: [rec({ id: "ollama-local", type: "ollama", api: "ollama" }), rec({ id: "vllm-box" })],
      now: 1000,
    });
    expect(getDiscoveredModels("ollama-local").map((m) => m.id)).toEqual(["llama3"]);
    expect(getDiscoveredModels("vllm-box").map((m) => m.id)).toEqual(["mixtral"]);
  });

  it("dispatches ollama vs openai-compatible by api/type", async () => {
    const ollama = vi.fn(async () => [model("o")]);
    const openaiCompat = vi.fn(async () => [model("c")]);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [
        rec({ id: "ol", type: "ollama", api: "ollama", baseUrl: "http://10.0.0.5:11434" }),
        rec({ id: "vl", type: "vllm", api: "openai-completions" }),
      ],
      now: 1,
    });
    expect(ollama).toHaveBeenCalledWith("http://10.0.0.5:11434", { quiet: true, onFailure: expect.any(Function) });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vl",
      apiKey: undefined,
      onFailure: expect.any(Function),
    });
  });

  it("passes the resolved auth-profile key to openai-compatible discovery", async () => {
    const ollama = vi.fn(async () => []);
    const openaiCompat = vi.fn(async () => [model("m")]);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "vllm" })],
      resolveApiKeys: () => ({ vllm: { apiKey: "sk-vllm-secret", profileId: "vllm:default" } }), // pragma: allowlist secret
      now: 1,
    });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vllm",
      apiKey: "sk-vllm-secret", // pragma: allowlist secret
      onFailure: expect.any(Function),
    });
  });

  it("does not pass a key to ollama discovery (local, keyless)", async () => {
    const ollama = vi.fn(async () => [model("o")]);
    const openaiCompat = vi.fn(async () => []);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "ollama", type: "ollama", api: "ollama", baseUrl: "http://h:11434" })],
      resolveApiKeys: () => ({ ollama: { apiKey: "should-be-ignored" } }),
      now: 1,
    });
    expect(ollama).toHaveBeenCalledWith("http://h:11434", { quiet: true, onFailure: expect.any(Function) });
  });

  it("keeps the prior snapshot when a later fetch returns nothing (fail-open)", async () => {
    const good: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async () => [model("v1")]),
    };
    await refreshProviderDiscovery({ discover: good, providers: [rec({ id: "vllm" })], now: 1 });
    expect(getDiscoveredModels("vllm").map((m) => m.id)).toEqual(["v1"]);

    // A failing/empty refresh must NOT clear the good snapshot.
    const empty: DiscoverFns = {
      ollama: vi.fn(async () => []),
      openaiCompat: vi.fn(async () => {
        throw new Error("endpoint down");
      }),
    };
    await refreshProviderDiscovery({ discover: empty, providers: [rec({ id: "vllm" })], now: 2 });
    expect(getDiscoveredModels("vllm").map((m) => m.id)).toEqual(["v1"]);
  });

  // ── Refused-credential back-off (shakedown F4) ────────────────────────────
  // On ai.host.example.com `moonshot-kimi-api` answered 401 to a discovery fetch every
  // 30-40 seconds for a whole run: the refresh caches only a non-empty result,
  // so a refused provider stayed permanently "uncached" and the short cold-cache
  // window re-fetched it for ever. These pin the bound, not the log line.

  /** A provider that always refuses the key it is given. */
  const refusing = (status = 401) => {
    const openaiCompat = vi.fn(async (params: { onFailure?: (f: unknown) => void }) => {
      params.onFailure?.({
        kind: status === 401 || status === 403 ? "auth" : "http",
        status,
        detail: `HTTP ${status}`,
      });
      return [] as ModelDefinitionConfig[];
    });
    return { discover: { ollama: vi.fn(async () => []), openaiCompat } as unknown as DiscoverFns, openaiCompat };
  };

  it("does not re-fetch a refused provider inside the back-off window", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);

    // The shakedown's cadence: another attempt half a minute later, and another.
    await refreshProviderDiscovery({ discover, providers, now: 20_000 });
    await refreshProviderDiscovery({ discover, providers, now: 29_999 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);
  });

  it("grows the wait with each refusal and caps it", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 30_000 }); // 2nd: window was 30s
    expect(openaiCompat).toHaveBeenCalledTimes(2);
    await refreshProviderDiscovery({ discover, providers, now: 59_999 }); // 2nd window is 60s
    expect(openaiCompat).toHaveBeenCalledTimes(2);
    await refreshProviderDiscovery({ discover, providers, now: 90_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);

    // Ceiling: half an hour, however many refusals have stacked up.
    let now = 90_000;
    for (let i = 0; i < 12; i++) {
      now += 30 * 60_000;
      await refreshProviderDiscovery({ discover, providers, now });
    }
    const calls = openaiCompat.mock.calls.length;
    await refreshProviderDiscovery({ discover, providers, now: now + 30 * 60_000 });
    expect(openaiCompat.mock.calls.length).toBe(calls + 1);
  });

  it("emits exactly one refusal notice per episode, naming the account", async () => {
    const seen: ProviderCredentialRefusedEvent[] = [];
    setProviderCredentialRefusedSink((event) => seen.push(event));
    try {
      const { discover } = refusing();
      const providers = [rec({ id: "moonshot-kimi-api" })];
      const keys = () => ({ "moonshot-kimi-api": { apiKey: "k", profileId: "moonshot-kimi-api:default" } });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 0 });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 30_000 });
      await refreshProviderDiscovery({ discover, providers, resolveApiKeys: keys, now: 90_000 });
      expect(seen).toEqual([{ providerId: "moonshot-kimi-api", profileId: "moonshot-kimi-api:default", status: 401 }]);
    } finally {
      setProviderCredentialRefusedSink(null);
    }
  });

  it("resumes at once on a credential change or a manual refresh", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    expect(openaiCompat).toHaveBeenCalledTimes(1);

    clearProviderDiscoveryBackoff("kimi");
    await refreshProviderDiscovery({ discover, providers, now: 1 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);
  });

  it("a success clears the back-off and its ladder", async () => {
    const { discover, openaiCompat } = refusing();
    const providers = [rec({ id: "kimi" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 30_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);

    const ok: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("k1")]) };
    await refreshProviderDiscovery({ discover: ok, providers, now: 90_000 });
    expect(getDiscoveredModels("kimi").map((m) => m.id)).toEqual(["k1"]);

    // Back at the bottom of the ladder: one refusal, then 30s of quiet.
    await refreshProviderDiscovery({ discover, providers, now: 91_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);
    await refreshProviderDiscovery({ discover, providers, now: 120_000 });
    expect(openaiCompat).toHaveBeenCalledTimes(3);
  });

  it("does NOT back off an endpoint that simply answers an empty list", async () => {
    // The control that says the back-off keys on a reported failure, not on an
    // empty result -- an endpoint with no models keeps today's cadence exactly.
    const openaiCompat = vi.fn(async () => [] as ModelDefinitionConfig[]);
    const discover: DiscoverFns = { ollama: vi.fn(async () => []), openaiCompat };
    const providers = [rec({ id: "empty-box" })];
    await refreshProviderDiscovery({ discover, providers, now: 0 });
    await refreshProviderDiscovery({ discover, providers, now: 1 });
    expect(openaiCompat).toHaveBeenCalledTimes(2);
  });

  it("resetDiscoveryCacheForTests clears the cache", async () => {
    await refreshProviderDiscovery({
      discover: { ollama: vi.fn(async () => []), openaiCompat: vi.fn(async () => [model("x")]) },
      providers: [rec({ id: "p" })],
      now: 1,
    });
    expect(getDiscoveredModels("p")).toHaveLength(1);
    resetDiscoveryCacheForTests();
    expect(getDiscoveredModels("p")).toEqual([]);
  });
});
