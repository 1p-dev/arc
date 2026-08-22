import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { applyProvidersOverlay } from "./overlay.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./store.js";

const cfgWith = (providers: Record<string, unknown>): OpenClawConfig =>
  ({ models: { providers } }) as unknown as OpenClawConfig;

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
    upsertProvider(
      { id: "bedrock", type: "bedrock", enabled: false, discovery: false },
      "operator",
    );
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
});
