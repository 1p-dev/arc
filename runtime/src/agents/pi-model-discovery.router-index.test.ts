import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ProviderRecord } from "./providers/store.js";

// A discovery pass records each router's rows afresh; a router it does not record again keeps none (#758 review P1-4):
// removed, switched off, taken off discovery, left without an address, or listing nothing.
const inputs = vi.hoisted(() => ({
  records: [] as ProviderRecord[],
  unreadable: false,
  discovered: new Map<string, ModelDefinitionConfig[]>(),
  rawModels: new Map<string, Array<{ id: string; ownedBy?: string }>>(),
  enriched: new Map<string, unknown[]>(),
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
  getDiscoveredRawModels: (providerId: string) => inputs.rawModels.get(providerId) ?? [],
}));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
  return {
    ...actual,
    enrichProviderDiscoveredModels: (params: { provider: string }) => inputs.enriched.get(params.provider),
  };
});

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
    inputs.rawModels = new Map();
    inputs.enriched = new Map();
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

describe("display-only maker sanitization on unmapped router rows", () => {
  const baseRow = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    api: "openai-completions" as const,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    mappingStatus: "unmapped" as const,
    ...extra,
  });

  it("derives maker strictly from rawModel.ownedBy when unmapped, blocking hook spoofing and non-catalogue canonicalRefs", () => {
    const sanitized = sanitizeEnrichedRouterModels({
      anchorBaseUrl: "https://router.invalid/v1",
      defaultApi: "openai-completions",
      rawModels: [
        { id: "claude-opus-4-8", ownedBy: "anthropic" },
        { id: "codex-auto-review", ownedBy: "openai" },
        { id: "claude-opus-5-5", ownedBy: "anthropic" },
        { id: "local-custom", ownedBy: "local" },
        { id: "proto-key", ownedBy: "toString" },
        { id: "gpt-oss-120b-medium", ownedBy: "antigravity" },
      ],
      enriched: [
        // Non-catalogue canonicalRef is stripped, and maker still derives from rawModel.ownedBy (not spoofed hook maker).
        baseRow("claude-opus-4-8", {
          canonicalRef: "anthropic/claude-opus-4-8",
          mappingStatus: "override",
          maker: "openai",
        }),
        // Unmapped row with no hook-supplied maker still receives display-only maker from rawModel.ownedBy.
        baseRow("codex-auto-review"),
        // Verified curated row carries canonicalRef and omits display-only maker even if hook set one.
        baseRow("claude-opus-5-5", {
          canonicalRef: "anthropic/claude-opus-5-5",
          mappingStatus: "catalogue-match",
          maker: "anthropic",
        }),
        // Unknown ownedBy ignores spoofed hook maker.
        baseRow("local-custom", { maker: "anthropic" }),
        baseRow("proto-key", { maker: "openai" }),
        // Antigravity channel ownedBy stays ungrouped.
        baseRow("gpt-oss-120b-medium", { maker: "openai" }),
      ],
    });

    const byId = new Map(sanitized.map((m) => [m.id, m]));
    expect(byId.get("claude-opus-4-8")).toMatchObject({
      mappingStatus: "unmapped",
      maker: "anthropic",
    });
    expect(byId.get("claude-opus-4-8")?.canonicalRef).toBeUndefined();
    expect(byId.get("claude-opus-4-8")?.capabilities).toBeUndefined();

    expect(byId.get("codex-auto-review")?.canonicalRef).toBeUndefined();
    expect(byId.get("codex-auto-review")?.maker).toBe("openai");

    expect(byId.get("claude-opus-5-5")?.canonicalRef).toBe("anthropic/claude-opus-5-5");
    expect(byId.get("claude-opus-5-5")?.maker).toBeUndefined();

    expect(byId.get("local-custom")?.maker).toBeUndefined();
    expect(byId.get("proto-key")?.maker).toBeUndefined();
    expect(byId.get("gpt-oss-120b-medium")?.maker).toBeUndefined();
  });

  it("persists display-only maker into discovered-model-metadata during registerDiscoveredProviders", () => {
    clearDiscoveredModelMetadata();
    inputs.records = [record("router-a")];
    inputs.discovered = new Map([["router-a", [baseRow("claude-opus-4-8"), baseRow("local-custom")]]]);
    inputs.rawModels = new Map([
      [
        "router-a",
        [
          { id: "claude-opus-4-8", ownedBy: "anthropic" },
          { id: "local-custom", ownedBy: "local" },
        ],
      ],
    ]);
    inputs.enriched = new Map([
      [
        "router-a",
        [
          baseRow("claude-opus-4-8", { maker: "anthropic" }),
          baseRow("local-custom"),
        ],
      ],
    ]);

    try {
      pass();
      expect(getDiscoveredModelMetadata("router-a", "claude-opus-4-8")?.maker).toBe("anthropic");
      expect(getDiscoveredModelMetadata("router-a", "claude-opus-4-8")?.canonicalRef).toBeUndefined();
      expect(getDiscoveredModelMetadata("router-a", "local-custom")?.maker).toBeUndefined();
    } finally {
      inputs.records = [];
      inputs.discovered = new Map();
      inputs.rawModels = new Map();
      inputs.enriched = new Map();
      clearDiscoveredModelMetadata();
    }
  });
});
