/**
 * providers action=list gives every account every usage value Arc holds for it
 * (Frank, 23 Nov 2026), a Codex account at its usage limit included, with when
 * the limit lifts. The loopback gateway, the usage coordinator and the cooldown
 * store are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageSummary } from "../../infra/provider-usage.types.js";

const NOW = Date.parse("2026-11-23T22:00:00Z");
const CODEX_RESET = Date.parse("2026-11-25T12:20:00Z");
const TOKEN = "sk-FIXTUREprovidersTOKENabcdefghijklmnop0123456789"; // secret-scan-ok: a fake fixture token

const mocks = vi.hoisted(() => ({ loadProviderUsageSummary: vi.fn(), peekProviderUsageSummary: vi.fn() }));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: mocks.loadProviderUsageSummary,
  peekProviderUsageSummary: mocks.peekProviderUsageSummary,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: () => ({
    version: 1,
    profiles: {},
    usageStats: { "openai-codex:hawk": { usageCooldownUntil: CODEX_RESET, usageCooldownReason: "usage-meter" } },
  }),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string) => {
        if (method === "onboard.status") {
          return {
            providers: [
              { id: "anthropic:sam", provider: "anthropic", type: "oauth", source: "profile" },
              { id: "openai-codex:hawk", provider: "openai-codex", type: "oauth", source: "profile" },
              { id: "env:OPENROUTER_API_KEY", provider: "openrouter", source: "env" },
            ],
            accountOrder: {},
          };
        }
        if (method === "providers.usedFor") {
          return { ok: true, stepOpen: false, rows: [] };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

function summary(): UsageSummary {
  return {
    updatedAt: NOW,
    providers: [
      {
        provider: "anthropic",
        displayName: "Claude",
        profileId: "anthropic:sam",
        windows: [
          { label: "5h", usedPercent: 10, resetAt: NOW + 3_600_000 },
          { label: "Week", usedPercent: 55, resetAt: NOW + 86_400_000 },
        ],
        lastSuccessAt: NOW - 60_000,
      },
      {
        provider: "openai-codex",
        displayName: "ChatGPT subscription",
        profileId: "openai-codex:hawk",
        accountId: "acct-fixture-0002",
        plan: "pro",
        windows: [
          { label: "5h", usedPercent: 20, resetAt: NOW + 3_600_000 },
          { label: "Week", usedPercent: 100, resetAt: CODEX_RESET },
        ],
        limitsReached: [{ label: "ChatGPT subscription", resetAt: CODEX_RESET }],
        lastSuccessAt: NOW - 60_000,
        error: `HTTP 500 ${TOKEN}`,
      },
    ],
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.loadProviderUsageSummary.mockReset();
  // A read that never finishes: the list must not wait on it.
  mocks.loadProviderUsageSummary.mockReturnValue(new Promise(() => {}));
  mocks.peekProviderUsageSummary.mockReset();
  mocks.peekProviderUsageSummary.mockReturnValue({
    warmProviders: ["anthropic", "openai-codex"],
    providers: summary().providers,
  });
});

afterEach(async () => {
  vi.useRealTimers();
  // Let each test's deferred refresh run inside it, so none lands in the next test's counts.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

async function list(): Promise<Array<Record<string, unknown>>> {
  const result = (await createProvidersTool().execute("call", { action: "list" })) as Record<string, unknown>;
  expect(result.status).toBe("ok");
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(JSON.stringify(result)).not.toContain("acct-fixture-0002");
  return result.accounts as Array<Record<string, unknown>>;
}

describe("providers list: each account's usage", () => {
  it("shows a Claude plan's windows on its row", async () => {
    const accounts = await list();
    expect(accounts.find((row) => row.id === "anthropic:sam")?.usage).toMatchObject({
      reported: true,
      windows: [
        { label: "5h", usedPercent: 10, resetsIn: "in 1h" },
        { label: "Week", usedPercent: 55, resetsIn: "in 1d" },
      ],
      limitsReached: [],
      cooldown: null,
    });
  });

  it("shows a Codex account at its usage limit, when it lifts, and its cooldown", async () => {
    const accounts = await list();
    expect(accounts.find((row) => row.id === "openai-codex:hawk")?.usage).toMatchObject({
      reported: true,
      plan: "pro",
      windows: [{ label: "5h" }, { label: "Week", usedPercent: 100, full: true, resetAt: "2026-11-25T12:20:00.000Z" }],
      limitsReached: [{ label: "ChatGPT subscription", resetAt: "2026-11-25T12:20:00.000Z", resetsIn: "in 1d 14h" }],
      cooldown: { until: "2026-11-25T12:20:00.000Z", reason: "usage-meter" },
    });
  });

  it("says why an account has no usage reading rather than leaving it out", async () => {
    const accounts = await list();
    expect(accounts.find((row) => row.id === "env:OPENROUTER_API_KEY")?.usage).toEqual({
      reported: false,
      reason: "Arc reads no usage meter for openrouter accounts.",
    });
  });

  it("answers from what is held and refreshes afterwards through the coordinator, never forced", async () => {
    await list();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.loadProviderUsageSummary).toHaveBeenCalledTimes(1);
    expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]?.force).toBeUndefined();
    // Only providers a finished load has covered: a cold one would compile its plugins on the event loop.
    expect(mocks.loadProviderUsageSummary.mock.calls[0]?.[0]?.providers).toEqual(["anthropic", "openai-codex"]);
  });

  it("never waits on a cold coordinator and starts no read there, where it would compile provider plugins", async () => {
    mocks.peekProviderUsageSummary.mockReturnValue({ warmProviders: [], providers: [] });
    const accounts = await list();
    expect(accounts.find((row) => row.id === "openai-codex:hawk")?.usage).toMatchObject({
      reported: false,
      reason: expect.stringContaining("Not read yet"),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(mocks.loadProviderUsageSummary).not.toHaveBeenCalled();
  });
});
