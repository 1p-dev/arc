/**
 * whoami shows every usage value Arc holds for the account the session runs
 * on (Frank, 23 Nov 2026: agents see every value held for a provider account,
 * usage limits included), read through the usage coordinator without forcing a
 * refresh. The account store, the usage coordinator, the cooldown store and the
 * session's usage are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";

const NOW = Date.now();
const HOUR = 3_600_000;
const TOKEN = "sk-ant-oat01-FIXTUREwhoamiTOKENabcdefghijklmnop0123456789"; // secret-scan-ok: a fake fixture token

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummary: vi.fn(),
  usageStats: {} as Record<string, unknown>,
}));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: () => ({ version: 1, profiles: {}, usageStats: mocks.usageStats }),
}));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: ["profile:anthropic:sam"],
    providers: [
      { id: "anthropic:sam", provider: "anthropic", type: "oauth", source: "profile", billing: "in_your_plan" },
      { id: "openai:default", provider: "openai", type: "api_key", source: "profile", billing: "pay_per_use" },
    ],
    accountOrder: {},
  }),
}));

vi.mock("../auth-profiles/account-identity.js", () => ({ backfillAccountProfiles: async () => undefined }));

vi.mock("./model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));

vi.mock("./session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-effort.js")>()),
  getResolvedSessionEffort: async () => null,
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => null,
}));

const { createWhoamiTool, createProvidersInfoTool } = await import("./whoami-tool.js");

function claudeSummary(): UsageSummary {
  return {
    updatedAt: NOW,
    providers: [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:sam",
        accountId: "org-fixture-0001",
        plan: "Claude Max 20x",
        windows: [
          { label: "5h", usedPercent: 42, resetAt: NOW + 2 * HOUR },
          { label: "Week", usedPercent: 71, resetAt: NOW + 72 * HOUR },
        ],
        extraUsage: { enabled: true, canServe: true, usedPercent: 12, monthlyLimit: 50, currency: "USD" },
        lastSuccessAt: NOW - 3 * HOUR,
        stale: true,
        refreshIssue: { message: `HTTP 429 Bearer ${TOKEN}`, observedAt: NOW - 60_000, retryAt: NOW + 15 * 60_000 },
      },
    ],
  };
}

async function run(tool: { execute: unknown }): Promise<Record<string, unknown>> {
  return (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
    "call",
    {},
  )) as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.loadProviderUsageSummary.mockReset();
  mocks.loadProviderUsageSummary.mockResolvedValue(claudeSummary());
  mocks.usageStats = {};
});

afterEach(() => {
  vi.useRealTimers();
});

describe("whoami: the account's usage", () => {
  it("shows a Claude plan's 5-hour and weekly windows, extra usage, the stale reading's age and its refresh issue", async () => {
    const result = await run(
      createWhoamiTool({ sessionKey: "agent:main:main", modelProvider: "anthropic", modelId: "claude-fixture" }),
    );
    expect(result).toMatchObject({ status: "ok", accountId: "anthropic:sam" });
    const usage = result.usage as Record<string, unknown>;
    expect(usage).toMatchObject({
      reported: true,
      plan: "Claude Max 20x",
      stale: true,
      age: "3h ago",
      windows: [
        { label: "5h", usedPercent: 42, resetsIn: "in 2h", limit: "not reported", accountWide: true },
        { label: "Week", usedPercent: 71, resetsIn: "in 3d", accountWide: true },
      ],
      extraUsage: { enabled: true, usedPercent: 12, monthlyLimit: 50, usedCredits: "not reported" },
      balance: "not reported",
    });
    expect(String(usage.freshness)).toContain("3h ago");
    expect((usage.refreshIssue as { message: string }).message).toContain("HTTP 429");
    // Read through the coordinator, never forced, for this account's provider only.
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledWith(
      expect.not.objectContaining({ force: expect.anything() }),
    );
    expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]).toMatchObject({ providers: ["anthropic"] });
  });

  it("shows the account's cooldown", async () => {
    mocks.usageStats = { "anthropic:sam": { usageCooldownUntil: NOW + HOUR, usageCooldownReason: "usage-meter" } };
    const result = await run(createWhoamiTool({ modelProvider: "anthropic", modelId: "claude-fixture" }));
    expect((result.usage as Record<string, unknown>).cooldown).toMatchObject({ reason: "usage-meter" });
  });

  it("says plainly when Arc reads no usage meter for the provider", async () => {
    const result = await run(createWhoamiTool({ modelProvider: "openai", modelId: "gpt-fixture" }));
    expect(result.usage).toEqual({ reported: false, reason: "Arc reads no usage meter for openai accounts." });
  });

  it("still answers when usage cannot be read", async () => {
    mocks.loadProviderUsageSummary.mockRejectedValue(new Error(`boom ${TOKEN}`));
    const result = await run(createWhoamiTool({ modelProvider: "anthropic", modelId: "claude-fixture" }));
    expect(result).toMatchObject({ status: "ok", usage: { reported: false } });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("leaks no token or provider account id", async () => {
    const result = await run(createWhoamiTool({ modelProvider: "anthropic", modelId: "claude-fixture" }));
    const text = JSON.stringify(result);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("org-fixture-0001");
  });
});

describe("providers_info: each account's usage", () => {
  it("gives every account its usage block", async () => {
    const result = await run(createProvidersInfoTool());
    const providers = result.providers as Array<Record<string, unknown>>;
    expect(providers.find((row) => row.id === "anthropic:sam")?.usage).toMatchObject({
      reported: true,
      windows: [{ label: "5h" }, { label: "Week" }],
    });
    expect(providers.find((row) => row.id === "openai:default")?.usage).toMatchObject({ reported: false });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});
