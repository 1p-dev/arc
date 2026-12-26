import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionContextUsageMock, getResolvedSessionEffortMock, ROUTING_UNAVAILABLE } =
  vi.hoisted(() => ({
    getSessionContextUsageMock: vi.fn(),
    getResolvedSessionEffortMock: vi.fn(),
    ROUTING_UNAVAILABLE: [
      { modelKey: "openai-codex/gpt-5.6-terra", reason: "operator_ignored" as const },
    ],
  }));

// Doubles follow the code: whoami moved into the runtime and imports these
// modules directly, so a double on the seam it no longer uses is inert.
vi.mock("../../runtime/src/sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionContextUsage: getSessionContextUsageMock,
}));

vi.mock("../../runtime/src/agents/tools/session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getResolvedSessionEffort: getResolvedSessionEffortMock,
}));

vi.mock("../../runtime/src/agents/providers/provider-display.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveProviderDisplay: () => ({ name: "ChatGPT", vendor: "OpenAI" }),
}));

// `player-one-model-tool-support` was one seam over three runtime modules; the
// routing readers land here.
vi.mock("../../runtime/src/agents/tools/model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // The same rows this file's loopback mock serves for `routing.get`. The
  // reader lives behind the seam now and imports the runtime's loopback client
  // directly, so that mock no longer intercepts it -- and an empty stub here
  // would silently turn every "skipped" expectation into "eligible".
  readRoutingUnavailableModels: async () => ROUTING_UNAVAILABLE,
}));

// The backfill moved to the runtime in chunk 11 unit 3 and `whoami` reaches it
// through the seam, so the double has to name the seam. Doubled against the old
// module specifier it is inert, and the real backfill runs.
vi.mock("../../runtime/src/agents/auth-profiles/account-identity.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  backfillAccountProfiles: vi.fn(),
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => "<state-dir>",
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) =>
        method === "routing.get" ? { unavailable: ROUTING_UNAVAILABLE } : {},
    }),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

import { createWhoamiTool } from "../../runtime/src/agents/tools/whoami-tool.js";

const staleSessionUsage = {
  model: "grok-4.5",
  modelProvider: "xai",
  modelOverride: "grok-4.5",
  providerOverride: "xai",
  authProfileId: null,
  thinkingLevel: "low",
  fastMode: false,
  contextWindow: 256_000,
  pct: 10,
  bucket: "ok",
};

describe("whoami current-run identity", () => {
  beforeEach(() => {
    getSessionContextUsageMock.mockReset();
    getSessionContextUsageMock.mockResolvedValue(staleSessionUsage);
    getResolvedSessionEffortMock.mockReset();
    getResolvedSessionEffortMock.mockResolvedValue({
      thinkingLevel: "max",
      isOverride: false,
    });
  });

  it("prefers the model attempt that is executing the tool over stale session state", async () => {
    const tool = createWhoamiTool({
      sessionKey: "agent:main:aa:test-session",
      modelProvider: "openai-codex",
      modelId: "gpt-5.6-terra",
    });

    const result = await tool.execute("call_test", {});

    expect(result).toMatchObject({
      status: "ok",
      model: "gpt-5.6-terra",
      provider: "openai-codex",
      automaticRouting: {
        status: "skipped",
        reason: "operator_ignored",
        manualSelectionAvailable: false,
      },
      thinkingLevel: "max",
      thinkingLevelIsOverride: false,
    });
  });

  it("falls back to session selection when there is no active model context", async () => {
    const tool = createWhoamiTool({ sessionKey: "agent:main:aa:test-session" });

    const result = await tool.execute("call_test", {});

    expect(result).toMatchObject({
      status: "ok",
      model: "grok-4.5",
      provider: "xai",
      automaticRouting: { status: "eligible" },
    });
  });

  it("never leaks the previous model window mid-turn after switching to an unknown-window model", async () => {
    getSessionContextUsageMock.mockResolvedValue({
      model: "claude-opus-5",
      modelProvider: "anthropic",
      modelOverride: "mystery-private-llm",
      providerOverride: "custom-local",
      usageModel: "claude-opus-5",
      usageModelProvider: "anthropic",
      measuredOnEffective: false,
      authProfileId: null,
      thinkingLevel: null,
      fastMode: false,
      contextWindow: 1_000_000,
      contextWindowSource: "usage-model-policy",
      dispatchContextWindow: 200_000,
      dispatchContextWindowEstimated: true,
      pct: 40.2,
      bucket: "ok",
    });

    const tool = createWhoamiTool({
      sessionKey: "agent:main:aa:test-switch-unknown",
      modelProvider: "custom-local",
      modelId: "mystery-private-llm",
    });

    const result = (await tool.execute("call_switch", {})) as Record<string, unknown>;
    expect(result).toMatchObject({
      status: "ok",
      model: "mystery-private-llm",
      provider: "custom-local",
      contextWindow: 200_000,
      contextWindowEstimated: true,
      contextPct: null,
      contextBucket: "unknown",
    });
    expect(String(result.note ?? "")).toContain("Model switched to mystery-private-llm");
    expect(String(result.note ?? "")).toContain("estimated default");
  });
});
