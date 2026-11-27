import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { usageHandlers } from "./usage.js";

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummaryCached: vi.fn(),
  reconcileProviderUsageCooldowns: vi.fn(),
  antigravityUsageEntries: vi.fn(),
}));

vi.mock("../../agents/harnesses/sign-in.js", () => ({
  harnessSignIns: () => [["antigravity", { usageEntries: mocks.antigravityUsageEntries }]],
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
  mocks.loadProviderUsageSummaryCached.mockResolvedValue(SUMMARY);
  mocks.reconcileProviderUsageCooldowns.mockResolvedValue([]);
  mocks.antigravityUsageEntries.mockReturnValue([]);
});

describe("usage.status first-boot behavior", () => {
  it("returns live usage on the very first call without a globalThis warm-up skip", async () => {
    expect("__usageStatusWarmedUp" in globalThis).toBe(false);

    const { respond, warn } = await invokeUsageStatus();

    expect(mocks.loadProviderUsageSummaryCached).toHaveBeenCalledWith({ force: false });
    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).not.toHaveBeenCalled();
    expect("__usageStatusWarmedUp" in globalThis).toBe(false);
  });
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
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("provider cooldown reconciliation failed"));
  });
});

describe("usage.status and Antigravity CLI sign-ins", () => {
  const SIGN_IN = {
    provider: "antigravity",
    displayName: "Google · pc",
    windows: [{ label: "Gemini Models · Week", usedPercent: 55, resetAt: 1_700_200_000_000, accountWide: false }],
    lastSuccessAt: 1_699_999_000_000,
    signIn: { harness: "antigravity", nodeId: "node-pc", computerName: "pc", agentIds: ["agy-pc"] },
  };

  it("adds each sign-in's entry after the accounts, leaves every other entry as it was, and hides it from the reconciler", async () => {
    mocks.antigravityUsageEntries.mockReturnValue([SIGN_IN]);

    const { respond } = await invokeUsageStatus();

    expect(mocks.reconcileProviderUsageCooldowns).toHaveBeenCalledWith(SUMMARY);
    expect(respond).toHaveBeenCalledWith(true, { ...SUMMARY, providers: [...SUMMARY.providers, SIGN_IN] }, undefined);
  });

  it("still answers the accounts when the sign-ins cannot be read", async () => {
    mocks.antigravityUsageEntries.mockImplementation(() => {
      throw new Error("db closed");
    });

    const { respond, warn } = await invokeUsageStatus();

    expect(respond).toHaveBeenCalledWith(true, SUMMARY, undefined);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("antigravity usage entries unavailable"));
  });
});
