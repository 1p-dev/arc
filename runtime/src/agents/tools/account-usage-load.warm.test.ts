/**
 * The usage tools never compile a provider's plugins cold (review of #197):
 * plugins are cached per provider, and a cold compile blocks the gateway's
 * event loop (`gateway/server-methods/usage.ts` skips its first call for that
 * reason). Here the real usage coordinator and loader run; only what sits
 * below them is replaced: auth resolution (where a provider's plugin auth is
 * first resolved), the plugin usage reader (where its plugin is first looked
 * up), the auth store and the account list. A one-provider load, the way
 * session_status or the header reads one, then providers_info, must reach no
 * other provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";

const mocks = vi.hoisted(() => ({
  authCalls: [] as UsageProviderId[][],
  pluginCalls: [] as string[],
}));

vi.mock("../../infra/provider-usage.auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.auth.js")>()),
  resolveProviderAuths: async (params: { providers: UsageProviderId[] }): Promise<ProviderAuth[]> => {
    mocks.authCalls.push([...params.providers]);
    return params.providers.map((provider) => ({
      provider,
      profileId: `${provider}:sam`,
      token: `fixture-${provider}`, // secret-scan-ok: a fake fixture token
    }));
  },
}));

vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  resolveProviderUsageSnapshotWithPlugin: async (params: { provider: UsageProviderId }) => {
    mocks.pluginCalls.push(params.provider);
    return { provider: params.provider, displayName: params.provider, windows: [{ label: "5h", usedPercent: 20 }] };
  },
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  loadAuthProfileStoreForRuntime: () => ({ version: 1, profiles: {}, usageStats: {} }),
}));

// whoami answers with usage only for the session's own account (sessions/session-account.ts, #200): give the
// test session one, so the cold-coordinator case reaches the "Not read yet" path rather than the guess path.
vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-files.js")>()),
  loadSessionMeta: async () => ({ authProfileOverride: "openai-codex:sam", authProfileOverrideSource: "user" }),
}));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: [],
    providers: [
      { id: "anthropic:sam", provider: "anthropic", type: "oauth", source: "profile" },
      { id: "openai-codex:sam", provider: "openai-codex", type: "oauth", source: "profile" },
      { id: "zai:sam", provider: "zai", type: "api_key", source: "profile" },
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
  getSessionContextUsage: async () => ({ authProfileId: "openai-codex:sam" }),
}));

const { loadProviderUsageSummary, resetProviderUsageSummaryCacheForTests } =
  await import("../../infra/provider-usage.load.js");
const { createProvidersInfoTool, createWhoamiTool } = await import("./whoami-tool.js");

const CONFIG = {} as PlayerOneConfig;

async function run(tool: { execute: unknown }): Promise<Record<string, unknown>> {
  return (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
    "call",
    {},
  )) as Record<string, unknown>;
}

async function settle(): Promise<void> {
  // The tools' refresh runs on a timer after they answer, then awaits its reads.
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  resetProviderUsageSummaryCacheForTests();
  mocks.authCalls.length = 0;
  mocks.pluginCalls.length = 0;
});

afterEach(async () => {
  await settle();
});

describe("usage tools and cold provider plugins", () => {
  it("after a one-provider load, providers_info refreshes only that provider", async () => {
    await loadProviderUsageSummary({ providers: ["anthropic"], config: CONFIG, env: {} });
    expect(mocks.pluginCalls).toEqual(["anthropic"]);
    mocks.authCalls.length = 0;
    mocks.pluginCalls.length = 0;

    const result = await run(createProvidersInfoTool());
    const rows = result.providers as Array<Record<string, unknown>>;
    expect(rows.find((row) => row.id === "anthropic:sam")?.usage).toMatchObject({ reported: true });
    expect(rows.find((row) => row.id === "openai-codex:sam")?.usage).toMatchObject({
      reported: false,
      reason: expect.stringContaining("Not read yet"),
    });
    await settle();
    expect(mocks.authCalls.flat().filter((provider) => provider !== "anthropic")).toEqual([]);
    expect(mocks.pluginCalls.filter((provider) => provider !== "anthropic")).toEqual([]);
  });

  it("on a cold coordinator, whoami starts no read of its own provider either", async () => {
    const result = await run(createWhoamiTool({ sessionKey: "agent:main:main", modelProvider: "openai-codex" }));
    expect(result.usage).toMatchObject({ reported: false, reason: expect.stringContaining("Not read yet") });
    await settle();
    expect(mocks.authCalls).toEqual([]);
    expect(mocks.pluginCalls).toEqual([]);
  });
});
