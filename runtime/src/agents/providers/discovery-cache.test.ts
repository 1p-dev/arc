import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import {
  type DiscoverFns,
  getDiscoveredModels,
  refreshProviderDiscovery,
  resetDiscoveryCacheForTests,
} from "./discovery-cache.js";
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
      providers: [
        rec({ id: "ollama-local", type: "ollama", api: "ollama" }),
        rec({ id: "vllm-box" }),
      ],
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
    expect(ollama).toHaveBeenCalledWith("http://10.0.0.5:11434", { quiet: true });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vl",
      apiKey: undefined,
    });
  });

  it("passes the resolved auth-profile key to openai-compatible discovery", async () => {
    const ollama = vi.fn(async () => []);
    const openaiCompat = vi.fn(async () => [model("m")]);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "vllm" })],
      resolveApiKeys: () => ({ vllm: "sk-vllm-secret" }), // pragma: allowlist secret
      now: 1,
    });
    expect(openaiCompat).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:8000",
      label: "vllm",
      apiKey: "sk-vllm-secret", // pragma: allowlist secret
    });
  });

  it("does not pass a key to ollama discovery (local, keyless)", async () => {
    const ollama = vi.fn(async () => [model("o")]);
    const openaiCompat = vi.fn(async () => []);
    await refreshProviderDiscovery({
      discover: { ollama, openaiCompat },
      providers: [rec({ id: "ollama", type: "ollama", api: "ollama", baseUrl: "http://h:11434" })],
      resolveApiKeys: () => ({ ollama: "should-be-ignored" }),
      now: 1,
    });
    expect(ollama).toHaveBeenCalledWith("http://h:11434", { quiet: true });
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
