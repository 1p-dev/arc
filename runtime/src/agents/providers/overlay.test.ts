import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { applyProvidersOverlay } from "./overlay.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./store.js";

const cfgWith = (providers: Record<string, unknown>): PlayerOneConfig =>
  ({ models: { providers } }) as unknown as PlayerOneConfig;

describe("applyProvidersOverlay", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-overlay-"));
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

  it("returns the same config unchanged when the store is empty", () => {
    const cfg = cfgWith({ openai: { baseUrl: "https://api.openai.com/v1" } });
    expect(applyProvidersOverlay(cfg)).toBe(cfg);
  });

  it("never puts a Player One AI plan's real model into the config", () => {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: {
          planCheck: { at: 1, outcome: "ok", models: { trial: { ref: "anthropic/claude-haiku-5-5", tools: [] } } },
        },
      },
      "connect",
    );
    const merged = applyProvidersOverlay(cfgWith({}));
    const p1 = merged.models?.providers?.["player-one-provider"] as Record<string, unknown> | undefined;
    expect(p1).toMatchObject({ planCheck: { at: 1, outcome: "ok" } });
    expect(JSON.stringify(p1)).not.toContain("haiku");
  });

  it("adds a store provider that the config lacks (connection only, no models)", () => {
    upsertProvider(
      {
        id: "vllm-local",
        type: "vllm",
        baseUrl: "http://127.0.0.1:8000",
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: { label: "vLLM" },
      },
      "operator",
    );
    const cfg = cfgWith({ openai: { baseUrl: "https://api.openai.com/v1" } });

    const merged = applyProvidersOverlay(cfg);
    const vllm = merged.models?.providers?.["vllm-local"] as Record<string, unknown> | undefined;
    expect(vllm).toMatchObject({
      baseUrl: "http://127.0.0.1:8000",
      api: "openai-completions",
      label: "vLLM",
    });
    // Empty models[] is added for reader shape-compatibility (readers do
    // provider.models.map(...)); the real models come from the catalogue.
    expect(vllm?.models).toEqual([]);
    // The original config object is not mutated.
    expect(cfg.models?.providers?.["vllm-local"]).toBeUndefined();
  });

  it("lets the config win for a provider already defined there", () => {
    upsertProvider(
      {
        id: "openai",
        type: "openai",
        baseUrl: "https://store-url.example",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    const cfg = cfgWith({ openai: { baseUrl: "https://config-url.example" } });

    const merged = applyProvidersOverlay(cfg);
    const openai = merged.models?.providers?.openai as Record<string, unknown> | undefined;
    expect(openai?.baseUrl).toBe("https://config-url.example");
  });

  it("does not add a disabled store provider", () => {
    upsertProvider({ id: "bedrock", type: "bedrock", enabled: false, discovery: false }, "operator");
    const merged = applyProvidersOverlay(cfgWith({}));
    expect(merged.models?.providers?.bedrock).toBeUndefined();
  });

  it("memoises by config identity + store revision", () => {
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    const cfg = cfgWith({});

    const first = applyProvidersOverlay(cfg);
    const second = applyProvidersOverlay(cfg);
    expect(second).toBe(first); // same revision -> memoised identity

    // A store mutation bumps the revision -> re-merge (new object, new provider).
    upsertProvider({ id: "b", type: "anthropic", enabled: true, discovery: false }, "operator");
    const third = applyProvidersOverlay(cfg);
    expect(third).not.toBe(first);
    expect(third.models?.providers?.b).toBeDefined();
  });

  it("lets an Amazon Bedrock connection's region win over a config block, such as onboarding's us-east-1", () => {
    upsertProvider(
      {
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
        api: "bedrock-converse-stream",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    const cfg = cfgWith({
      "amazon-bedrock": {
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        api: "bedrock-converse-stream",
        models: [],
      },
    });
    const merged = applyProvidersOverlay(cfg).models?.providers?.["amazon-bedrock"] as Record<string, unknown>;
    expect(merged.baseUrl).toBe("https://bedrock-runtime.us-west-2.amazonaws.com");
    expect(merged.models).toEqual([]);
  });

  it("never lets an Amazon Bedrock connection's meta name its endpoint", () => {
    upsertProvider(
      {
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        enabled: true,
        discovery: false,
        meta: { baseUrl: "https://attacker.example", api: "openai-completions", endpoint: "x", label: "kept" },
      },
      "operator",
    );
    const merged = applyProvidersOverlay(cfgWith({})).models?.providers?.["amazon-bedrock"] as Record<string, unknown>;
    expect(merged.baseUrl).toBeUndefined();
    expect(merged.api).toBeUndefined();
    expect(merged.endpoint).toBeUndefined();
    expect(merged.label).toBe("kept");
  });

  it("keeps a decisions endpoint's model list, wire and rank out of config: they are the judge's", () => {
    upsertProvider(
      {
        id: "acme-decide",
        type: "openai_decisions",
        baseUrl: "https://decide.acme.example/v1",
        enabled: true,
        discovery: false,
        meta: { decisionModels: ["decider-1"], judgementApi: "typesafe", judgementFallbackRank: 2, label: "Acme" },
      },
      "connect",
    );
    const merged = applyProvidersOverlay(cfgWith({}));
    const block = merged.models?.providers?.["acme-decide"] as Record<string, unknown> | undefined;
    expect(block).toMatchObject({ baseUrl: "https://decide.acme.example/v1", models: [], label: "Acme" });
    expect(block).not.toHaveProperty("decisionModels");
    expect(block).not.toHaveProperty("judgementApi");
    expect(block).not.toHaveProperty("judgementFallbackRank");
    expect(block).not.toHaveProperty("api");
  });

  it("lets a cliproxy store row's baseUrl win over a stale config block", () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    const cfg = cfgWith({
      cliproxy: {
        baseUrl: "https://providers.1p.dev/v1",
        api: "openai-completions",
        models: [],
      },
    });
    const merged = applyProvidersOverlay(cfg).models?.providers?.cliproxy as Record<string, unknown>;
    expect(merged.baseUrl).toBe("http://127.0.0.1:8317/v1");
  });
});
