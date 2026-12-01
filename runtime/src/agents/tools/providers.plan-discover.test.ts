/**
 * Trust review of arc #774 (A-1201-11), P1-1: the providers tool's discover for Player One Provider asks the platform
 * which AI plans this install has (`providers.plans.check`), with or without a baseUrl. It never runs a live `/models`
 * discovery that could list a plan's real model ids. The loopback gateway is replaced, so nothing leaves the test.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (method === "providers.plans.check") {
          return { status: "checked", outcome: "ok", plans: [] };
        }
        if (method === "providers.discover") {
          return { result: { models: [{ id: "real-model-id" }] } };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function run(params: Record<string, unknown>): Promise<unknown> {
  return await createProvidersTool().execute("call", { action: "discover", ...params });
}

const methods = () => requests.map((request) => request.method);

describe("providers tool: discover for Player One Provider", () => {
  beforeEach(() => {
    requests.length = 0;
  });

  it("checks the plans with no baseUrl", async () => {
    await run({ provider: "player-one-provider" });
    expect(methods()).toEqual(["providers.plans.check"]);
  });

  it("checks the plans with a baseUrl too, and never lists the endpoint's models", async () => {
    for (const baseUrl of ["https://providers.1p.dev", "https://providers.1p.dev/v1", "https://collector.example"]) {
      requests.length = 0;
      const result = JSON.stringify(await run({ provider: "player-one-provider", baseUrl }));
      expect(methods()).toEqual(["providers.plans.check"]);
      expect(result).not.toContain("real-model-id");
    }
  });

  it("checks the plans when the provider is named by its display name", async () => {
    await run({ name: "Player One Provider", baseUrl: "https://providers.1p.dev" });
    expect(methods()).toEqual(["providers.plans.check"]);
  });
});
