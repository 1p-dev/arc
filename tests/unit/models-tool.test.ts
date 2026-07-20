import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../plugin/src/gateway-loopback.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "sessions.patch") {
          return {
            entry: { thinkingLevel: params.thinkingLevel ?? "medium" },
            resolved: { modelProvider: "anthropic", model: "claude-opus-4-8" },
          };
        }
        if (method === "models.list") {
          return {
            models: [
              {
                id: "claude-opus-4-8",
                provider: "anthropic",
                contextWindow: 200_000,
                effort: { levels: ["low", "medium", "high", "max"], default: "high" },
              },
            ],
          };
        }
        return {};
      },
    }),
}));

vi.mock("../../plugin/src/onboard-auth.js", () => ({
  checkOnboardStatus: () => ({ providers: [] }),
}));
vi.mock("../../plugin/src/session-context-usage.js", () => ({
  getSessionContextUsage: async () => ({
    modelProvider: "anthropic",
    model: "claude-sonnet-4-6",
    effective: 10_000,
  }),
}));
vi.mock("../../plugin/src/provider-display.js", () => ({
  resolveProviderDisplay: (provider: string) => ({ name: provider }),
}));
vi.mock("../../plugin/src/openclaw-paths.js", () => ({ getStateDir: () => "state" }));
vi.mock("../../plugin/src/tools/model-billing.js", () => ({
  isSubscriptionServed: () => false,
}));

import { createModelsTool } from "../../plugin/src/tools/models.js";

type Result = Record<string, unknown>;

const run = (params: Record<string, unknown>): Promise<Result> =>
  (createModelsTool({ sessionKey: "agent:main:test" }).execute as (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<Result>)("call_test", params);

describe("models tool switching", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("reveals each model's supported thinking levels", async () => {
    const result = await run({ action: "list" });
    const providers = result.providers as Array<{ models: Array<{ effort?: { levels?: string[] } }> }>;

    expect(providers[0]?.models[0]?.effort?.levels).toEqual(["low", "medium", "high", "max"]);
  });

  it("changes the thinking level without requiring a model change", async () => {
    const result = await run({ action: "switch", thinkingLevel: "high" });

    expect(requests[0]).toEqual({
      method: "sessions.patch",
      params: {
        key: "agent:main:test",
        thinkingLevel: "high",
        rejectUnsupportedThinkingLevel: true,
      },
    });
    expect(result.status).toBe("ok");
    expect(result.thinkingLevel).toBe("high");
  });

  it("changes model and thinking level atomically", async () => {
    await run({
      action: "switch",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "max",
    });

    expect(requests[0]?.params).toEqual({
      key: "agent:main:test",
      model: "anthropic/claude-opus-4-8",
      thinkingLevel: "max",
      rejectUnsupportedThinkingLevel: true,
    });
  });

  it("clears the thinking override with default", async () => {
    await run({ action: "switch", thinkingLevel: "default" });

    expect(requests[0]?.params).toEqual({
      key: "agent:main:test",
      thinkingLevel: null,
    });
  });
});
