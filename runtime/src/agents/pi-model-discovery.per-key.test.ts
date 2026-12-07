import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ProviderRecord } from "./providers/store.js";

// T-1207 step 4: a per-key router's catalogue rows register first (the curated gate) and its live list then
// registers for the same provider, replacing them, whatever the stored discovery flag says. Until an account has a
// list nothing replaces them. A router an operator took off discovery stays off.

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
  hasDiscoveredModelList: (providerId: string) => inputs.discovered.has(providerId),
}));

import { registerDiscoveredProviders } from "./pi-model-discovery.js";

const PER_KEY = "player-one-provider";

const record = (over: Partial<ProviderRecord> & { id: string }): ProviderRecord => ({
  type: over.id,
  baseUrl: "https://providers.1p.dev",
  api: "openai-completions",
  enabled: true,
  discovery: false,
  position: 0,
  ...over,
});

const live = (id: string): ModelDefinitionConfig => ({
  id,
  name: id,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 4096,
});

function registrations(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  registerDiscoveredProviders({
    registerProvider: (id: string, config: { models?: Array<{ id: string }> }) => {
      out.set(
        id,
        (config.models ?? []).map((model) => model.id),
      );
    },
  } as never);
  return out;
}

afterEach(() => {
  inputs.records = [];
  inputs.discovered = new Map();
});

describe("a per-key router's registration", () => {
  it("registers exactly the live list, stored discovery flag off: no catalogue row such as Grok rides along", () => {
    inputs.records = [record({ id: PER_KEY })];
    inputs.discovered = new Map([[PER_KEY, [live("claude-opus-5-5"), live("gemini-4-neon-xhigh")]]]);
    expect(registrations().get(PER_KEY)).toEqual(["claude-opus-5-5", "gemini-4-neon-xhigh"]);
  });

  it("registers an empty list over the catalogue rows when every key lists nothing", () => {
    inputs.records = [record({ id: PER_KEY })];
    inputs.discovered = new Map([[PER_KEY, []]]);
    expect(registrations().get(PER_KEY)).toEqual([]);
  });

  it("registers nothing over the catalogue rows until an account has a list", () => {
    inputs.records = [record({ id: PER_KEY })];
    expect(registrations().has(PER_KEY)).toBe(false);
  });

  it("a router taken off discovery registers nothing, whatever its cache holds", () => {
    inputs.records = [record({ id: "cliproxy", baseUrl: "http://127.0.0.1:8317/v1", discovery: false })];
    inputs.discovered = new Map([["cliproxy", [live("claude-opus-5-5")]]]);
    expect(registrations().has("cliproxy")).toBe(false);
  });
});
