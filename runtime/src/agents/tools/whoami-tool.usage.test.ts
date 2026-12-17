/**
 * whoami shows every usage value Arc holds for the account the session runs
 * on (Frank, 23 Nov 2026: agents see every value held for a provider account,
 * usage limits included): what the usage coordinator holds now, never waiting
 * on a read, and only for the session's own account. The account store, the
 * usage coordinator, the cooldown store and the session's usage are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";

const NOW = Date.now();
const HOUR = 3_600_000;
const TOKEN = "sk-ant-oat01-FIXTUREwhoamiTOKENabcdefghijklmnop0123456789"; // secret-scan-ok: a fake fixture token

const mocks = vi.hoisted(() => ({
  loadProviderUsageSummary: vi.fn(),
  peekProviderUsageSummary: vi.fn(),
  usageStats: {} as Record<string, unknown>,
  sessionAccount: undefined as string | undefined,
}));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
  peekProviderUsageSummary: mocks.peekProviderUsageSummary,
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
    lastGood: { anthropic: "anthropic:sam" },
  }),
}));

// whoami answers with usage only for the session's own account (sessions/session-account.ts, #200): the test
// session's row names `mocks.sessionAccount` as its chosen account, or none when it is unset.
vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-files.js")>()),
  loadSessionMeta: async () =>
    mocks.sessionAccount ? { authProfileOverride: mocks.sessionAccount, authProfileOverrideSource: "user" } : {},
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
  getSessionContextUsage: async () => (mocks.sessionAccount ? { authProfileId: mocks.sessionAccount } : null),
}));

const { createWhoamiTool, createProvidersInfoTool } = await import("./whoami-tool.js");

function claudeSnapshot(): ProviderUsageSnapshot {
  return {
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
    error: `HTTP 401 Authorization: Bearer ${TOKEN}`,
    refreshIssue: { message: `HTTP 429 Bearer ${TOKEN}`, observedAt: NOW - 60_000, retryAt: NOW + 15 * 60_000 },
  };
}

async function run(tool: { execute: unknown }): Promise<Record<string, unknown>> {
  return (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
    "call",
    {},
  )) as Record<string, unknown>;
}

const SESSION = { sessionKey: "agent:main:main", modelProvider: "anthropic", modelId: "claude-fixture" };

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.loadProviderUsageSummary.mockReset();
  // A read that never finishes: no tool may wait on it.
  mocks.loadProviderUsageSummary.mockReturnValue(new Promise(() => {}));
  mocks.peekProviderUsageSummary.mockReset();
  mocks.peekProviderUsageSummary.mockReturnValue({ warmProviders: ["anthropic"], providers: [claudeSnapshot()] });
  mocks.usageStats = {};
  mocks.sessionAccount = "anthropic:sam";
});

afterEach(async () => {
  vi.useRealTimers();
  // Let each test's deferred refresh run inside it, so none lands in the next test's counts.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

describe("whoami: the account's usage", () => {
  it("shows a Claude plan's 5-hour and weekly windows, extra usage, the stale reading's age and its refresh issue", async () => {
    const result = await run(createWhoamiTool(SESSION));
    expect(result).toMatchObject({ status: "ok", accountId: "anthropic:sam", accountSource: "session" });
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
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "never waits on a read, and refreshes only its own warm provider afterwards, never forced",
    async () => {
      mocks.peekProviderUsageSummary.mockReturnValue({ warmProviders: ["anthropic", "openai-codex"], providers: [] });
      const result = await run(createWhoamiTool(SESSION));
      expect(result.usage).toMatchObject({ reported: false, reason: expect.stringContaining("Not read yet") });
      await tick();
      expect(mocks.loadProviderUsageSummary).toHaveBeenCalledTimes(1);
      expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]).toMatchObject({ providers: ["anthropic"] });
      expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]?.force).toBeUndefined();
    },
  );

  it("does not show the last-served account's usage when the session has not resolved its own", async () => {
    mocks.sessionAccount = undefined;
    const result = await run(createWhoamiTool(SESSION));
    expect(result).toMatchObject({ accountId: "anthropic:sam", accountSource: "last-served" });
    expect(result.usage).toMatchObject({ reported: false, reason: expect.stringContaining("not reported") });
    expect(JSON.stringify(result)).not.toContain("Claude Max 20x");
  });

  it("shows the account's cooldown", async () => {
    mocks.usageStats = { "anthropic:sam": { usageCooldownUntil: NOW + HOUR, usageCooldownReason: "usage-meter" } };
    const result = await run(createWhoamiTool(SESSION));
    expect((result.usage as Record<string, unknown>).cooldown).toMatchObject({ reason: "usage-meter" });
  });

  it("says plainly when Arc reads no usage meter for the provider", async () => {
    mocks.sessionAccount = "openai:default";
    const result = await run(createWhoamiTool({ ...SESSION, modelProvider: "openai", modelId: "gpt-fixture" }));
    expect(result.usage).toEqual({ reported: false, reason: "Arc reads no usage meter for openai accounts." });
  });

  it("shows the provider's error and refresh issue with no token or provider account id in them", async () => {
    const result = await run(createWhoamiTool(SESSION));
    const usage = result.usage as { reported: boolean; error: string; refreshIssue: { message: string } };
    expect(usage.reported).toBe(true);
    expect(usage.error).toContain("HTTP 401");
    expect(usage.refreshIssue.message).toContain("HTTP 429");
    const text = JSON.stringify(result);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("FIXTUREwhoami");
    expect(text).not.toContain("org-fixture-0001");
  });
});

describe("providers_info: each account's usage", () => {
  it("gives every account its usage block, at once", async () => {
    const result = await run(createProvidersInfoTool());
    const providers = result.providers as Array<Record<string, unknown>>;
    expect(providers.find((row) => row.id === "anthropic:sam")?.usage).toMatchObject({
      reported: true,
      windows: [{ label: "5h" }, { label: "Week" }],
    });
    expect(providers.find((row) => row.id === "openai:default")?.usage).toMatchObject({ reported: false });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "starts no read on a cold coordinator, where a first read would compile provider plugins",
    async () => {
      mocks.peekProviderUsageSummary.mockReturnValue({ warmProviders: [], providers: [] });
      const result = await run(createProvidersInfoTool());
      const providers = result.providers as Array<Record<string, unknown>>;
      expect(providers.find((row) => row.id === "anthropic:sam")?.usage).toMatchObject({
        reported: false,
        reason: expect.stringContaining("Not read yet"),
      });
      await tick();
      expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();
    },
  );
});
