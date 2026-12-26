import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildModelAliasIndex } from "../../agents/model-selection.js";
import { registerDiscoveredProviders } from "../../agents/pi-model-discovery.js";
import { clearDiscoveredModelMetadata } from "../../agents/providers/discovered-model-metadata.js";
import { refreshProviderDiscovery, resetDiscoveryCacheForTests } from "../../agents/providers/discovery-cache.js";
import { readProviders, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { curatedAliasRef } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { resolveConfiguredModelName } from "./configured-model-ref.js";

/** GitHub Copilot's own id for the model; OpenRouter lists the same one under its maker. */
const COPILOT_ID = "claude-opus-5.5";
const ON_OPENROUTER = { provider: "openrouter", model: `anthropic/${COPILOT_ID}` };

describe("a model set by name for a channel or for heartbeats", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "configured-model-ref-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
    setProvidersDbPathForTests(path.join(dir, "providers.db"));
    flushRouterCaches();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    resetDiscoveryCacheForTests();
    clearDiscoveredModelMetadata();
    flushRouterCaches();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const read = (raw: string, defaultProvider: string, connected: string[], cfg: PlayerOneConfig = {}) => {
    for (const id of connected) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    flushRouterCaches();
    return resolveConfiguredModelName({ cfg, raw, defaultProvider, aliasIndex: buildModelAliasIndex({ cfg }) });
  };

  it("runs on the provider the name belongs to when the default's has no such model", () => {
    const opus = curatedAliasRef("opus")!;
    expect(read("opus", "kimi", ["kimi", opus.provider])).toEqual({ provider: opus.provider, model: opus.id });
  });

  it("stays with the default's provider while the one it belongs to isn't connected", () => {
    expect(read("opus", "kimi", ["kimi"])).toEqual({ provider: "kimi", model: "opus" });
  });

  it.each([
    ["connected", ["openrouter", "github-copilot"]],
    ["not connected", ["openrouter"]],
  ])("stays on OpenRouter, which has the model under its maker's name, with GitHub Copilot %s", (_, connected) => {
    expect(read(COPILOT_ID, "openrouter", connected)).toEqual(ON_OPENROUTER);
  });

  it("stays on Vertex, which serves Google's ids", () => {
    const { model } = read("gemini-decision-1", "google-vertex", ["google-vertex", "google"])!;
    expect(read("gemini-decision-1", "google-vertex", [])).toEqual({ provider: "google-vertex", model });
  });

  /** A server the operator added, whose live list gives each model's limits and price, as a turn finds it. */
  const addServer = async (id: string, modelIds: string[]) => {
    upsertProvider(
      { id, type: "openai_compat", baseUrl: "http://127.0.0.1:8000", enabled: true, discovery: true },
      "operator",
    );
    const models = modelIds.map((model) => ({
      id: model,
      name: model,
      reasoning: false,
      input: ["text" as const],
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8_192, // secret-scan-ok: model output token limit field
    }));
    await refreshProviderDiscovery({
      discover: { ollama: async () => [], openaiCompat: async () => models },
      providers: readProviders().filter((provider) => provider.id === id),
    });
    registerDiscoveredProviders({ registerProvider: () => {} });
  };

  it.each(["my-server", "My-Server"])("stays on the operator's own server %s, which lists the model", async (id) => {
    const opus = curatedAliasRef("opus")!;
    await addServer(id, ["opus"]);
    expect(read("opus", id, [opus.provider])).toEqual({ provider: "my-server", model: "opus" });
  });

  it("leaves the operator's own server when its list has no such model", async () => {
    const opus = curatedAliasRef("opus")!;
    await addServer("my-server", ["another-model"]);
    expect(read("opus", "my-server", [opus.provider])).toEqual({ provider: opus.provider, model: opus.id });
  });

  it("stays on a server whose models are written in the config, however its id is spelled there", () => {
    const opus = curatedAliasRef("opus")!;
    const cfg = {
      models: { providers: { "My-Server": { baseUrl: "http://127.0.0.1:8000", models: [{ id: "opus" }] } } },
    } as unknown as PlayerOneConfig;
    expect(read("opus", "My-Server", [opus.provider], cfg)).toEqual({ provider: "my-server", model: "opus" });
  });

  it("reads the server's own spelling first when the config holds two spellings of its id", () => {
    const opus = curatedAliasRef("opus")!;
    const baseUrl = "http://127.0.0.1:8000";
    const cfg = {
      models: {
        providers: { "My-Server": { baseUrl, models: [] }, "my-server": { baseUrl, models: [{ id: "opus" }] } },
      },
    } as unknown as PlayerOneConfig;
    expect(read("opus", "my-server", [opus.provider], cfg)).toEqual({ provider: "my-server", model: "opus" });
  });

  it("follows the alias a loaded config gives a model in its list, also when the server lists that name", async () => {
    const opus = curatedAliasRef("opus")!;
    await addServer("my-server", ["opus"]);
    const cfg = applyModelDefaults({
      agents: { defaults: { models: { [`${opus.provider}/${opus.id}`]: {} } } },
    } as unknown as PlayerOneConfig);
    expect(read("opus", "my-server", [opus.provider], cfg)).toEqual({ provider: opus.provider, model: opus.id });
  });

  it("keeps an alias the operator wrote and a full name", () => {
    const cfg = {
      agents: { defaults: { models: { "openai/own-model": { alias: "opus" } } } },
    } as unknown as PlayerOneConfig;
    expect(read("opus", "kimi", ["kimi", "anthropic"], cfg)).toEqual({ provider: "openai", model: "own-model" });
    expect(read("kimi/opus", "kimi", [])).toEqual({ provider: "kimi", model: "opus" });
  });
});
