import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const mocks = vi.hoisted(() => ({
  storeOAuthCredential: vi.fn(async ({ profileId, credential }: { profileId: string; credential: OAuthCredential }) => {
    const ref = { source: "vault" as const, provider: "player-one", id: `item:${profileId}` };
    const { access: _access, refresh: _refresh, ...publicCredential } = credential;
    return {
      credential: { ...publicCredential, oauthRef: ref },
      item: { id: ref.id },
      ref,
    };
  }),
}));

vi.mock("../../vault/oauth-credentials.js", () => ({
  isVaultBackedOAuthCredential: vi.fn(() => false),
  resolveOAuthCredential: vi.fn(),
  rotateOAuthCredential: vi.fn(),
  storeOAuthCredential: mocks.storeOAuthCredential,
}));

vi.mock("./external-cli-sync.js", () => ({
  syncExternalCliCredentials: vi.fn(() => false),
}));

const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

const { chooseOAuthProfileId } = await import("./accounts.js");
const { deleteAuthProfile, upsertOAuthAccountProfileVaultBacked } = await import("./profiles.js");
const { resolveOutboundTransport } = await import("../providers/outbound-transport.js");

function oauth(provider: string, marker: string): OAuthCredential {
  return {
    type: "oauth",
    provider,
    access: `access-${marker}`,
    refresh: `refresh-${marker}`,
    expires: Date.now() + 60_000,
  };
}

function storeWithProfiles(
  profiles: AuthProfileStore["profiles"],
  accounts?: Record<string, unknown>,
): AuthProfileStore {
  return {
    version: 1,
    profiles,
    ...(accounts ? { accounts } : {}),
  } as AuthProfileStore;
}

/** A router's virtual account for D3 (`anthropic:via:cliproxy:a5`), as the router sync stores it. */
function routerAccountA5(): AuthProfileStore["profiles"][string] {
  return {
    type: "api_key",
    provider: "anthropic",
    keyRef: { source: "vault", provider: "player-one", id: "item-router-client" },
    accountKind: "subscription",
    servedModels: ["claude-opus-5-5"],
    servedKinds: ["chat"],
    via: {
      adapter: "cliproxy",
      connectionProfileId: "cliproxy:default",
      prefix: "a5",
      ref: "auth-d3",
      label: "CLIProxyAPI",
    },
  } as AuthProfileStore["profiles"][string];
}

