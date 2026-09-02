import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const mocks = vi.hoisted(() => ({
  storeOAuthCredential: vi.fn(
    async ({ profileId, credential }: { profileId: string; credential: OAuthCredential }) => {
      const ref = { source: "vault" as const, provider: "easy", id: `item:${profileId}` };
      const { access: _access, refresh: _refresh, ...publicCredential } = credential;
      return {
        credential: { ...publicCredential, oauthRef: ref },
        item: { id: ref.id },
        ref,
      };
    },
  ),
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

const previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

const { chooseOAuthProfileId } = await import("./accounts.js");
const { upsertOAuthAccountProfileVaultBacked } = await import("./profiles.js");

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
    ).toBe("openai-codex:user-b-workspace-a");
  });

  it("keeps a provider builder's free legacy profile id", () => {
    expect(
      chooseOAuthProfileId({
        provider: "google-gemini-cli",
        account: { email: "person@example.test" },
        preferredProfileId: "google-gemini-cli:person@example.test",
        store: storeWithProfiles({}),
      }),
    ).toBe("google-gemini-cli:person@example.test");
  });

  it("allocates account slots when identity is unavailable", () => {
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
    ).toBe("qwen-portal:account-3");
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
      delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
    } else {
      process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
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

    expect(new Set([first.profileId, second.profileId])).toEqual(
      new Set(["xai:default", "xai:user-b"]),
    );
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore & { accounts?: Record<string, { userId?: string }> };
    expect(Object.keys(persisted.profiles)).toHaveLength(2);
    expect(persisted.accounts?.["xai:default"]?.userId).toBe("user-a");
    expect(persisted.accounts?.["xai:user-b"]?.userId).toBe("user-b");
    expect(JSON.stringify(persisted)).not.toContain("access-a");
    expect(JSON.stringify(persisted)).not.toContain("refresh-b");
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

    expect(results.map((result) => result.profileId)).toEqual([
      "anthropic:default",
      "anthropic:default",
    ]);
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore;
    expect(Object.keys(persisted.profiles)).toEqual(["anthropic:default"]);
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

    expect(first.profileId).toBe(preferredProfileId);
    expect(second.profileId).toBe("google-gemini-cli:project-b");
    const persisted = JSON.parse(
      fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8"),
    ) as AuthProfileStore & { accounts?: Record<string, { accountId?: string }> };
    expect(persisted.accounts?.[preferredProfileId]?.accountId).toBe("project-a");
    expect(persisted.accounts?.["google-gemini-cli:project-b"]?.accountId).toBe("project-b");
  });
});
