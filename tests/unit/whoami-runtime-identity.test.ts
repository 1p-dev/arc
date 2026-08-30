import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionContextUsageMock, getResolvedSessionEffortMock, ROUTING_UNAVAILABLE } =
  vi.hoisted(() => ({
    getSessionContextUsageMock: vi.fn(),
    getResolvedSessionEffortMock: vi.fn(),
    ROUTING_UNAVAILABLE: [
      { modelKey: "openai-codex/gpt-5.6-terra", reason: "operator_ignored" as const },
    ],
  }));

vi.mock("easy/plugin-sdk/easy-session-index", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionContextUsage: getSessionContextUsageMock,
}));

vi.mock("easy/plugin-sdk/easy-model-tool-support", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getResolvedSessionEffort: getResolvedSessionEffortMock,
  resolveProviderDisplay: () => ({ name: "ChatGPT", vendor: "OpenAI" }),
  // The same rows this file's loopback mock serves for `routing.get`. The
  // reader lives behind the seam now and imports the gateway's loopback client
  // directly, so that mock no longer intercepts it -- and an empty stub here
  // would silently turn every "skipped" expectation into "eligible".
  readRoutingUnavailableModels: async () => ROUTING_UNAVAILABLE,
}));

// The backfill moved to the gateway in chunk 11 unit 3 and `whoami` reaches it
// through the seam, so the double has to name the seam. Doubled against the old
// module specifier it is inert, and the real backfill runs.
vi.mock("easy/plugin-sdk/easy-auth-accounts", () => ({
  backfillAccountProfiles: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-paths", () => ({
  getStateDir: () => "<state-dir>",
}));

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) =>
        method === "routing.get" ? { unavailable: ROUTING_UNAVAILABLE } : {},
    }),
}));

import { createWhoamiTool } from "../../plugin/src/tools/whoami.js";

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
        manualSelectionAvailable: true,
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
});
