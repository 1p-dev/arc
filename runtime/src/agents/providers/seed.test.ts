import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { classifyProvider, planProviderSeed, seedProvidersStore } from "./seed.js";
import { closeProvidersStore, readProviders, setProvidersDbPathForTests } from "./store.js";

const cfgWith = (providers: Record<string, unknown>): PlayerOneConfig =>
  ({ models: { providers } }) as unknown as PlayerOneConfig;

describe("classifyProvider", () => {
  it("treats curated/cloud providers as static (never discovers)", () => {
    for (const id of [
      "anthropic",
      "openai",
      "openai-codex",
      "google",
      "cloud-ollama",
      "xai",
      "amazon-bedrock",
      "openrouter",
    ]) {
      expect(classifyProvider(id, {})).toEqual({ type: id, discovery: false });
    }
  });

  it("marks custom-URL provider types for discovery", () => {
    for (const id of ["ollama", "openai_compat", "vllm", "sglang"]) {
      expect(classifyProvider(id, {})).toEqual({ type: id, discovery: true });
    }
  });

  it("strips a multi-account suffix when deriving the type", () => {
    expect(classifyProvider("anthropic:work", {})).toEqual({ type: "anthropic", discovery: false });
    expect(classifyProvider("vllm:gpu-box", {})).toEqual({ type: "vllm", discovery: true });
  });

  it("recognises a custom-id ollama provider by its api", () => {
    expect(classifyProvider("m5", { api: "ollama", baseUrl: "http://10.0.0.5:11434" })).toEqual({
      type: "ollama",
      discovery: true,
    });
  });

  it("recognises a custom-id openai-compatible provider by api + baseUrl", () => {
    expect(classifyProvider("lab", { api: "openai-completions", baseUrl: "http://127.0.0.1:8000" })).toEqual({
      type: "openai_compat",
      discovery: true,
    });
  });

  it("leaves an unknown custom id with no endpoint as static (no surprise discovery)", () => {
    expect(classifyProvider("weird", { api: "openai-completions" })).toEqual({
      type: "weird",
      discovery: false,
    });
    expect(classifyProvider("weird", {})).toEqual({ type: "weird", discovery: false });
  });
});

describe("planProviderSeed", () => {
  it("returns [] for an empty / malformed config", () => {
    expect(planProviderSeed({} as PlayerOneConfig)).toEqual([]);
    expect(planProviderSeed(cfgWith({}))).toEqual([]);
    expect(planProviderSeed({ models: { providers: null } } as unknown as PlayerOneConfig)).toEqual([]);
  });

  it("projects connection only -- never credentials or model rows", () => {
    const [record] = planProviderSeed(
      cfgWith({
        "vllm-local": {
          baseUrl: "http://127.0.0.1:8000",
          api: "openai-completions",
          apiKey: "sk-secret", // pragma: allowlist secret
          auth: "api-key",
          injectNumCtxForOpenAICompat: true,
          models: [{ id: "llama", name: "llama" }],
        },
      }),
    );
    expect(record).toEqual({
      id: "vllm-local",
      type: "openai_compat",
      baseUrl: "http://127.0.0.1:8000",
      api: "openai-completions",
      enabled: true,
      discovery: true,
      meta: { auth: "api-key", injectNumCtxForOpenAICompat: true },
    });
    // No apiKey, no models leaked anywhere in the record.
    expect(JSON.stringify(record)).not.toContain("sk-secret");
    expect(JSON.stringify(record)).not.toContain("models");
  });

  it("keeps non-credential headers but drops credential-keyed ones", () => {
    const [record] = planProviderSeed(
      cfgWith({
        custom: {
          baseUrl: "https://example.test",
          api: "openai-completions",
          headers: {
            "X-Tenant": "acme",
            Authorization: "Bearer xyz", // pragma: allowlist secret
            "X-Api-Key": "leak", // pragma: allowlist secret
          },
        },
      }),
    );
    expect(record.meta).toEqual({ headers: { "X-Tenant": "acme" } });
    expect(JSON.stringify(record)).not.toContain("Bearer");
    expect(JSON.stringify(record)).not.toContain("leak");
  });

  it("omits meta entirely when nothing safe remains", () => {
    const [record] = planProviderSeed(
      cfgWith({ anthropic: { apiKey: "sk-x", models: [] } }), // pragma: allowlist secret
    );
    expect(record).toEqual({
      id: "anthropic",
      type: "anthropic",
      baseUrl: undefined,
      api: undefined,
      enabled: true,
      discovery: false,
      meta: undefined,
    });
  });

  it("preserves config object order across multiple providers", () => {
    const records = planProviderSeed(
      cfgWith({
        anthropic: { models: [] },
        vllm: { baseUrl: "http://x", api: "openai-completions" },
        google: { models: [] },
      }),
    );
    expect(records.map((r) => r.id)).toEqual(["anthropic", "vllm", "google"]);
  });
});

describe("seedProvidersStore (idempotent boot wrapper)", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-seed-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("inserts missing providers then no-ops on a re-run", () => {
    const cfg = cfgWith({
      anthropic: { models: [] },
      vllm: { baseUrl: "http://127.0.0.1:8000", api: "openai-completions" },
    });

    const first = seedProvidersStore(cfg);
    expect(first.seeded.toSorted()).toEqual(["anthropic", "vllm"]);
    expect(first.skipped).toEqual([]);
    expect(
      readProviders()
        .map((p) => p.id)
        .toSorted(),
    ).toEqual(["anthropic", "vllm"]);

    const second = seedProvidersStore(cfg);
    expect(second.seeded).toEqual([]);
    expect(second.skipped.toSorted()).toEqual(["anthropic", "vllm"]);
    // Still exactly two rows -- no duplication.
    expect(readProviders()).toHaveLength(2);
  });

  it("does not clobber an operator edit (only inserts missing ids)", () => {
    seedProvidersStore(cfgWith({ vllm: { baseUrl: "http://config-url", api: "openai-completions" } }));
    // Re-seed with a different config value for the same id -> skipped, store kept.
    const result = seedProvidersStore(cfgWith({ vllm: { baseUrl: "http://changed-url", api: "openai-completions" } }));
    expect(result.seeded).toEqual([]);
    expect(readProviders()[0]?.baseUrl).toBe("http://config-url");
  });

  it("persists the seeded connection shape (discovery flag + no credentials)", () => {
    seedProvidersStore(
      cfgWith({
        ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", apiKey: "x" }, // pragma: allowlist secret
      }),
    );
    const [row] = readProviders();
    expect(row).toMatchObject({
      id: "ollama",
      type: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      api: "ollama",
      enabled: true,
      discovery: true,
    });
    expect(JSON.stringify(row)).not.toContain("apiKey");
  });
});
