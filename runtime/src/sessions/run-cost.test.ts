import { beforeEach, describe, expect, it, vi } from "vitest";

const updates: Array<{ storePath: string; sessionKey: string; patch: unknown }> = [];
let entry: { estimatedCostUsd?: number } | null = { estimatedCostUsd: 0.5 };

vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  resolveStorePath: () => "/tmp/store",
  updateSessionStoreEntry: async (params: {
    storePath: string;
    sessionKey: string;
    update: (entry: unknown) => Promise<unknown>;
  }) => {
    if (!entry) {
      return null;
    }
    const patch = await params.update(entry);
    updates.push({ storePath: params.storePath, sessionKey: params.sessionKey, patch });
    return { ...entry, ...(patch as object) };
  },
}));

vi.mock("../utils/usage-format.js", () => ({
  resolveModelCostConfig: (params: { accountPlan?: boolean }) =>
    params.accountPlan ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: 1, output: 2 },
  estimateUsageCost: (params: { usage: { input: number; output: number }; cost: { input: number; output: number } }) =>
    (params.usage.input * params.cost.input + params.usage.output * params.cost.output) / 1_000_000,
}));

const { addHandedOverRunCost } = await import("./run-cost.js");

const usage = { input: 1_000_000, output: 500_000, total: 1_500_000 };

/**
 * A run that hands its turn over (a mid-turn switch or failover) throws, and
 * only the run that ends the turn is persisted. Its calls are added here.
 */
describe("addHandedOverRunCost", () => {
  beforeEach(() => {
    updates.length = 0;
    entry = { estimatedCostUsd: 0.5 };
  });

  it("adds the handed-over calls' cost to the session, priced at the model that made them", async () => {
    const added = await addHandedOverRunCost({
      cfg: {},
      agentId: "main",
      sessionKey: "agent:main:main",
      usage,
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(added).toBe(2);
    expect(updates).toEqual([
      { storePath: "/tmp/store", sessionKey: "agent:main:main", patch: { estimatedCostUsd: 2.5 } },
    ]);
  });

  it("adds nothing for a plan account, no usage or no session", async () => {
    await addHandedOverRunCost({
      cfg: {},
      agentId: "main",
      sessionKey: "agent:main:main",
      usage,
      provider: "anthropic",
      model: "claude-opus-5-5",
      accountPlan: true,
    });
    await addHandedOverRunCost({ cfg: {}, agentId: "main", sessionKey: "k", provider: "p", model: "m" });
    await addHandedOverRunCost({ cfg: {}, agentId: "main", usage, provider: "p", model: "m" });
    expect(updates).toEqual([]);
  });

  it("never throws when the session is gone", async () => {
    entry = null;
    await expect(
      addHandedOverRunCost({ cfg: {}, agentId: "main", sessionKey: "k", usage, provider: "p", model: "m" }),
    ).resolves.toBe(2);
  });
});
