import { describe, it, expect, afterEach, vi } from "vitest";
import { useVitestBundledPlugins } from "../helpers/vitest-bundled-plugins.js";

useVitestBundledPlugins(["anthropic", "anthropic-subscription", "openai-codex", "xai", "xai-subscription"]);

// No `player-one/plugin-sdk/provider-auth` double here any more. It re-exported the
// real runtime implementations -- a pass-through, not a stub -- and once these
// builders moved into the runtime they import those modules directly, so the
// double was unreachable. A mock nothing reaches is worse than no mock: it
// reads as protection.
import {
  collectAccountProfile,
  providerSupportsAccountIdentity,
} from "../../runtime/src/agents/auth-profiles/account-identity.js";
import { fetchAnthropicAccount } from "../../runtime/extensions/anthropic-subscription/account-identity.js";
import { buildOpenAICodexAccount } from "../../runtime/extensions/openai-codex/codex-account-identity.js";
import { fetchXaiAccount } from "../../runtime/extensions/xai-subscription/xai-account-identity.js";

/** Build a (signature-less, unverified) JWT carrying the given payload. */
function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

const OPENAI_AUTH = "https://api.openai.com/auth";
const OPENAI_PROFILE = "https://api.openai.com/profile";

describe("buildOpenAICodexAccount (ChatGPT id_token decode)", () => {
  it("pulls email, branded plan and account id from the id_token", () => {
    const idToken = makeJwt({
      email: "operator@example.com",
      name: "Frank",
      [OPENAI_AUTH]: {
        chatgpt_plan_type: "plus",
        chatgpt_account_id: "acct_123",
        chatgpt_user_id: "user_9",
        chatgpt_account_user_id: "membership_7",
      },
    });

    const account = buildOpenAICodexAccount({ idToken });
    expect(account).toBeDefined();
    expect(account!.provider).toBe("openai-codex");
    expect(account!.profileSource).toBe("oauth");
    expect(account!.email).toBe("operator@example.com");
    expect(account!.name).toBe("Frank");
    expect(account!.plan).toBe("plus");
    expect(account!.planLabel).toBe("ChatGPT Plus");
    expect(account!.accountId).toBe("acct_123");
    expect(account!.userId).toBe("user_9");
    expect(account!.accountUserId).toBe("membership_7");
    expect(account!.details?.userId).toBe("user_9");
    expect(account!.details?.accountUserId).toBe("membership_7");
    expect(account!.fetchedAt).toBeGreaterThan(0);
  });

  it("reads the email from the profile claim when not at top level (access-token shape)", () => {
    // This is exactly the real ChatGPT access token shape: email lives under the
    // profile claim, not the top-level `email`.
    const access = makeJwt({
      [OPENAI_PROFILE]: { email: "dubai@example.com", email_verified: true },
      [OPENAI_AUTH]: { chatgpt_plan_type: "pro", chatgpt_account_id: "acct_x" },
    });
    const account = buildOpenAICodexAccount({ access });
    expect(account?.email).toBe("dubai@example.com");
    expect(account?.planLabel).toBe("ChatGPT Pro");
    expect(account?.details?.emailVerified).toBe(true);
  });

  it("cleans up an unknown plan code rather than dropping it", () => {
    const idToken = makeJwt({ email: "x@y.com", [OPENAI_AUTH]: { chatgpt_plan_type: "ultra" } });
    expect(buildOpenAICodexAccount({ idToken })?.planLabel).toBe("ChatGPT Ultra");
  });

  it("returns undefined when no identity claims are present (no empty shell)", () => {
    const idToken = makeJwt({ aud: "something", iat: 1 });
    expect(buildOpenAICodexAccount({ idToken })).toBeUndefined();
  });

  it("returns undefined for a non-JWT / garbage token", () => {
    expect(buildOpenAICodexAccount({ idToken: "not-a-jwt" })).toBeUndefined();
    expect(buildOpenAICodexAccount({})).toBeUndefined();
  });
});

