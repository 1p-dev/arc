import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ProviderRecord } from "./providers/store.js";

// The providers store and the discovery cache are the two inputs of the
// discovered registration; the test decides both.
const inputs = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  discovered: new Map<string, ModelDefinitionConfig[]>(),
}));
vi.mock("./providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/store.js")>()),
  readProviders: () => inputs.records,
}));
vi.mock("./providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/discovery-cache.js")>()),
  getDiscoveredModels: (providerId: string) => inputs.discovered.get(providerId) ?? [],
}));

import { registerDiscoveredProviders } from "./pi-model-discovery.js";
import { KNOWN_PROVIDERS } from "./providers/known-providers.js";

const CURATED_ID = "player-one-fixture-curated-connection";
const CUSTOM_ID = "player-one-operator-custom-endpoint";

const record = (id: string): ProviderRecord => ({
  id,
  type: "openai_compat",
  baseUrl: "https://endpoint.invalid/v1",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
});

const discoveredModel = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

function registered(): string[] {
  const ids: string[] = [];
  registerDiscoveredProviders({
    registerProvider: (id: string) => {
      ids.push(id);
    },
  } as never);
  return ids;
}

describe("discovered registration skips curated providers", () => {
  beforeEach(() => {
    KNOWN_PROVIDERS[CURATED_ID] = {
      id: CURATED_ID,
      displayName: "Fixture curated connection",
      type: "openai_compat",
      api: "openai-completions",
      baseUrl: "https://endpoint.invalid/v1",
      curated: true,
    };
    inputs.records = [record(CURATED_ID), record(CUSTOM_ID)];
    inputs.discovered = new Map([
      [CURATED_ID, [discoveredModel("live-listed-model")]],
      [CUSTOM_ID, [discoveredModel("operator-model")]],
    ]);
  });
  afterEach(() => {
    delete KNOWN_PROVIDERS[CURATED_ID];
    inputs.records = [];
    inputs.discovered = new Map();
  });

  it("never registers discovered models for a curated provider whose stored record still says discovery", () => {
    // Registered after the curated rows, these would replace them.
    expect(registered()).not.toContain(CURATED_ID);
  });

  it("still registers an uncurated custom provider's discovered models", () => {
    expect(registered()).toContain(CUSTOM_ID);
  });

  it("registers the provider again once its KNOWN_PROVIDERS entry is not curated", () => {
    const entry = KNOWN_PROVIDERS[CURATED_ID];
    if (!entry) {
      throw new Error("fixture entry missing");
    }
    KNOWN_PROVIDERS[CURATED_ID] = { ...entry, curated: false };
    expect(registered()).toContain(CURATED_ID);
  });
});
