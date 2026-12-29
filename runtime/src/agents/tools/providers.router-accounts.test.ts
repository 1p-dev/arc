/**
 * Router plan B-6 part 2: a trusted agent's providers action=list carries the accounts behind each router (the owner's
 * own account emails), so it can say which Claude account behind the router is cooling; a sandboxed session gets
 * none. The loopback gateway, the usage coordinator and the accounts reader are replaced.
 */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ onboardRows: [] as Array<Record<string, unknown>> }));

vi.mock("../../infra/provider-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.js")>()),
  loadProviderUsageSummary: () => new Promise(() => {}),
  peekProviderUsageSummary: () => ({ warmProviders: [], providers: [] }),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string) => {
        if (method === "providers.list") {
          return {
            providers: [
              { id: "cliproxy", type: "cliproxy", enabled: true },
              { id: "cliproxy-2", type: "cliproxy", enabled: true },
              { id: "openai", type: "openai", enabled: true },
            ],
          };
        }
        if (method === "onboard.status") {
          return { providers: mocks.onboardRows, accountOrder: {} };
        }
        return {};
      },
    }),
}));

const { createProvidersTool } = await import("./providers.js");

async function list(ctx: { sandboxed?: boolean }): Promise<Record<string, unknown>> {
  const result = (await createProvidersTool({ agentId: "main", ...ctx }).execute("call", {
    action: "list",
  })) as Record<string, unknown>;
  expect(result.status).toBe("ok");
  return result;
}

// onboard.status rows carry the owner's addresses, personal names, and provider-side ids
// (a derived router account's router label/ref, an OAuth/virtual account's identity fields,
// and a computer sign-in's email); the list passes them on to a trusted agent only.
describe("providers list: account emails and identifiers", () => {
  const DERIVED = "derived@example.test"; // pii-ok: fake address
  const OAUTH = "oauth@example.test"; // pii-ok: fake address
  const MACHINE = "machine@example.test"; // pii-ok: fake address
  const ROUTER_REF = "router-ref-deadbeef";
  const FULL_NAME = "Alex Example";
  const DISPLAY_NAME = "Alex";
  const ORG_NAME = "Example Labs";
  const ACCOUNT_ID = "acct-uuid-1234";
  const USER_ID = "user-uuid-5678";
  const ACCOUNT_USER_ID = "acct-user-9012";
  const ORG_UUID = "org-uuid-3456";
  const ROWS = [
    {
      id: "cliproxy:a1",
      provider: "cliproxy",
      source: "profile",
      type: "api_key",
      routerAccount: { prefix: "a1", type: "claude", label: DERIVED, ref: ROUTER_REF, plan: "max" },
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "a1",
        ref: ROUTER_REF,
        label: "CLIProxyAPI",
      },
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        email: DERIVED,
        name: FULL_NAME,
        plan: "max",
        planLabel: "Claude Max 20x",
        orgName: ORG_NAME,
        rateTier: "default_claude_max_20x",
        accountId: ACCOUNT_ID,
        fetchedAt: 1,
        details: {
          displayName: DISPLAY_NAME,
          organizationUuid: ORG_UUID,
          viaRef: ROUTER_REF,
          hasClaudeMax: true,
        },
      },
      ownerBilling: { default: { mode: "free" } },
    },
    {
      id: "anthropic:me",
      provider: "anthropic",
      source: "profile",
      type: "oauth",
      account: {
        provider: "anthropic",
        profileSource: "oauth",
        email: OAUTH,
        name: FULL_NAME,
        plan: "max",
        orgName: ORG_NAME,
        accountId: ACCOUNT_ID,
        userId: USER_ID,
        accountUserId: ACCOUNT_USER_ID,
        fetchedAt: 1,
        details: {
          displayName: DISPLAY_NAME,
          organizationUuid: ORG_UUID,
          accountId: ACCOUNT_ID,
          userId: USER_ID,
          accountUserId: ACCOUNT_USER_ID,
          preferredUsername: "alex-handle",
          hasClaudeMax: true,
        },
      },
      // Set to Free, the row keeps its identity in `account` rather than the kind's word.
      ownerBilling: { default: { mode: "free" } },
    },
    {
      id: "google-antigravity:pc",
      provider: "google-antigravity",
      source: "profile",
      type: "machine",
      machineSignIn: { nodeId: "n1", status: "signed-in", statusAt: 1, email: MACHINE, emailUnchecked: true },
    },
  ];

  async function listWithRows(sandboxed: boolean) {
    mocks.onboardRows = ROWS;
    try {
      return JSON.stringify(await list({ sandboxed }));
    } finally {
      mocks.onboardRows = [];
    }
  }

  it("gives a trusted agent every account's email and identifiers", async () => {
    const text = await listWithRows(false);
    for (const secret of [
      DERIVED,
      OAUTH,
      MACHINE,
      ROUTER_REF,
      FULL_NAME,
      DISPLAY_NAME,
      ORG_NAME,
      ACCOUNT_ID,
      USER_ID,
      ACCOUNT_USER_ID,
      ORG_UUID,
      "alex-handle",
    ]) {
      expect(text).toContain(secret);
    }
  });

  it("gives a sandboxed session none of the emails, names, or provider ids, and keeps the rest of each row", async () => {
    const text = await listWithRows(true);
    for (const secret of [
      DERIVED,
      OAUTH,
      MACHINE,
      ROUTER_REF,
      FULL_NAME,
      DISPLAY_NAME,
      ORG_NAME,
      ACCOUNT_ID,
      USER_ID,
      ACCOUNT_USER_ID,
      ORG_UUID,
      "alex-handle",
    ]) {
      expect(text).not.toContain(secret);
    }
    const accounts = (JSON.parse(text) as { accounts: Array<Record<string, unknown>> }).accounts;
    // Ids that may name the person are stand-ins (sandboxed-profile-ids.ts); an Arc-named router account is not.
    expect(accounts.map((row) => row.id)).toEqual([
      "cliproxy:a1",
      expect.stringMatching(/^anthropic:acct-[0-9a-f]{10}$/u),
      expect.stringMatching(/^google-antigravity:acct-[0-9a-f]{10}$/u),
    ]);
    expect(accounts[0]?.routerAccount).toEqual({ prefix: "a1", type: "claude", plan: "max" });
    expect(accounts[0]?.via).toEqual({
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a1",
      label: "CLIProxyAPI",
    });
    expect(accounts[0]?.account).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "max",
      planLabel: "Claude Max 20x",
      rateTier: "default_claude_max_20x",
      fetchedAt: 1,
      details: { hasClaudeMax: true },
    });
    expect(accounts[1]?.account).toEqual({
      provider: "anthropic",
      profileSource: "oauth",
      plan: "max",
      fetchedAt: 1,
      details: { hasClaudeMax: true },
    });
    expect(accounts[2]?.machineSignIn).toEqual({ status: "signed-in", statusAt: 1 });
  });
});

