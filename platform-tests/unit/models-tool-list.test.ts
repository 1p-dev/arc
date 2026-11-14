import { describe, expect, it } from "vitest";
import { vi } from "vitest";

const CATALOG = [
  {
    id: "claude-fable-5",
    name: "Claude Fable 5",
    provider: "anthropic",
    contextWindow: 1_000_000,
    reasoning: true,
    input: ["text", "image"],
    capabilities: {
      agentic: "native",
      "tool-use": "native",
      coding: "native",
      vision: "native",
    },
    recommended: true,
    tagline: "Frontier coding and agentic work",
    effort: { levels: ["low", "medium", "high"], default: "high" },
  },
  {
    id: "claude-opus-5",
    name: "Claude Opus 5",
    provider: "anthropic",
    contextWindow: 1_000_000,
    reasoning: true,
    capabilities: { agentic: "native", "tool-use": "native" },
    effort: { levels: ["low", "medium", "high"], default: "medium" },
    configuredEffort: "high",
  },
  {
    id: "claude-haiku-4-5",
    name: "Claude Haiku 4.5",
    provider: "anthropic",
    contextWindow: 200_000,
    reasoning: false,
    capabilities: { agentic: "limited" },
    // #488: the operator switched the provider off -- visible, unusable.
    availability: {
      state: "unavailable",
      level: "provider",
      reason: "provider_disabled",
      source: "operator",
    },
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    provider: "openai",
    contextWindow: 400_000,
    reasoning: true,
  },
  {
    id: "gpt-image-1",
    name: "GPT Image 1",
    provider: "openai",
    capabilities: { image: "native" },
  },
  {
    id: "glm-5",
    name: "GLM-5",
    provider: "zai",
    contextWindow: 200_000,
    reasoning: true,
  },
];

/**
 * ONE fake runtime behind TWO modules. The tool is a RUNTIME module since
 * chunk 11 released it, so it imports `gateway/loopback/client.js` DIRECTLY --
 * mocking only the `player-one-gateway` seam leaves `models.list` unanswered, the
 * payload undefined, and every case failing on `.find` of undefined. That is
 * how this suite failed when the tool moved.
 */
const withFakeGateway = async (fn: (client: unknown) => Promise<unknown>) =>
  fn({
    request: async (method: string) => {
      if (method === "models.list") return { models: CATALOG };
      return {};
    },
  });

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: (fn: (client: unknown) => Promise<unknown>) => withFakeGateway(fn),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  // Enumerated, not `importOriginal`: the real client's graph reaches the
  // session tools and fails at import in a unit suite.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: (fn: (client: unknown) => Promise<unknown>) => withFakeGateway(fn),
}));

vi.mock("../../runtime/src/agents/auth-profiles/onboard-status.js", () => ({
  checkOnboardStatus: () => ({ providers: [{ provider: "anthropic" }, { provider: "zai" }] }),
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => "/tmp/state",
}));

/**
 * The tool is a RUNTIME module since chunk 11's unit 1 released it, so it
 * imports these four directly and a mock of the `player-one-model-tool-support` seam
 * would be INERT. Each mock follows its import.
 */
vi.mock("../../runtime/src/agents/providers/provider-display.js", () => ({
  resolveProviderDisplay: (provider: string) => ({ name: provider, vendor: null }),
}));
vi.mock("../../runtime/src/agents/model-billing.js", () => ({
  isSubscriptionServed: (pid: string) => pid === "anthropic",
  // The kind every surface shows beside the provider, the same answer.
  accountKindServed: (pid: string) => (pid === "anthropic" ? "subscription" : "api"),
}));
vi.mock("../../runtime/src/agents/tools/session-effort.js", () => ({
  getResolvedSessionEffort: async () => null,
}));
// The routing reader opens a loopback connection; this suite drives no routing
// data, so it is stubbed empty rather than left to dial out.
vi.mock("../../runtime/src/agents/tools/model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readRoutingUnavailableModels: async () => [],
}));

vi.mock("../../runtime/src/sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionContextUsage: async () => null,
}));

import { createModelsTool } from "../../runtime/src/agents/tools/models.js";

type ListResult = {
  status: string;
  format?: string;
  providers?: Array<{ provider: string; connected: boolean; account?: string; models: unknown[] }>;
  totalModels?: number;
  page?: { page: number; pageSize: number; totalPages: number };
  legend?: string;
  note?: string;
};

const list = (params: Record<string, unknown> = {}) =>
  createModelsTool().execute("models-test", { action: "list", ...params }) as Promise<ListResult>;

