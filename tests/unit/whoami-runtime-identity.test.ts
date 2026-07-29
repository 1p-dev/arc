import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionContextUsageMock, getResolvedSessionEffortMock } = vi.hoisted(() => ({
  getSessionContextUsageMock: vi.fn(),
  getResolvedSessionEffortMock: vi.fn(),
}));

vi.mock("../../plugin/src/session-context-usage.js", () => ({
  getSessionContextUsage: getSessionContextUsageMock,
}));

vi.mock("../../plugin/src/tools/session-effort.js", () => ({
  getResolvedSessionEffort: getResolvedSessionEffortMock,
}));

vi.mock("../../plugin/src/onboard-auth.js", () => ({
  checkOnboardStatus: () => ({ hasCredentials: false, providers: [] }),
  backfillAccountProfiles: vi.fn(),
}));

vi.mock("../../plugin/src/openclaw-paths.js", () => ({
  getStateDir: () => "<state-dir>",
}));

vi.mock("../../plugin/src/provider-display.js", () => ({
  resolveProviderDisplay: () => ({ name: "ChatGPT", vendor: "OpenAI" }),
}));

vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) =>
        method === "routing.get"
          ? {
              unavailable: [
                {
                  modelKey: "openai-codex/gpt-5.6-terra",
                  reason: "operator_ignored",
                },
              ],
            }
          : {},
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