describe("providers list: keyless endpoint location", () => {
  const KEYLESS_ROWS = [
    {
      id: "team-llm:config",
      provider: "team-llm",
      source: "config",
      type: "api_key",
      keyless: true,
      endpointLocation: "llm.example.com",
    },
    {
      id: "local-llm:config",
      provider: "local-llm",
      source: "config",
      type: "api_key",
      keyless: true,
      endpointLocation: "this machine",
    },
  ];

  async function listKeyless(sandboxed: boolean) {
    mocks.onboardRows = KEYLESS_ROWS;
    try {
      return await list({ sandboxed });
    } finally {
      mocks.onboardRows = [];
    }
  }

  it("passes endpointLocation to a trusted agent and withholds it from a sandboxed session", async () => {
    const trusted = await listKeyless(false);
    const trustedAccounts = trusted.accounts as Array<Record<string, unknown>>;
    expect(trustedAccounts[0]?.endpointLocation).toBe("llm.example.com");
    expect(trustedAccounts[1]?.endpointLocation).toBe("this machine");

    const sandboxed = await listKeyless(true);
    const sandboxedText = JSON.stringify(sandboxed);
    expect(sandboxedText).not.toContain("llm.example.com");
    expect(sandboxedText).not.toContain("endpointLocation");
    const sandboxedAccounts = sandboxed.accounts as Array<Record<string, unknown>>;
    expect(sandboxedAccounts[0]).not.toHaveProperty("endpointLocation");
    expect(sandboxedAccounts[1]).not.toHaveProperty("endpointLocation");
  });
});
