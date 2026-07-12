import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertAuthProfile } from "../agents/auth-profiles.js";
import { discoverAuthStorage, discoverModels } from "../agents/pi-model-discovery.js";
import { CURATED, recommendedModelForProvider, toModelEntry } from "./curated-models.js";
import { registerCuratedProviders } from "./register-curated-providers.js";

// Stage 2 acceptance: curated model ids resolve via the per-run ModelRegistry
// with NO openclaw.json / models.json row (an empty tmp agent dir => pi-ai
// built-ins only + our curated registration). This is the dispatch path that
// takes over once the boot injector is removed.
describe("registerCuratedProviders (wired through discoverModels)", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "curated-registry-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("resolves the curated flagship of every fixed-connection provider with no config row", () => {
    const registry = discoverModels(discoverAuthStorage(dir), dir);
    const cases = [
      { provider: "anthropic", catalogueProvider: "anthropic" },
      { provider: "openai", catalogueProvider: "openai" },
      { provider: "openai-codex", catalogueProvider: "codex" },
    ] as const;
    for (const { provider, catalogueProvider } of cases) {
      const flagship = recommendedModelForProvider(catalogueProvider);
      expect(flagship).toBeTruthy();
      const model = registry.find(provider, flagship!);
      expect(model, `${provider}/${flagship} should resolve`).toBeTruthy();
    }
  });

  it("uses GPT-5.6 Terra as the agentic, coding-native Codex flagship", () => {
    expect(recommendedModelForProvider("codex")).toBe("gpt-5.6-terra");
    const terra = CURATED.codex.find((model) => model.id === "gpt-5.6-terra");
    expect(terra).toBeDefined();
    expect(toModelEntry(terra!).capabilities).toMatchObject({
      agentic: "native",
      coding: "native",
    });
    expect(terra?.reasoning).toBe(true);
  });

  it("resolves claude-opus-4-8 with a calculateCost-safe cost", () => {
    const registry = discoverModels(discoverAuthStorage(dir), dir);
    const model = registry.find("anthropic", "claude-opus-4-8");
    expect(model).toBeTruthy();
    // pi-ai's calculateCost reads model.cost.input with no null guard.
    expect(model?.cost?.input).toBeTypeOf("number");
  });

  it("registers the curated set as a full replacement (registry == curated for the provider)", () => {
    const registry = discoverModels(discoverAuthStorage(dir), dir);
    const expectedAnthropic = CURATED.anthropic.filter((m) => m.api && m.cost).length;
    const inRegistry = registry.getAll().filter((m) => m.provider === "anthropic").length;
    expect(inRegistry).toBe(expectedAnthropic);
  });

  it("does not register the auth-gated providers when no credential is present", () => {
    // Empty temp dir => no google/cloud-ollama credential => gates are off.
    const registry = discoverModels(discoverAuthStorage(dir), dir);
    expect(registry.find("cloud-ollama", CURATED.cloudOllama[0].id)).toBeFalsy();
  });

  it("registers cloud-ollama from an auth-profile credential", () => {
    const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "curated-cloud-ollama-"));
    try {
      upsertAuthProfile({
        profileId: "cloud-ollama:default",
        credential: {
          type: "api_key",
          provider: "cloud-ollama",
          key: "ollama-key", // pragma: allowlist secret
        },
        agentDir,
      });
      const registry = discoverModels(discoverAuthStorage(agentDir), agentDir);
      const flagship = CURATED.cloudOllama[0].id;
      expect(registry.find("cloud-ollama", flagship)).toBeTruthy();
    } finally {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("registerCuratedProviders auth-gated providers", () => {
  function fakeRegistry() {
    const registered: string[] = [];
    return {
      registered,
      registerProvider(name: string) {
        registered.push(name);
      },
    };
  }

  it("registers only the fixed-connection providers by default", () => {
    const registry = fakeRegistry();
    registerCuratedProviders(registry);
    expect(registry.registered).toEqual(["anthropic", "openai", "openai-codex"]);
  });

  it("adds google only when gated on", () => {
    const registry = fakeRegistry();
    registerCuratedProviders(registry, { registerGoogle: true });
    expect(registry.registered).toContain("google");
    expect(registry.registered).not.toContain("cloud-ollama");
  });

  it("adds cloud-ollama only when a key is provided", () => {
    const withKey = fakeRegistry();
    registerCuratedProviders(withKey, { cloudOllamaApiKey: "ollama-key" }); // pragma: allowlist secret
    expect(withKey.registered).toContain("cloud-ollama");
    expect(withKey.registered).not.toContain("google");

    // Empty / whitespace key => not registered.
    const blank = fakeRegistry();
    registerCuratedProviders(blank, { cloudOllamaApiKey: "  " });
    expect(blank.registered).not.toContain("cloud-ollama");
  });
});