describe("chooseOAuthProfileId", () => {
  it("preserves the historic default id for a provider's first account", () => {
    expect(
      chooseOAuthProfileId({
        provider: "xai",
        account: { userId: "user-a" },
        preferredProfileId: "xai:default",
        store: storeWithProfiles({}),
      }),
    ).toBe("xai:default");
  });

  it("reuses an existing profile only for the same rich identity", () => {
    const store = storeWithProfiles(
      {
        "openai-codex:default": {
          type: "oauth",
          provider: "openai-codex",
          expires: 1,
        },
      },
      {
        "openai-codex:default": {
          accountId: "workspace-a",
          userId: "user-a",
        },
      },
    );

    expect(
      chooseOAuthProfileId({
        provider: "openai-codex",
        account: { accountId: "workspace-a", userId: "user-a" },
        preferredProfileId: "openai-codex:default",
        store,
      }),
    ).toBe("openai-codex:default");
    expect(
      chooseOAuthProfileId({
        provider: "openai-codex",
        account: { accountId: "workspace-a", userId: "user-b" },
        preferredProfileId: "openai-codex:default",
        store,
      }),
    ).toMatch(/^openai-codex:acct-[0-9a-f]{8}$/);
  });

  it("never lands a direct sign-in on a router account of the same upstream account (T-1206)", () => {
    const store = storeWithProfiles(
      { "anthropic:via:cliproxy:a5": routerAccountA5() },
      { "anthropic:via:cliproxy:a5": { provider: "anthropic", accountId: "acct-d3" } },
    );
    const chosen = chooseOAuthProfileId({
      provider: "anthropic",
      account: { accountId: "acct-d3" },
      store,
    });
    expect(chosen).not.toBe("anthropic:via:cliproxy:a5");
    expect(chosen).toBe("anthropic:default");
  });

  it("reconnects a direct sign-in already stored under a :via: id in place, and makes no new row under a free :via: id", () => {
    // An account was taken over before this fix and is now a direct sign-in. It stays one.
    const store = storeWithProfiles(
      { "anthropic:via:cliproxy:a5": { type: "oauth", provider: "anthropic", expires: 1 } },
      { "anthropic:via:cliproxy:a5": { provider: "anthropic", accountId: "acct-d3" } },
    );
    expect(
      chooseOAuthProfileId({
        provider: "anthropic",
        account: { accountId: "acct-d3" },
        preferredProfileId: "anthropic:via:cliproxy:a5",
        store,
      }),
    ).toBe("anthropic:via:cliproxy:a5");
    expect(
      chooseOAuthProfileId({
        provider: "anthropic",
        account: { accountId: "acct-d3" },
        preferredProfileId: "anthropic:via:cliproxy:a9",
        store: storeWithProfiles({}),
      }),
    ).toBe("anthropic:default");
  });

  it("serves a taken-over direct sign-in under a :via: id directly, and a real router account through the router", () => {
    const store = storeWithProfiles({
      "anthropic:via:cliproxy:a5": {
        type: "oauth",
        provider: "anthropic",
        access: "a",
        refresh: "r",
        expires: Date.now() + 60_000,
      },
      "anthropic:via:cliproxy:a1": {
        ...routerAccountA5(),
        via: { ...(routerAccountA5() as { via: object }).via, prefix: "a1" },
      },
    } as AuthProfileStore["profiles"]);
    expect(
      resolveOutboundTransport(store, "anthropic:via:cliproxy:a5", "anthropic/claude-opus-5-5", "chat"),
    ).toMatchObject({
      ok: true,
      mode: "direct",
    });
    expect(
      resolveOutboundTransport(store, "anthropic:via:cliproxy:a1", "anthropic/claude-opus-5-5", "chat").mode,
    ).not.toBe("direct");
  });

  it("never takes a provider builder's free email id for a new row", () => {
    expect(
      chooseOAuthProfileId({
        provider: "google-gemini-cli",
        account: { email: "person@example.test" },
        preferredProfileId: "google-gemini-cli:person@example.test",
        store: storeWithProfiles({}),
      }),
    ).toBe("google-gemini-cli:default");
    // A second account gets an opaque id, also when the email id is free.
    const store = storeWithProfiles(
      { "openai-codex:default": { type: "oauth", provider: "openai-codex", expires: 1 } },
      { "openai-codex:default": { email: "sam@example.com" } },
    );
    expect(
      chooseOAuthProfileId({
        provider: "openai-codex",
        account: { email: "alex@example.com" },
        preferredProfileId: "openai-codex:alex@example.com",
        store,
      }),
    ).toMatch(/^openai-codex:acct-[0-9a-f]{8}$/);
  });

  it("refuses a free preferred id naming the account in any form, and keeps an operator label", () => {
    const store = storeWithProfiles(
      { "anthropic:default": { type: "oauth", provider: "anthropic", expires: 1 } },
      { "anthropic:default": { accountId: "acct-one" } },
    );
    const account = {
      email: "Alex@Example.com",
      accountId: "Org-7Q",
      userId: "user-77",
      accountUserId: "5eed0001-a72d-4f00-9c1e-000000000002",
    };
    for (const preferredProfileId of [
      "anthropic:alex-example.com",
      "anthropic:org-7q",
      "anthropic:user-77-org-7q",
      "anthropic:5eed0001-a72d-4f00-9c1e-000000000002",
      "anthropic:someone@example.test", // pii-ok: synthetic fixture
    ]) {
      expect(chooseOAuthProfileId({ provider: "anthropic", account, preferredProfileId, store })).toMatch(
        /^anthropic:acct-[0-9a-f]{8}$/,
      );
    }
    expect(chooseOAuthProfileId({ provider: "anthropic", account, preferredProfileId: "anthropic:work", store })).toBe(
      "anthropic:work",
    );
    // Short identity values (here "d3") never block a label merely by containing them.
    expect(
      chooseOAuthProfileId({
        provider: "anthropic",
        account: { accountId: "d3" },
        preferredProfileId: "anthropic:d3-spare",
        store,
      }),
    ).toBe("anthropic:d3-spare");
  });

  it("reconnects an existing row stored under an email id to that id", () => {
    const store = storeWithProfiles(
      {
        "google-gemini-cli:default": { type: "oauth", provider: "google-gemini-cli", expires: 1 },
        "google-gemini-cli:alex@example.com": { type: "oauth", provider: "google-gemini-cli", expires: 1 },
      },
      {
        "google-gemini-cli:default": { email: "sam@example.com" },
        "google-gemini-cli:alex@example.com": { email: "alex@example.com" },
      },
    );
    expect(
      chooseOAuthProfileId({
        provider: "google-gemini-cli",
        account: { email: "alex@example.com" },
        preferredProfileId: "google-gemini-cli:alex@example.com",
        store,
      }),
    ).toBe("google-gemini-cli:alex@example.com");
  });

  it("mints an opaque id for a second account that carries no part of its identity", () => {
    const store = storeWithProfiles(
      { "anthropic:default": { type: "oauth", provider: "anthropic", expires: 1 } },
      { "anthropic:default": { accountUserId: "5eed0001-a72d-4f00-9c1e-000000000001" } },
    );
    const account = {
      email: "alex@example.com",
      accountId: "acct-org-7",
      userId: "user-77",
      accountUserId: "5eed0001-a72d-4f00-9c1e-000000000002",
    };
    const id = chooseOAuthProfileId({ provider: "anthropic", account, preferredProfileId: "anthropic:default", store });
    expect(id).toMatch(/^anthropic:acct-[0-9a-f]{8}$/);
    const suffix = id.slice("anthropic:".length).toLowerCase();
    for (const part of ["alex", "example", "org-7", "user-77", "5eed0001", "000000000002"]) {
      expect(suffix).not.toContain(part);
    }
  });

  describe("after an account was removed", () => {
    const removedClaude = { accountId: "person-1", organizationId: "org-1", email: "alex@example.com", removedAt: 10 };
    const withRemoved = (
      externalCliRemoved: AuthProfileStore["externalCliRemoved"],
      profiles: AuthProfileStore["profiles"] = {},
    ): AuthProfileStore => ({ ...storeWithProfiles(profiles), externalCliRemoved });

    it("gives the same account its old id back, also beside another account", () => {
      const account = { accountId: "person-1", organizationId: "org-1" };
      expect(
        chooseOAuthProfileId({
          provider: "anthropic",
          account,
          preferredProfileId: "anthropic:default",
          store: withRemoved({ "anthropic:default": removedClaude }),
        }),
      ).toBe("anthropic:default");
      expect(
        chooseOAuthProfileId({
          provider: "anthropic",
          account,
          preferredProfileId: "anthropic:default",
          store: withRemoved(
            { "anthropic:acct-00000001": removedClaude },
            { "anthropic:other": { type: "oauth", provider: "anthropic", expires: 1 } },
          ),
        }),
      ).toBe("anthropic:acct-00000001");
    });

    it.each([
      ["another person", { accountId: "person-2", organizationId: "org-1" }],
      ["the same person paying through another organization", { accountId: "person-1", organizationId: "org-2" }],
      ["only the same email", { email: "alex@example.com" }],
      ["no identity", undefined],
    ])("gives a new id to a sign-in that shows %s", (_who, account) => {
      expect(
        chooseOAuthProfileId({
          provider: "anthropic",
          ...(account ? { account } : {}),
          preferredProfileId: "anthropic:default",
          store: withRemoved({ "anthropic:default": removedClaude }),
        }),
      ).toMatch(/^anthropic:acct-[0-9a-f]{8}$/);
    });

    it("takes the latest of two removals, and never an id of another provider or of a router", () => {
      const account = { accountId: "person-1", organizationId: "org-1" };
      const store = withRemoved({
        "anthropic:acct-00000001": { ...removedClaude, removedAt: 1 },
        "anthropic:acct-00000002": { ...removedClaude, removedAt: 2 },
        "anthropic:via:cliproxy:a5": { ...removedClaude, removedAt: 3 },
        "xai:default": { ...removedClaude, removedAt: 4 },
      });
      expect(chooseOAuthProfileId({ provider: "anthropic", account, store })).toBe("anthropic:acct-00000002");
    });

    it("leaves the id of a removed key alone too", () => {
      expect(
        chooseOAuthProfileId({
          provider: "anthropic",
          account: { accountId: "person-1", organizationId: "org-1" },
          store: storeWithProfiles({}),
          removedProfileIds: new Set(["anthropic:default"]),
        }),
      ).toMatch(/^anthropic:acct-[0-9a-f]{8}$/);
    });
  });

  it("draws again while the minted id is taken", () => {
    const store = storeWithProfiles({
      "anthropic:default": { type: "oauth", provider: "anthropic", expires: 1 },
      "anthropic:acct-00000001": { type: "oauth", provider: "anthropic", expires: 1 },
      "anthropic:acct-00000002": { type: "oauth", provider: "anthropic", expires: 1 },
    });
    const draws = ["00000001", "00000002", "00000003"];
    const mintSuffix = vi.fn(() => draws.shift() ?? "ffffffff");
    expect(
      chooseOAuthProfileId({ provider: "anthropic", account: { email: "new@example.com" }, store, mintSuffix }),
    ).toBe("anthropic:acct-00000003");
    expect(mintSuffix).toHaveBeenCalledTimes(3);
  });

  it("gives up with an error rather than spin on a suffix source that only returns taken ids", () => {
    const store = storeWithProfiles({
      "anthropic:default": { type: "oauth", provider: "anthropic", expires: 1 },
      "anthropic:acct-00000001": { type: "oauth", provider: "anthropic", expires: 1 },
    });
    expect(() => chooseOAuthProfileId({ provider: "anthropic", store, mintSuffix: () => "00000001" })).toThrow(
      /could not mint/,
    );
  });

  it("reconnects an account stored under an older email-derived id in place", () => {
    const store = storeWithProfiles(
      {
        "openai-codex:default": { type: "oauth", provider: "openai-codex", expires: 1 },
        "openai-codex:alex-example.com": { type: "oauth", provider: "openai-codex", expires: 1 },
      },
      {
        "openai-codex:default": { email: "sam@example.com" },
        "openai-codex:alex-example.com": { email: "alex@example.com" },
      },
    );
    const mintSuffix = vi.fn(() => "0000000a");
    expect(
      chooseOAuthProfileId({
        provider: "openai-codex",
        account: { email: "Alex@Example.com" },
        preferredProfileId: "openai-codex:default",
        store,
        mintSuffix,
      }),
    ).toBe("openai-codex:alex-example.com");
    expect(mintSuffix).not.toHaveBeenCalled();
  });

  it("mints an opaque id when identity is unavailable", () => {
    const store = storeWithProfiles({
      "qwen-portal:default": {
        type: "oauth",
        provider: "qwen-portal",
        expires: 1,
      },
      "qwen-portal:account-2": {
        type: "oauth",
        provider: "qwen-portal",
        expires: 1,
      },
    });

    expect(
      chooseOAuthProfileId({
        provider: "qwen-portal",
        preferredProfileId: "qwen-portal:default",
        store,
      }),
    ).toMatch(/^qwen-portal:acct-[0-9a-f]{8}$/);
  });
});

