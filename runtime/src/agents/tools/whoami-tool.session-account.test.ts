/**
 * whoami names the account the session itself is on, from its row (account placement part 3): the row's override,
 * else the harness endpoint's pin, else the account its last request went out on. Before, a spawned session with no
 * override was shown the provider's last-good account, which is any session's. The account store, the session's usage
 * and its row are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const row = vi.hoisted(() => ({ meta: undefined as Record<string, unknown> | undefined }));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: [],
    providers: [
      { id: "anthropic:d2", provider: "anthropic", type: "oauth", source: "profile", customName: "D2" },
      { id: "anthropic:d4", provider: "anthropic", type: "oauth", source: "profile", customName: "D4" },
    ],
    accountOrder: {},
    lastGood: { anthropic: "anthropic:d2" },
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
vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-files.js")>()),
  loadSessionMeta: async () => row.meta,
}));

const { createWhoamiTool } = await import("./whoami-tool.js");

async function whoami(): Promise<Record<string, unknown>> {
  const tool = createWhoamiTool({
    sessionKey: "agent:main:subagent:x",
    modelProvider: "anthropic",
    modelId: "claude-x",
  });
  return (await (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)(
    "call",
    {},
  )) as Record<string, unknown>;
}

const lastTurn = {
  sessionId: "s",
  turn: {},
  request: { startedAt: 1, provider: "anthropic", model: "claude-x", authProfileId: "anthropic:d4", promptTokens: 5 },
};

beforeEach(() => {
  row.meta = undefined;
});

describe("whoami: the session's own account", () => {
  it("names the account the session's last request went out on, not the provider's last-good one", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, lastTurn };
    expect(await whoami()).toMatchObject({
      accountId: "anthropic:d4",
      accountLabel: "D4",
      accountSource: "last-request",
    });
  });

  it("names the row's override first", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, lastTurn, authProfileOverride: "anthropic:d2" };
    expect(await whoami()).toMatchObject({ accountId: "anthropic:d2", accountSource: "session" });
  });

  it("names a harness session's pinned account", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, harnessAccounts: { anthropic: { profileId: "anthropic:d4", at: 3 } } };
    expect(await whoami()).toMatchObject({ accountId: "anthropic:d4", accountSource: "harness-pin" });
  });

  it("falls back to the provider's last-good account only when the row records none", async () => {
    row.meta = { sessionId: "s", updatedAt: 1 };
    expect(await whoami()).toMatchObject({ accountId: "anthropic:d2", accountSource: "last-served" });
  });
});