describe("fetchAnthropicAccount (Claude profile endpoint normalise)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubFetch(impl: () => Promise<unknown>) {
    globalThis.fetch = (async () => impl()) as typeof fetch;
  }

  function profileResponse(
    account: Record<string, unknown>,
    organization: Record<string, unknown> = {},
    application: Record<string, unknown> = {},
  ) {
    return {
      ok: true,
      json: async () => ({ account, organization, application }),
    } as unknown as Response;
  }

  it("brands a Max subscriber with the usage multiplier from the rate tier", async () => {
    stubFetch(async () =>
      profileResponse(
        {
          email: "max@acme.io",
          full_name: "Max User",
          has_claude_max: true,
          has_claude_pro: true,
          uuid: "u-1",
        },
        {
          name: "Acme",
          rate_limit_tier: "default_claude_max_20x",
          organization_type: "claude_max",
          subscription_status: "active",
        },
      ),
    );
    const account = await fetchAnthropicAccount("tok");
    expect(account?.plan).toBe("max");
    expect(account?.planLabel).toBe("Claude Max 20x");
    expect(account?.orgName).toBe("Acme");
    expect(account?.rateTier).toBe("default_claude_max_20x");
    expect(account?.accountId).toBe("u-1");
    expect(account?.details?.subscriptionStatus).toBe("active");
    expect(account?.details?.organizationType).toBe("claude_max");
  });

  it("brands plain Max (no detectable multiplier) as 'Claude Max'", async () => {
    stubFetch(async () =>
      profileResponse({ email: "m@x.io", has_claude_max: true }, { rate_limit_tier: "claude_ai" }),
    );
    expect((await fetchAnthropicAccount("tok"))?.planLabel).toBe("Claude Max");
  });

  it("brands a Pro subscriber as 'Claude Pro'", async () => {
    stubFetch(async () =>
      profileResponse(
        { email: "p@x.io", has_claude_pro: true },
        { organization_type: "claude_pro" },
      ),
    );
    const account = await fetchAnthropicAccount("tok");
    expect(account?.plan).toBe("pro");
    expect(account?.planLabel).toBe("Claude Pro");
  });

  it("falls back to 'Claude Free' when neither flag is set", async () => {
    stubFetch(async () => profileResponse({ email: "f@x.io" }));
    const account = await fetchAnthropicAccount("tok");
    expect(account?.plan).toBe("free");
    expect(account?.planLabel).toBe("Claude Free");
  });

  it("rejects a malformed 2xx payload instead of replacing last-good metadata with Free", async () => {
    stubFetch(async () => profileResponse({}));
    expect(await fetchAnthropicAccount("tok")).toBeUndefined();
  });

  it("returns undefined on a non-2xx response", async () => {
    stubFetch(async () => ({ ok: false, status: 404 }) as unknown as Response);
    expect(await fetchAnthropicAccount("tok")).toBeUndefined();
  });

  it("returns undefined when the request throws (endpoint down / timeout)", async () => {
    stubFetch(async () => {
      throw new Error("network");
    });
    expect(await fetchAnthropicAccount("tok")).toBeUndefined();
  });
});

describe("fetchXaiAccount (OIDC UserInfo normalise)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("captures the stable user id and email without token material", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        sub: "xai-user-1",
        email: "person@example.test",
        name: "Person",
        preferred_username: "person",
        email_verified: true,
      }),
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    const account = await fetchXaiAccount("access-token");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.x.ai/oauth2/userinfo",
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({ Authorization: "Bearer access-token" }),
      }),
    );
    expect(account).toMatchObject({
      provider: "xai",
      profileSource: "oauth",
      userId: "xai-user-1",
      email: "person@example.test",
      name: "Person",
      details: { preferredUsername: "person", emailVerified: true },
    });
    expect(JSON.stringify(account)).not.toContain("access-token");
  });

  it("fails closed when UserInfo has no identity", async () => {
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ name: "Anonymous" }),
    })) as unknown as typeof fetch;

    expect(await fetchXaiAccount("access-token")).toBeUndefined();
  });
});

describe("collectAccountProfile (core dispatcher over provider plugins)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("reports account-identity support from bundled manifests without loading unsupported providers", async () => {
    expect(await providerSupportsAccountIdentity("anthropic")).toBe(true);
    expect(await providerSupportsAccountIdentity("openai-codex")).toBe(true);
    expect(await providerSupportsAccountIdentity("xai")).toBe(true);
    expect(await providerSupportsAccountIdentity("github-copilot")).toBe(false);
    expect(await providerSupportsAccountIdentity("unsupported-provider")).toBe(false);
  });

  it("dispatches openai-codex, anthropic, and xai through their extensions", async () => {
    const idToken = makeJwt({
      email: "codex@example.com", // pii-ok: synthetic fixture
      [OPENAI_AUTH]: { chatgpt_plan_type: "plus", chatgpt_account_id: "acct_disp" },
    });
    const codex = await collectAccountProfile({ provider: "openai-codex", idToken });
    expect(codex).toMatchObject({ provider: "openai-codex", email: "codex@example.com", planLabel: "ChatGPT Plus" }); // pii-ok: synthetic fixture

    globalThis.fetch = (async (url: string | URL) => {
      if (String(url).includes("anthropic.com")) {
        return {
          ok: true,
          json: async () => ({
            account: { email: "claude@example.com", has_claude_pro: true, uuid: "u-disp" }, // pii-ok: synthetic fixture
            organization: { organization_type: "claude_pro" },
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({ sub: "xai-disp", email: "xai@example.com" }), // pii-ok: synthetic fixture
      } as unknown as Response;
    }) as typeof fetch;

    const claude = await collectAccountProfile({ provider: "anthropic", access: "tok" });
    expect(claude).toMatchObject({ provider: "anthropic", email: "claude@example.com", planLabel: "Claude Pro" }); // pii-ok: synthetic fixture

    const xai = await collectAccountProfile({ provider: "xai", access: "tok" });
    expect(xai).toMatchObject({ provider: "xai", userId: "xai-disp", email: "xai@example.com" }); // pii-ok: synthetic fixture

    expect(await collectAccountProfile({ provider: "unsupported-provider", access: "tok" })).toBeUndefined();
  });
});
