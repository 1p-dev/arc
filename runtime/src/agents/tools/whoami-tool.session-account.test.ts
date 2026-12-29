/**
 * whoami names the account the session itself is on, from its row (account placement part 3): the row's override,
 * else the harness endpoint's pin, else the account its last request went out on. Before, a spawned session with no
 * override was shown the provider's last-good account, which is any session's. The account store, the session's usage
 * and its row are replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInTurnUseScope } from "../turn-use-scope.js";

const row = vi.hoisted(() => ({ meta: undefined as Record<string, unknown> | undefined }));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({
    hasCredentials: true,
    sources: [],
    providers: [
      {
        id: "anthropic:d2",
        provider: "anthropic",
        type: "oauth",
        source: "profile",
        customName: "D2",
        billing: "in_your_plan",
      },
      {
        id: "anthropic:api",
        provider: "anthropic",
        type: "api_key",
        source: "profile",
        customName: "API",
        billing: "pay_per_use",
      },
      {
        id: "anthropic:d4",
        provider: "anthropic",
        type: "oauth",
        source: "profile",
        customName: "D4",
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "owner-d4@example.test", // pii-ok: fake address for sandbox strip coverage
          name: "Alex Direct",
          plan: "max",
          planLabel: "Claude Max 20x",
          orgName: "Direct Org",
          rateTier: "default_claude_max_20x",
          accountId: "direct-acct-id",
          userId: "direct-user-id",
          accountUserId: "direct-acct-user-id",
          fetchedAt: 1,
          details: {
            displayName: "Alex D",
            organizationUuid: "direct-org-uuid",
            accountId: "direct-acct-id",
            userId: "direct-user-id",
            accountUserId: "direct-acct-user-id",
            hasClaudeMax: true,
          },
        },
      },
      {
        id: "cliproxy:a1",
        provider: "cliproxy",
        type: "api_key",
        source: "profile",
        routerAccount: {
          prefix: "a1",
          type: "claude",
          label: "router-label-a1",
          ref: "router-ref-a1",
          plan: "Claude Code",
        },
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          email: "owner-a1@example.test", // pii-ok: a fake address the sandboxed answer must drop
          name: "Alex Router",
          plan: "max",
          planLabel: "Claude Max 20x",
          orgName: "Router Org",
          accountId: "router-acct-id",
          fetchedAt: 1,
          details: {
            displayName: "Alex R",
            organizationUuid: "router-org-uuid",
            viaRef: "router-ref-a1",
            hasClaudeMax: true,
          },
        },
      },
      { id: "cliproxy:a2", provider: "cliproxy", type: "api_key", source: "profile", routerAccount: { prefix: "a2" } },
      {
        id: "cliproxy:pat-home",
        provider: "cliproxy",
        type: "api_key",
        source: "profile",
        customName: "Pat Router",
        routerAccount: { prefix: "pat-home", type: "claude", label: "router-label-pat", ref: "router-ref-pat" },
      },
      {
        id: "openai-codex:user-uuid-5678",
        provider: "openai-codex",
        type: "oauth",
        source: "profile",
        account: {
          provider: "openai-codex",
          profileSource: "oauth",
          email: "codex-owner@example.test", // pii-ok: fake address
          plan: "pro",
          planLabel: "ChatGPT Pro",
          userId: "user-uuid-5678",
          fetchedAt: 1,
        },
      },
      {
        id: "openai-codex:alex-example.com",
        provider: "openai-codex",
        type: "oauth",
        source: "profile",
        account: {
          provider: "openai-codex",
          profileSource: "oauth",
          email: "alex@example.com", // pii-ok: fake address
          plan: "plus",
          planLabel: "ChatGPT Plus",
          fetchedAt: 1,
        },
      },
      {
        id: "team-llm:config",
        provider: "team-llm",
        type: "api_key",
        source: "config",
        keyless: true,
        endpointLocation: "llm.example.com",
      },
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

const { createProvidersInfoTool, createWhoamiTool } = await import("./whoami-tool.js");

async function whoami(
  modelProvider = "anthropic",
  authProfileId?: string,
  sandboxed = false,
  // The operator's own turn by default: an outsider's reads no account of theirs (T-1207 Done Gate).
  turn: { outside: boolean; unattended: boolean } = { outside: false, unattended: false },
): Promise<Record<string, unknown>> {
  const tool = createWhoamiTool({
    sessionKey: "agent:main:subagent:x",
    modelProvider,
    modelId: "claude-x",
    ...(authProfileId ? { authProfileId } : {}),
    ...(sandboxed ? { sandboxed: true } : {}),
  });
  return (await runInTurnUseScope(turn, () =>
    (tool.execute as (id: string, params: Record<string, unknown>) => Promise<unknown>)("call", {}),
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

describe("whoami in an outsider's turn (T-1207 Done Gate)", () => {
  it("names no account of the operator's: no profile id, custom name or email; the operator's turn still does", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, lastTurn } as never;
    const outsiders = await whoami("anthropic", undefined, false, { outside: true, unattended: false });
    expect(outsiders.accountId).toBeNull();
    expect(JSON.stringify(outsiders)).not.toMatch(
      /anthropic:d4|"D4"|@|Alex Direct|Alex D|Direct Org|direct-acct-id|direct-user-id|direct-acct-user-id|direct-org-uuid/,
    );
    expect(await whoami()).toMatchObject({ accountId: "anthropic:d4", accountLabel: "D4" });
  });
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

  it("names the row's override when the last request went out on it, or there is none", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "anthropic:d2" };
    const answer = await whoami();
    expect(answer).toMatchObject({ accountId: "anthropic:d2", accountSource: "session" });
    expect(answer.accountOverride).toBeUndefined();
  });

  // T-15b94974f8f3: whoami names the account that is serving, with its own billing, and the pin beside it.
  it("names the attempt's own account over a pin it yielded from, with that account's billing", async () => {
    row.meta = {
      sessionId: "s",
      updatedAt: 1,
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "user",
    };
    expect(await whoami("anthropic", "anthropic:api")).toMatchObject({
      accountId: "anthropic:api",
      accountSource: "session",
      billing: "Pay per use",
    });
    // Without the attempt's account the pin answers, as before.
    expect(await whoami()).toMatchObject({ accountId: "anthropic:d2", billing: "In your plan" });
  });

  it("names the attempt's own account over the provider's last-good one during a model fallback", async () => {
    // The row's override is the pinned provider's; the attempt falls back onto anthropic's per-use key.
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "cliproxy:a1" };
    expect(await whoami("anthropic", "anthropic:api")).toMatchObject({
      accountId: "anthropic:api",
      accountSource: "session",
      billing: "Pay per use",
    });
    expect(await whoami("anthropic")).toMatchObject({ accountId: "anthropic:d2", accountSource: "last-served" });
  });

  it("with no live account, names the account the last turn served on before a pin, with the pin beside it", async () => {
    row.meta = {
      sessionId: "s",
      updatedAt: 1,
      lastTurn: { ...lastTurn, request: { ...lastTurn.request, authProfileId: "anthropic:api" } },
      authProfileOverride: "anthropic:d2",
      authProfileOverrideSource: "user",
    };
    expect(await whoami()).toMatchObject({
      accountId: "anthropic:api",
      accountSource: "last-request",
      billing: "Pay per use",
      accountOverride: { profileId: "anthropic:d2", source: "override-user" },
    });
  });

  it("ignores a live account id it does not know, and reads the row", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "anthropic:d2" };
    expect(await whoami("anthropic", "anthropic:gone")).toMatchObject({ accountId: "anthropic:d2" });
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

// Full-integration S6: an account derived from one behind a router is named as the router names it, with the router.
describe("whoami: a derived router account", () => {
  it("names it by the router's label, says it is via the router, and carries its place behind it", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "cliproxy:a1" };
    const answer = await whoami("cliproxy");
    expect(answer).toMatchObject({ accountId: "cliproxy:a1", accountSource: "session" });
    expect(String(answer.accountLabel)).toMatch(/^router-label-a1 \(via .+\)$/u);
    expect(answer.routerAccount).toEqual({
      prefix: "a1",
      type: "claude",
      label: "router-label-a1",
      ref: "router-ref-a1",
      plan: "Claude Code",
    });
  });

  // A sandboxed session reads no router label or ref, and no account email, personal names or provider ids.
  it("gives a sandboxed session the router account by plan and prefix, with no label, ref, email, names, or provider ids", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "cliproxy:a1" };
    const answer = await whoami("cliproxy", undefined, true);
    expect(String(answer.accountLabel)).not.toContain("router-label-a1");
    expect(answer.routerAccount).toEqual({ prefix: "a1", type: "claude", plan: "Claude Code" });
    expect(answer.account).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "max",
      planLabel: "Claude Max 20x",
      fetchedAt: 1,
      details: { hasClaudeMax: true },
    });
    const text = JSON.stringify(answer);
    for (const secret of [
      "router-label-a1",
      "router-ref-a1",
      "owner-a1@example.test", // pii-ok: fake address
      "Alex Router",
      "Alex R",
      "Router Org",
      "router-acct-id",
      "router-org-uuid",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("strips personal names and provider ids from a direct OAuth account for a sandboxed session while keeping plan metadata", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "anthropic:d4" };
    const trusted = await whoami("anthropic", undefined, false);
    expect(trusted.account).toMatchObject({
      email: "owner-d4@example.test", // pii-ok: fake address
      name: "Alex Direct",
      orgName: "Direct Org",
      accountId: "direct-acct-id",
      userId: "direct-user-id",
      accountUserId: "direct-acct-user-id",
      details: { displayName: "Alex D", organizationUuid: "direct-org-uuid", hasClaudeMax: true },
    });

    const sandboxedAnswer = await whoami("anthropic", undefined, true);
    expect(sandboxedAnswer.accountId).toBeNull();
    expect(sandboxedAnswer.accountOverride).toBeUndefined();
    expect(sandboxedAnswer.account).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "max",
      planLabel: "Claude Max 20x",
      rateTier: "default_claude_max_20x",
      fetchedAt: 1,
      details: { hasClaudeMax: true },
    });
    const text = JSON.stringify(sandboxedAnswer);
    for (const secret of [
      "owner-d4@example.test", // pii-ok: fake address
      "Alex Direct",
      "Alex D",
      "Direct Org",
      "direct-acct-id",
      "direct-user-id",
      "direct-acct-user-id",
      "direct-org-uuid",
      '"D4"',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(trusted.accountLabel).toBe("D4");
  });

  it("gives a sandboxed session no router account name the owner chose", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "cliproxy:pat-home" };
    expect(JSON.stringify(await whoami("cliproxy", undefined, true))).not.toMatch(/pat/iu);
    expect(await whoami("cliproxy")).toMatchObject({
      accountLabel: "Pat Router",
      routerAccount: { prefix: "pat-home", label: "router-label-pat" },
    });
  });

  it("withholds slug-shaped OAuth profile ids in accountId and accountOverride for sandboxed callers", async () => {
    row.meta = {
      sessionId: "s",
      updatedAt: 1,
      lastTurn: {
        sessionId: "s",
        turn: {},
        request: {
          startedAt: 1,
          provider: "openai-codex",
          model: "gpt-5",
          authProfileId: "openai-codex:user-uuid-5678",
          promptTokens: 5,
        },
      },
      authProfileOverride: "openai-codex:alex-example.com",
      authProfileOverrideSource: "user",
    };

    const trusted = await whoami("openai-codex", undefined, false);
    expect(trusted).toMatchObject({
      accountId: "openai-codex:user-uuid-5678",
      accountOverride: { profileId: "openai-codex:alex-example.com", source: "override-user" },
    });

    const sandboxedAnswer = await whoami("openai-codex", undefined, true);
    expect(sandboxedAnswer.accountId).toBeNull();
    expect(sandboxedAnswer.accountOverride).toBeUndefined();
    const text = JSON.stringify(sandboxedAnswer);
    expect(text).not.toContain("user-uuid-5678");
    expect(text).not.toContain("alex-example.com");
    expect(text).not.toContain("codex-owner@example.test"); // pii-ok: fake address

    const outsideAnswer = await whoami("openai-codex", undefined, false, { outside: true, unattended: false });
    expect(outsideAnswer.accountId).toBeNull();
    expect(outsideAnswer.accountOverride).toBeUndefined();
    expect(JSON.stringify(outsideAnswer)).not.toContain("user-uuid-5678");
    expect(JSON.stringify(outsideAnswer)).not.toContain("alex-example.com");
  });

  it("names one the router no longer lists by its prefix", async () => {
    row.meta = { sessionId: "s", updatedAt: 1, authProfileOverride: "cliproxy:a2" };
    expect(String((await whoami("cliproxy")).accountLabel)).toMatch(/ a2 \(via .+\)$/u);
  });
});

describe("providers_info for a sandboxed caller", () => {
  const info = async (sandboxed?: boolean) =>
    (await (
      createProvidersInfoTool(sandboxed === undefined ? undefined : { sandboxed }).execute as (
        id: string,
        params: Record<string, unknown>,
      ) => Promise<unknown>
    )("call", {})) as { status: string; providers: Array<Record<string, unknown>> };

  it("names no account by its email, name, provider id or an id that holds one", async () => {
    const answer = await info(true);
    expect(answer.status).toBe("ok");
    const text = JSON.stringify(answer);
    for (const secret of [
      "@",
      "alex",
      "Alex",
      "user-uuid-5678",
      "pat-home",
      "Pat Router",
      "Direct Org",
      "Router Org",
      "direct-",
      "router-label",
      "router-ref",
      '"D4"',
      "llm.example.com",
      "endpointLocation",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    // Every account is still there, with its plan.
    expect(answer.providers).toHaveLength((await info()).providers.length);
    expect(answer.providers.find((entry) => (entry.account as { plan?: string })?.plan === "pro")).toMatchObject({
      id: expect.stringMatching(/^openai-codex:acct-[0-9a-f]{10}$/u),
    });
  });

  it("gives a trusted caller the rows as stored", async () => {
    const plain = await info();
    expect(plain.providers.find((entry) => entry.id === "anthropic:d4")).toMatchObject({
      customName: "D4",
      account: { email: "owner-d4@example.test" }, // pii-ok: fake address
    });
    expect(plain.providers.find((entry) => entry.id === "team-llm:config")).toMatchObject({
      endpointLocation: "llm.example.com",
    });
    expect(await info(false)).toEqual(plain);
  });
});
