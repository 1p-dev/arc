import { beforeEach, describe, expect, it, vi } from "vitest";

const probeProviderAccount = vi.hoisted(() => vi.fn());
vi.mock("../../agents/providers/account-probe.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeProviderAccount,
}));
const row = (id: string, cost: number) => ({
  provider: "anthropic",
  id,
  name: id,
  input: ["text"],
  cost: { input: cost, output: cost },
});
vi.mock("../../agents/model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadModelCatalog: async () => [row("claude-newest", 5), row("claude-cheap", 1)],
}));
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ensureAuthProfileStore: () => ({
    version: 1,
    profiles: { "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant-test" } }, // secret-scan-ok: inert fixture
  }),
}));

import { runAuthProbes } from "./list.probe.js";

const run = async () =>
  (
    await runAuthProbes({
      cfg: {},
      providers: ["anthropic"],
      modelCandidates: ["anthropic/claude-newest"],
      options: { timeoutMs: 1000, concurrency: 1, maxTokens: 16 },
    })
  ).results;

describe("the account check on a model the account refuses", () => {
  beforeEach(() => {
    probeProviderAccount.mockReset();
  });

  it("checks the account once more on the model the web app's Test uses", async () => {
    probeProviderAccount.mockImplementation(async ({ provider, model }: { provider: string; model: string }) =>
      model === "claude-newest"
        ? { provider, model: `${provider}/${model}`, status: "unknown", reason: "model_not_found", latencyMs: 1 }
        : { provider, model: `${provider}/${model}`, status: "ok", latencyMs: 1 },
    );
    expect(await run()).toMatchObject([{ profileId: "anthropic:key", status: "ok", model: "anthropic/claude-cheap" }]);
    expect(probeProviderAccount.mock.calls.map(([params]) => params.profileId)).toEqual([
      "anthropic:key",
      "anthropic:key",
    ]);
  });

  it("reports any other failure as it is", async () => {
    probeProviderAccount.mockResolvedValue({
      provider: "anthropic",
      model: "anthropic/claude-newest",
      status: "auth",
      reason: "auth",
      latencyMs: 1,
    });
    expect(await run()).toMatchObject([{ status: "auth", model: "anthropic/claude-newest" }]);
    expect(probeProviderAccount).toHaveBeenCalledTimes(1);
  });
});