describe("upsertOAuthAccountProfileVaultBacked", () => {
  let agentDir: string;

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oauth-profile-allocation-"));
    mocks.storeOAuthCredential.mockClear();
  });

  afterEach(() => {
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  afterAll(() => {
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
  });

  it("serializes concurrent different-account connects without overwriting", async () => {
    const [first, second] = await Promise.all([
      upsertOAuthAccountProfileVaultBacked({
        preferredProfileId: "xai:default",
        credential: oauth("xai", "a"),
        account: { provider: "xai", profileSource: "oauth", userId: "user-a" },
        agentDir,
      }),
      upsertOAuthAccountProfileVaultBacked({
        preferredProfileId: "xai:default",
        credential: oauth("xai", "b"),
        account: { provider: "xai", profileSource: "oauth", userId: "user-b" },
        agentDir,
      }),
    ]);

    const ids = [first.profileId, second.profileId];
    expect(ids).toContain("xai:default");
    const secondId = ids.find((id) => id !== "xai:default") ?? "";
    expect(secondId).toMatch(/^xai:acct-[0-9a-f]{8}$/);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore & { accounts?: Record<string, { userId?: string }> };
    expect(Object.keys(persisted.profiles)).toHaveLength(2);
    expect(new Set([persisted.accounts?.["xai:default"]?.userId, persisted.accounts?.[secondId]?.userId])).toEqual(
      new Set(["user-a", "user-b"]),
    );
    expect(JSON.stringify(persisted)).not.toContain("access-a");
    expect(JSON.stringify(persisted)).not.toContain("refresh-b");
  });

  it("writes a D3 sign-in beside the router's D3 account and leaves the router account untouched (T-1206)", async () => {
    const before = {
      version: 1,
      profiles: { "anthropic:via:cliproxy:a5": routerAccountA5() },
      accounts: { "anthropic:via:cliproxy:a5": { provider: "anthropic", accountId: "acct-d3" } },
    };
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(before));

    const stored = await upsertOAuthAccountProfileVaultBacked({
      credential: oauth("anthropic", "d3"),
      account: { provider: "anthropic", profileSource: "oauth", accountId: "acct-d3" },
      agentDir,
    });

    expect(stored.profileId).not.toBe("anthropic:via:cliproxy:a5");
    expect(stored.created).toBe(true);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(persisted.profiles["anthropic:via:cliproxy:a5"]).toEqual(before.profiles["anthropic:via:cliproxy:a5"]);
    expect(persisted.profiles[stored.profileId]?.type).toBe("oauth");
  });

  it("coalesces concurrent reconnects for the same identity", async () => {
    const results = await Promise.all([
      upsertOAuthAccountProfileVaultBacked({
        preferredProfileId: "anthropic:default",
        credential: oauth("anthropic", "first"),
        account: { provider: "anthropic", profileSource: "oauth", accountId: "account-a" },
        agentDir,
      }),
      upsertOAuthAccountProfileVaultBacked({
        preferredProfileId: "anthropic:default",
        credential: oauth("anthropic", "second"),
        account: { provider: "anthropic", profileSource: "oauth", accountId: "account-a" },
        agentDir,
      }),
    ]);

    expect(results.map((result) => result.profileId)).toEqual(["anthropic:default", "anthropic:default"]);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(Object.keys(persisted.profiles)).toEqual(["anthropic:default"]);
  });

  it("brings a removed Claude account back under its id, and gives another account a new one", async () => {
    const signIn = (person: string) =>
      upsertOAuthAccountProfileVaultBacked({
        preferredProfileId: "anthropic:default",
        credential: oauth("anthropic", person),
        account: {
          provider: "anthropic",
          profileSource: "oauth",
          accountId: person,
          email: "shared@example.com",
          details: { organizationUuid: "org-1" },
        },
        agentDir,
      });
    expect((await signIn("person-1")).profileId).toBe("anthropic:default");
    await deleteAuthProfile({ profileId: "anthropic:default", agentDir });

    const other = await signIn("person-2");
    expect(other.profileId).toMatch(/^anthropic:acct-[0-9a-f]{8}$/);
    const back = await signIn("person-1");
    expect(back).toMatchObject({ profileId: "anthropic:default", created: true });
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(Object.keys(persisted.profiles).toSorted()).toEqual([other.profileId, "anthropic:default"].toSorted());
    expect(persisted.externalCliRemoved?.["anthropic:default"]).toBeUndefined();
  });

  it("keeps the same Google email in different projects distinct", async () => {
    const preferredProfileId = "google-gemini-cli:person@example.test";
    const first = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId,
      credential: {
        ...oauth("google-gemini-cli", "project-a"),
        email: "person@example.test",
        projectId: "project-a",
      },
      agentDir,
    });
    const second = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId,
      credential: {
        ...oauth("google-gemini-cli", "project-b"),
        email: "person@example.test",
        projectId: "project-b",
      },
      agentDir,
    });

    expect(first.profileId).toBe("google-gemini-cli:default");
    expect(second.profileId).toMatch(/^google-gemini-cli:acct-[0-9a-f]{8}$/);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore & { accounts?: Record<string, { accountId?: string }> };
    expect(persisted.accounts?.["google-gemini-cli:default"]?.accountId).toBe("project-a");
    expect(persisted.accounts?.[second.profileId]?.accountId).toBe("project-b");
  });

  // The write a reconnect of a signed-out account makes (2026-09-28). The
  // dashboard's "signed out" alert is a projection of exactly two stored facts,
  // an expired row and a terminal refresh failure, so a sign-in of the same
  // account must replace both on the SAME row, or the alert outlives it.
  it("keeps one row when the same second account connects twice", async () => {
    const account = { provider: "anthropic", profileSource: "oauth" as const, email: "alex@example.com" };
    await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "first"),
      account: { provider: "anthropic", profileSource: "oauth", email: "sam@example.com" },
      agentDir,
    });
    const once = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "a1"),
      account,
      agentDir,
    });
    const twice = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:default",
      credential: oauth("anthropic", "a2"),
      account,
      agentDir,
    });

    expect(once.profileId).toMatch(/^anthropic:acct-[0-9a-f]{8}$/);
    expect(once.created).toBe(true);
    expect(twice).toMatchObject({ profileId: once.profileId, created: false });
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(Object.keys(persisted.profiles).toSorted()).toEqual(["anthropic:default", once.profileId].toSorted());
  });

  it("reconnects a signed-out account in place and clears what made it signed out", async () => {
    const { buildProviderHealthSnapshot } = await import("../../gateway/server-methods/provider-health.js");
    const now = Date.now();
    const seeded = {
      version: 1,
      profiles: {
        "anthropic:d3": {
          type: "oauth",
          provider: "anthropic",
          access: "access-dead", // secret-scan-ok: synthetic fixture
          refresh: "refresh-dead", // secret-scan-ok: synthetic fixture
          expires: now - 3 * 60 * 60_000,
          metadata: { displayName: "D3" },
        },
      },
      accounts: {
        "anthropic:d3": { provider: "anthropic", profileSource: "oauth", accountId: "account-d3" },
      },
      usageStats: {
        "anthropic:d3": {
          oauthRefreshFailure: {
            credentialHash: "dead",
            kind: "terminal",
            attemptCount: 1,
            failedAt: now - 5 * 60 * 60_000,
          },
          disabledUntil: now + 60 * 60_000,
          disabledReason: "auth_permanent",
        },
      },
    };
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify(seeded));
    expect(
      buildProviderHealthSnapshot(seeded as unknown as AuthProfileStore, now).issues.map((issue) => issue.reason),
    ).toEqual(["auth_permanent"]);

    const result = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:d3",
      credential: oauth("anthropic", "fresh"),
      account: { provider: "anthropic", profileSource: "oauth", accountId: "account-d3" },
      newProfileMetadata: { displayName: "not for an existing row" },
      agentDir,
    });

    expect(result).toMatchObject({ profileId: "anthropic:d3", created: false });
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(Object.keys(persisted.profiles)).toEqual(["anthropic:d3"]);
    const row = persisted.profiles["anthropic:d3"] as OAuthCredential;
    expect(row.expires).toBeGreaterThan(now);
    expect(row.metadata?.displayName).toBe("D3");
    expect(persisted.usageStats?.["anthropic:d3"]?.oauthRefreshFailure).toBeUndefined();
    expect(persisted.usageStats?.["anthropic:d3"]?.disabledUntil).toBeUndefined();
    expect(buildProviderHealthSnapshot(persisted, now).issues).toEqual([]);
  });

  it("gives a new row the reconnect's carried name and leaves an existing account's own name alone", async () => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:d1": {
            type: "oauth",
            provider: "anthropic",
            access: "access-d1", // secret-scan-ok: synthetic fixture
            refresh: "refresh-d1", // secret-scan-ok: synthetic fixture
            expires: Date.now() + 60_000,
            metadata: { displayName: "D1" },
          },
        },
        accounts: { "anthropic:d1": { provider: "anthropic", profileSource: "oauth", accountId: "account-d1" } },
      }),
    );

    // The browser signed in as D1 while the operator was reconnecting D3: the
    // row it lands on already exists, so D3's name must not be written onto it.
    const existing = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:d3",
      credential: oauth("anthropic", "d1-again"),
      account: { provider: "anthropic", profileSource: "oauth", accountId: "account-d1" },
      newProfileMetadata: { displayName: "D3" },
      agentDir,
    });
    // A genuinely new account opens a row, and that row takes the name (#485).
    const fresh = await upsertOAuthAccountProfileVaultBacked({
      preferredProfileId: "anthropic:d3",
      credential: oauth("anthropic", "new"),
      account: { provider: "anthropic", profileSource: "oauth", accountId: "account-new" },
      newProfileMetadata: { displayName: "D3" },
      agentDir,
    });

    expect(existing).toMatchObject({ profileId: "anthropic:d1", created: false });
    expect(fresh.created).toBe(true);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(persisted.profiles["anthropic:d1"]?.metadata?.displayName).toBe("D1");
    expect(persisted.profiles[fresh.profileId]?.metadata?.displayName).toBe("D3");
  });
});
