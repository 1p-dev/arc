import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveApiKeyForProfile } from "./oauth.js";
import type { AuthProfileStore } from "./types.js";

function cfgFor(profileId: string, provider: string, mode: "api_key" | "token" | "oauth") {
  return {
    auth: {
      profiles: {
        [profileId]: { provider, mode },
      },
    },
  } satisfies PlayerOneConfig;
}

function tokenStore(params: {
  profileId: string;
  provider: string;
  token?: string;
  expires?: number;
}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [params.profileId]: {
        type: "token",
        provider: params.provider,
        token: params.token,
        ...(params.expires !== undefined ? { expires: params.expires } : {}),
      },
    },
  };
}

function githubCopilotTokenStore(profileId: string, includeInlineToken = true): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [profileId]: {
        type: "token",
        provider: "github-copilot",
        ...(includeInlineToken ? { token: "" } : {}),
        tokenRef: { source: "env", provider: "default", id: "GITHUB_TOKEN" },
      },
    },
  };
}

async function resolveWithConfig(params: {
  profileId: string;
  provider: string;
  mode: "api_key" | "token" | "oauth";
  store: AuthProfileStore;
}) {
  return resolveApiKeyForProfile({
    cfg: cfgFor(params.profileId, params.provider, params.mode),
    store: params.store,
    profileId: params.profileId,
  });
}

async function withEnvVar<T>(key: string, value: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env[key];
  process.env[key] = value;
  try {
    return await run();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

describe("resolveApiKeyForProfile config compatibility", () => {
  it("accepts token credentials when config mode is oauth", async () => {
    const profileId = "anthropic:token";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]: {
          type: "token",
          provider: "anthropic",
          token: "tok-123",
        },
      },
    };

    const result = await resolveApiKeyForProfile({
      cfg: cfgFor(profileId, "anthropic", "oauth"),
      store,
      profileId,
    });
    expect(result).toEqual({
      apiKey: "tok-123", // pragma: allowlist secret
      provider: "anthropic",
      email: undefined,
    });
  });

  it("rejects token credentials when config mode is api_key", async () => {
    const profileId = "anthropic:token";
    const result = await resolveWithConfig({
      profileId,
      provider: "anthropic",
      mode: "api_key",
      store: tokenStore({
        profileId,
        provider: "anthropic",
        token: "tok-123",
      }),
    });

    expect(result).toBeNull();
  });

  it("rejects credentials when provider does not match config", async () => {
    const profileId = "anthropic:token";
    const result = await resolveWithConfig({
      profileId,
      provider: "openai",
      mode: "token",
      store: tokenStore({
        profileId,
        provider: "anthropic",
        token: "tok-123",
      }),
    });
    expect(result).toBeNull();
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "accepts oauth credentials when config mode is token (bidirectional compat)",
    async () => {
      const profileId = "anthropic:oauth";
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "anthropic",
            access: "access-123",
            refresh: "refresh-123",
            expires: Date.now() + 60_000,
          },
        },
      };

      const result = await resolveApiKeyForProfile({
        cfg: cfgFor(profileId, "anthropic", "token"),
        store,
        profileId,
      });
      // token ↔ oauth are bidirectionally compatible bearer-token auth paths.
      expect(result).toEqual({
        apiKey: "access-123", // pragma: allowlist secret
        provider: "anthropic",
        email: undefined,
      });
    },
  );
});

describe("resolveApiKeyForProfile token expiry handling", () => {
  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "accepts token credentials when expires is undefined",
    async () => {
      const profileId = "anthropic:token-no-expiry";
      const result = await resolveWithConfig({
        profileId,
        provider: "anthropic",
        mode: "token",
        store: tokenStore({
          profileId,
          provider: "anthropic",
          token: "tok-123",
        }),
      });
      expect(result).toEqual({
        apiKey: "tok-123", // pragma: allowlist secret
        provider: "anthropic",
        email: undefined,
      });
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "accepts token credentials when expires is in the future",
    async () => {
      const profileId = "anthropic:token-valid-expiry";
      const result = await resolveWithConfig({
        profileId,
        provider: "anthropic",
        mode: "token",
        store: tokenStore({
          profileId,
          provider: "anthropic",
          token: "tok-123",
          expires: Date.now() + 60_000,
        }),
      });
      expect(result).toEqual({
        apiKey: "tok-123", // pragma: allowlist secret
        provider: "anthropic",
        email: undefined,
      });
    },
  );

  it("returns null for expired token credentials", async () => {
    const profileId = "anthropic:token-expired";
    const result = await resolveWithConfig({
      profileId,
      provider: "anthropic",
      mode: "token",
      store: tokenStore({
        profileId,
        provider: "anthropic",
        token: "tok-expired",
        expires: Date.now() - 1_000,
      }),
    });
    expect(result).toBeNull();
  });

  it("returns null for token credentials when expires is 0", async () => {
    const profileId = "anthropic:token-no-expiry";
    const result = await resolveWithConfig({
      profileId,
      provider: "anthropic",
      mode: "token",
      store: tokenStore({
        profileId,
        provider: "anthropic",
        token: "tok-123",
        expires: 0,
      }),
    });
    expect(result).toBeNull();
  });

  it("returns null for token credentials when expires is invalid (NaN)", async () => {
    const profileId = "anthropic:token-invalid-expiry";
    const store = tokenStore({
      profileId,
      provider: "anthropic",
      token: "tok-123",
    });
    store.profiles[profileId] = {
      ...store.profiles[profileId],
      type: "token",
      provider: "anthropic",
      token: "tok-123",
      expires: Number.NaN,
    };
    const result = await resolveWithConfig({
      profileId,
      provider: "anthropic",
      mode: "token",
      store,
    });
    expect(result).toBeNull();
  });
});

describe("resolveApiKeyForProfile and a reference to the environment", () => {
  // Operator, 2026-11-13: a profile whose key only points at an environment
  // variable is not a connection, so dispatch never resolves one, whatever
  // the variable holds. The store drops such a profile on load; this holds
  // for one handed in from anywhere else.
  it("resolves none of the ways a profile can point at the environment, with each variable set", async () => {
    const profiles: AuthProfileStore["profiles"] = {
      "openai:ref": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
      },
      "openai:inline": { type: "api_key", provider: "openai", key: "${OPENAI_API_KEY}" },
      "github-copilot:ref": githubCopilotTokenStore("x").profiles.x,
      "github-copilot:ref-only": githubCopilotTokenStore("x", false).profiles.x,
      "github-copilot:inline": { type: "token", provider: "github-copilot", token: "${GITHUB_TOKEN}" },
    };
    await withEnvVar("OPENAI_API_KEY", "sk-openai-env", async () => {
      await withEnvVar("GITHUB_TOKEN", "gh-env-token", async () => {
        for (const [profileId, credential] of Object.entries(profiles)) {
          const mode = credential.type === "api_key" ? "api_key" : "token";
          await expect(
            resolveApiKeyForProfile({
              cfg: cfgFor(profileId, credential.provider, mode),
              store: { version: 1, profiles: { [profileId]: credential } },
              profileId,
            }),
            profileId,
          ).resolves.toBeNull();
        }
      });
    });
  });
});