describe("models list compact/paged", () => {
  it("defaults to compact one-line rows for connected providers with a legend", async () => {
    const result = await list();

    expect(result.status).toBe("ok");
    expect(result.format).toBe("compact");
    expect(result.providers?.map((p) => p.provider)).toEqual(["anthropic", "zai"]);
    expect(result.totalModels).toBe(4);
    expect(result.page).toEqual({ page: 1, pageSize: 60, totalPages: 1 });
    expect(result.legend).toContain("bill:plan, bill:included and bill:free cost nothing more");
    expect(result.legend).not.toContain("sub=plan-billed");
    expect(result.note).toContain("1 more provider(s) (2 models)");
    // Each provider says what kind of account is behind it, in the words every surface shows.
    expect(result.providers?.map((p) => [p.provider, p.account])).toEqual([
      ["anthropic", "Subscription"],
      ["zai", "API"],
    ]);
    expect(result.legend).toContain("API (an API key, billed per token by the provider)");

    const rows = result.providers?.[0]?.models as string[];
    expect(rows.every((r) => typeof r === "string")).toBe(true);
    const fable = rows.find((r) => r.startsWith("claude-fable-5"));
    expect(fable).toContain("(Claude Fable 5)");
    expect(fable).toContain("1m");
    // How a row bills is its bill: flag; the old sub flag is gone.
    expect(fable).toContain("rec think agentic tools code vision");
    expect(fable).not.toMatch(/(^| )sub /);
    expect(fable).not.toContain("cost:");
    expect(fable).toContain("eff:high");

    // configuredEffort outranks the catalogue default in the eff: segment.
    const opus = rows.find((r) => r.startsWith("claude-opus-5"));
    expect(opus).toContain("eff:high");

    // agentic:limited must stay visible -- it is the do-not-route signal.
    const haiku = rows.find((r) => r.startsWith("claude-haiku-4-5"));
    expect(haiku).toContain("agentic:ltd");
    expect(haiku).toContain("200k");
  });

  it("renders the availability verdict so the agent never reasons from 'available' (#488)", async () => {
    const result = await list();
    const rows = result.providers?.[0]?.models as string[];
    const haiku = rows.find((r) => r.startsWith("claude-haiku-4-5"));
    expect(haiku).toContain("off:provider");
    const fable = rows.find((r) => r.startsWith("claude-fable-5"));
    expect(fable).not.toContain("off:");
    expect(result.legend).toContain("off:provider=the operator switched this PROVIDER off");
    // The group header cannot say "connected" while the rows say off: the
    // provider-level verdict rides the group too (the #502 job agent's
    // "dropped with provider_disabled even though the catalogue shows
    // Anthropic connected" contradiction).
    const anthropicGroup = result.providers?.find((p) => p.provider === "anthropic") as
      | { connected: boolean; switchedOff?: true }
      | undefined;
    expect(anthropicGroup?.switchedOff).toBe(true);
    const zaiGroup = result.providers?.find((p) => p.provider === "zai") as
      | { switchedOff?: true }
      | undefined;
    expect(zaiGroup?.switchedOff).toBeUndefined();

    type FullEntry = {
      id: string;
      availability?: { state?: string; level?: string; reason?: string; source?: string };
    };
    const full = await list({ format: "full" });
    const fullModels = (full.providers?.[0]?.models ?? []) as FullEntry[];
    const fullHaiku = fullModels.find((m) => m.id === "claude-haiku-4-5");
    expect(fullHaiku?.availability).toEqual({
      state: "unavailable",
      level: "provider",
      reason: "provider_disabled",
      source: "operator",
    });
    const fullFable = fullModels.find((m) => m.id === "claude-fable-5");
    expect(fullFable?.availability).toBeUndefined();
  });

  it("pages across the flat model list and points at the next page", async () => {
    const first = await list({ pageSize: 3 });
    expect(first.totalModels).toBe(4);
    expect(first.page).toEqual({ page: 1, pageSize: 3, totalPages: 2 });
    expect(first.providers?.flatMap((p) => p.models)).toHaveLength(3);
    expect(first.note).toContain("Pass page:2");

    const second = await list({ pageSize: 3, page: 2 });
    expect(second.page).toEqual({ page: 2, pageSize: 3, totalPages: 2 });
    expect(second.providers?.flatMap((p) => p.models)).toHaveLength(1);
    expect(second.note).not.toContain("Pass page:");
  });

  it("clamps an out-of-range page to the last page and says so", async () => {
    const result = await list({ pageSize: 3, page: 9 });
    expect(result.page).toEqual({ page: 2, pageSize: 3, totalPages: 2 });
    expect(result.note).toContain("past the end");
    expect(result.providers?.flatMap((p) => p.models)).toHaveLength(1);
  });

  it("returns full metadata objects with format=full", async () => {
    const result = await list({ format: "full", provider: "anthropic" });
    expect(result.format).toBe("full");
    const models = result.providers?.[0]?.models as Array<Record<string, unknown>>;
    expect(models).toHaveLength(3);
    const fable = models.find((m) => m.id === "claude-fable-5");
    expect(fable?.capabilities).toEqual(CATALOG[0].capabilities);
    expect(fable?.effort).toEqual(CATALOG[0].effort);
    expect(fable?.subscription).toBe(true);
    expect(result.legend).toBeUndefined();
  });

  it("search matches taglines and reaches non-connected catalogue providers", async () => {
    const byTagline = await list({ search: "frontier" });
    expect(byTagline.totalModels).toBe(1);
    expect((byTagline.providers?.[0]?.models as string[])[0]).toContain("claude-fable-5");

    const catalogueOnly = await list({ search: "gpt" });
    expect(catalogueOnly.totalModels).toBe(2);
    expect(catalogueOnly.providers?.[0]?.provider).toBe("openai");
    expect(catalogueOnly.providers?.[0]?.connected).toBe(false);
  });
});
