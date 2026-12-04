import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ProviderRecord } from "./providers/store.js";

// A discovery pass records each router's rows afresh; a router it does not record again keeps none (#758 review P1-4):
// removed, switched off, taken off discovery, left without an address, or listing nothing.
const inputs = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  unreadable: false,
  discovered: new Map<string, ModelDefinitionConfig[]>(),
}));
vi.mock("./providers/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/store.js")>()),
  readProviders: () => {
    if (inputs.unreadable) {
      throw new Error("providers store unavailable");
    }
    return inputs.records;
  },
}));
vi.mock("./providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/discovery-cache.js")>()),
  getDiscoveredModels: (providerId: string) => inputs.discovered.get(providerId) ?? [],
}));

const { registerDiscoveredProviders, sanitizeEnrichedRouterModels } = await import("./pi-model-discovery.js");
const { clearDiscoveredModelMetadata, discoveredRowsServingCanonical, getDiscoveredModelMetadata } =
  await import("./providers/discovered-model-metadata.js");

const OPUS = "anthropic/claude-opus-5-5";

const record = (id: string, over: Partial<ProviderRecord> = {}): ProviderRecord => ({
  id,
  type: "openai_compat",
  baseUrl: "https://endpoint.invalid/v1",
  api: "openai-completions",
  enabled: true,
  discovery: true,
  position: 0,
  ...over,
});

const opusRow = (id: string): ModelDefinitionConfig =>
  ({
    id,
    name: id,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
    canonicalRef: OPUS,
  }) as ModelDefinitionConfig;

function pass(): void {
  registerDiscoveredProviders({ registerProvider: () => {} } as never);
}

const serving = () => discoveredRowsServingCanonical(OPUS).map((row) => `${row.provider}/${row.id}`);

describe("a discovery pass keeps no rows of a router it does not record again", () => {
  beforeEach(() => {
    clearDiscoveredModelMetadata();
    inputs.records = [record("router-a"), record("router-b")];
    inputs.discovered = new Map([
      ["router-a", [opusRow("claude-opus-5-5")]],
      ["router-b", [opusRow("claude-opus-5-5")]],
    ]);
    pass();
    expect(serving()).toEqual(["router-a/claude-opus-5-5", "router-b/claude-opus-5-5"]);
  });
  afterEach(() => {
    inputs.unreadable = false;
    inputs.records = [];
    inputs.discovered = new Map();
    clearDiscoveredModelMetadata();
  });

  it.each([
    ["removed", () => (inputs.records = [record("router-b")])],
    ["switched off", () => (inputs.records = [record("router-a", { enabled: false }), record("router-b")])],
    ["taken off discovery", () => (inputs.records = [record("router-a", { discovery: false }), record("router-b")])],
    ["left without an address", () => (inputs.records = [record("router-a", { baseUrl: "" }), record("router-b")])],
    ["listing nothing", () => inputs.discovered.set("router-a", [])],
  ])("drops a router %s", (_how, change) => {
    change();
    pass();
    expect(serving()).toEqual(["router-b/claude-opus-5-5"]);
    expect(getDiscoveredModelMetadata("router-a", "claude-opus-5-5")).toBeUndefined();
  });

  it("drops a model the router no longer lists", () => {
    inputs.discovered.set("router-a", [opusRow("claude-opus-5-5-other")]);
    pass();
    expect(serving()).toEqual(["router-a/claude-opus-5-5-other", "router-b/claude-opus-5-5"]);
  });

  it("keeps every row when the providers store cannot be read", () => {
    inputs.unreadable = true;
    pass();
    expect(serving()).toEqual(["router-a/claude-opus-5-5", "router-b/claude-opus-5-5"]);
  });
});

describe("the router hook's variant mark", () => {
  const enriched = (canonicalRef?: string) => ({
    id: "gemini-3.8-flash-tiered",
    name: "Gemini 3.8 Flash (Tiered)",
    api: "openai-completions" as const,
    reasoning: true,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    variant: true,
    ...(canonicalRef
      ? { canonicalRef, mappingStatus: "catalogue-match" as const }
      : { mappingStatus: "unmapped" as const }),
  });
  const sanitize = (canonicalRef?: string) =>
    sanitizeEnrichedRouterModels({
      anchorBaseUrl: "https://router.invalid/v1",
      defaultApi: "openai-completions",
      rawModels: [{ id: "gemini-3.8-flash-tiered", ownedBy: "antigravity" }],
      enriched: [enriched(canonicalRef)],
    })[0];

  it("is kept on a matched row, so the index can leave the variant out", () => {
    expect(sanitize("google/gemini-3.8-flash")?.variant).toBe(true);
  });

  it("means nothing on a row the catalogue does not know", () => {
    expect(sanitize()?.variant).toBeUndefined();
  });
});
