import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { usageHandlers } from "./usage.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn(),
  reconcileProviderUsageCooldowns: vi.fn(),
}));

vi.mock("../../infra/provider-usage.js", () => ({
  loadProviderUsageSummaryCached: mocks.loadProviderUsageSummaryCached,
}));

vi.mock("../../agents/cooldown/reconcile.js", () => ({
  reconcileProviderUsageCooldowns: mocks.reconcileProviderUsageCooldowns,
}));

const SUMMARY: UsageSummary = {
  updatedAt: 1_700_000_000_000,
  providers: [
    {
      provider: "openai-codex",
      displayName: "ChatGPT",
      profileId: "openai-codex:default",
      windows: [{ label: "Week", usedPercent: 10, resetAt: 1_700_100_000_000 }],
    },
  ],
};

async function invokeUsageStatus(params: Record<string, unknown> = {}) {
  const respond = vi.fn();
  const warn = vi.fn();
  await usageHandlers["usage.status"]({
    params,
    respond,
    context: { logGateway: { warn } },
  } as unknown as Parameters<(typeof usageHandlers)["usage.status"]>[0]);
  return { respond, warn };
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as Record<string, unknown>).__usageStatusWarmedUp = true;
  mocks.loadProviderUsageSummaryCached.mockResolvedValue(SUMMARY);
  mocks.reconcileProviderUsageCooldowns.mockResolvedValue([]);
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__usageStatusWarmedUp;
});

describe("usage.status cooldown reconciliation", () => {
  it("reconciles live usage before returning the summary", async () => {
    const { respond, warn } = await invokeUsageStatus({ force: true });

    expect(mocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: true });
    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(SUMMARY);
    expect(mocks.reconcileProviderUsageCooldowns.mock.invocationCallOrder[0]).toBeLessThan(
      respond.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).not.toHaveBeenCalled();
  });

  it("still returns usage when cooldown persistence fails", async () => {
    mocks.reconcileProviderUsageCooldowns.mockRejectedValue(new Error("write failed"));

    const { respond, warn } = await invokeUsageStatus();

    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("provider cooldown reconciliation failed"),
    );
  });
});
