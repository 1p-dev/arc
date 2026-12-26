import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SecretRef } from "../config/types.secrets.js";
import { storeProviderAuthProfile } from "../plugins/provider-auth-helpers.js";
import {
  setByteplusApiKey,
  setCloudflareAiGatewayConfig,
  setMoonshotApiKey,
  setOpencodeZenApiKey,
  setOpenaiApiKey,
  setVolcengineApiKey,
} from "../plugins/provider-auth-storage.js";
import { resolveSecretRefString } from "../secrets/resolve.js";
import { createVaultSecretRefResolver } from "../vault/runtime.js";
import { createAuthTestLifecycle, readAuthProfilesForAgent, setupAuthTestEnv } from "./test-wizard-helpers.js";

// These cases read the PER-AGENT auth store under their temp state dir; the
// system default now resolves the one canonical HOME-relative store
// (src/agents/auth-profiles/paths.ts). Opt out at module scope -- the decision
// is memoised on the first resolveAuthStorePath call.
const previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

afterAll(() => {
  if (previousSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
  }
});

/**
 * Literal secrets are captured into the encrypted vault, so the stored profile
 * keeps a native VaultRef rather than inline material
 * (src/agents/auth-profiles/profiles.ts upsertAuthProfileVaultBacked). Resolve
 * it the way the runtime would.
 */
async function resolveVaultBackedKey(profile: {
  key?: string;
  keyRef?: unknown;
  provider?: string;
}): Promise<string | undefined> {
  if (typeof profile.key === "string") {
    return profile.key;
  }
  const ref = profile.keyRef as SecretRef | undefined;
  if (!ref || ref.source !== "vault") {
    return undefined;
  }
  const integrationId = `provider:${(profile.provider ?? "").trim().toLowerCase()}`;
  return await resolveSecretRefString(ref, {
    config: {} as PlayerOneConfig,
    env: process.env,
    vaultResolver: createVaultSecretRefResolver({
      principalType: "integration",
      principalId: integrationId,
      consumer: integrationId,
      purpose: "onboard auth credentials test read-back",
    }),
  });
}

describe("onboard auth credentials secret refs", () => {
  const lifecycle = createAuthTestLifecycle([
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_AGENT_DIR",
    "PI_CODING_AGENT_DIR",
    "MOONSHOT_API_KEY",
    "OPENAI_API_KEY",
    "CLOUDFLARE_AI_GATEWAY_API_KEY",
    "VOLCANO_ENGINE_API_KEY",
    "BYTEPLUS_API_KEY",
    "OPENCODE_API_KEY",
  ]);

  afterEach(async () => {
    await lifecycle.cleanup();
  });

  type AuthProfileEntry = {
    key?: string;
    keyRef?: unknown;
    metadata?: unknown;
    provider?: string;
  };

  async function withAuthEnv(
    prefix: string,
    run: (env: Awaited<ReturnType<typeof setupAuthTestEnv>>) => Promise<void>,
  ) {
    const env = await setupAuthTestEnv(prefix);
    lifecycle.setStateDir(env.stateDir);
    await run(env);
  }

  async function readProfile(agentDir: string, profileId: string): Promise<AuthProfileEntry | undefined> {
    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<string, AuthProfileEntry>;
    }>(agentDir);
    return parsed.profiles?.[profileId];
  }

  async function expectStoredAuthKey(params: {
    prefix: string;
    envVar?: string;
    envValue?: string;
    profileId: string;
    apply: (agentDir: string) => Promise<void>;
    expected?: AuthProfileEntry;
    absent?: Array<keyof AuthProfileEntry>;
    /**
     * The non-ref path captures the material itself. It is held in the vault, so
     * the profile carries a native VaultRef and no inline key; assert that the
     * captured material round-trips and that no ENV reference was recorded.
     */
    expectedMaterial?: string;
  }) {
    await withAuthEnv(params.prefix, async (env) => {
      if (params.envVar && params.envValue !== undefined) {
        process.env[params.envVar] = params.envValue;
      }
      await params.apply(env.agentDir);
      const profile = await readProfile(env.agentDir, params.profileId);
      if (params.expected) {
        expect(profile).toMatchObject(params.expected);
      }
      if (params.expectedMaterial !== undefined) {
        expect(profile?.key).toBeUndefined();
        expect(profile?.keyRef).toMatchObject({ source: "vault", provider: "player-one" });
        expect(await resolveVaultBackedKey(profile ?? {})).toBe(params.expectedMaterial);
      }
      for (const key of params.absent ?? []) {
        expect(profile?.[key]).toBeUndefined();
      }
    });
  }

  it("captures an env-backed moonshot key as material, not an env ref, by default", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-",
      envVar: "MOONSHOT_API_KEY",
      envValue: "sk-moonshot-env",
      profileId: "moonshot:default",
      apply: async () => {
        await setMoonshotApiKey("sk-moonshot-env");
      },
      expectedMaterial: "sk-moonshot-env",
    });
  });

  // A profile that only references the environment is no connection
  // (operator, 2026-11-13): ref mode, and a ${NAME} input, import the key the
  // variable holds into the Vault instead.
  it("imports an env-backed moonshot key into the Vault when secret-input-mode=ref", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-ref-",
      envVar: "MOONSHOT_API_KEY",
      envValue: "sk-moonshot-env",
      profileId: "moonshot:default",
      apply: async (agentDir) => {
        await setMoonshotApiKey("sk-moonshot-env", agentDir, { secretInputMode: "ref" }); // pragma: allowlist secret
      },
      expectedMaterial: "sk-moonshot-env",
    });
  });

  it("imports a ${ENV} moonshot input, and refuses one whose variable is unset", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-inline-ref-",
      envVar: "MOONSHOT_API_KEY",
      envValue: "sk-moonshot-inline",
      profileId: "moonshot:default",
      apply: async () => {
        await setMoonshotApiKey("${MOONSHOT_API_KEY}");
      },
      expectedMaterial: "sk-moonshot-inline",
    });
    await withAuthEnv("player-one-onboard-auth-credentials-inline-unset-", async (env) => {
      delete process.env.MOONSHOT_API_KEY;
      await expect(setMoonshotApiKey("${MOONSHOT_API_KEY}", env.agentDir)).rejects.toThrow(/MOONSHOT_API_KEY/);
      // No profile is written (the store file may not exist at all).
      expect(await readProfile(env.agentDir, "moonshot:default").catch(() => undefined)).toBeUndefined();
    });
  });

  it("captures a literal moonshot key as material when no env ref applies", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-plaintext-",
      envVar: "MOONSHOT_API_KEY",
      envValue: "sk-moonshot-other",
      profileId: "moonshot:default",
      apply: async () => {
        await setMoonshotApiKey("sk-moonshot-plaintext");
      },
      expectedMaterial: "sk-moonshot-plaintext",
    });
  });

  it("keeps a local server's stand-in key in the profile, and puts a real key for it in the Vault", async () => {
    const store = (key: string) => async (agentDir: string) => {
      await storeProviderAuthProfile({
        preferredProfileId: "ollama:default",
        credential: { type: "api_key", provider: "ollama", key },
        agentDir,
      });
    };
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-stand-in-",
      profileId: "ollama:default",
      apply: store("ollama-local"),
      expected: { key: "ollama-local" },
      absent: ["keyRef"],
    });
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-ollama-key-",
      profileId: "ollama:default",
      apply: store("ollama-fixture-key"),
      expectedMaterial: "ollama-fixture-key",
    });
  });

  it("preserves cloudflare metadata when importing the key in ref mode", async () => {
    const env = await setupAuthTestEnv("player-one-onboard-auth-credentials-cloudflare-");
    lifecycle.setStateDir(env.stateDir);
    process.env.CLOUDFLARE_AI_GATEWAY_API_KEY = "cf-secret"; // pragma: allowlist secret

    await setCloudflareAiGatewayConfig("account-1", "gateway-1", "cf-secret", env.agentDir, {
      secretInputMode: "ref", // pragma: allowlist secret
    });

    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<string, { key?: string; keyRef?: unknown; metadata?: unknown }>;
    }>(env.agentDir);
    expect(parsed.profiles?.["cloudflare-ai-gateway:default"]).toMatchObject({
      keyRef: { source: "vault", provider: "player-one" },
      metadata: { accountId: "account-1", gatewayId: "gateway-1" },
    });
    expect(parsed.profiles?.["cloudflare-ai-gateway:default"]?.key).toBeUndefined();
  });

  it("captures an env-backed openai key as material, not an env ref, by default", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-openai-",
      envVar: "OPENAI_API_KEY",
      envValue: "sk-openai-env",
      profileId: "openai:default",
      apply: async () => {
        await setOpenaiApiKey("sk-openai-env");
      },
      expectedMaterial: "sk-openai-env",
    });
  });

  it("imports an env-backed openai key into the Vault in ref mode", async () => {
    await expectStoredAuthKey({
      prefix: "player-one-onboard-auth-credentials-openai-ref-",
      envVar: "OPENAI_API_KEY",
      envValue: "sk-openai-env",
      profileId: "openai:default",
      apply: async (agentDir) => {
        await setOpenaiApiKey("sk-openai-env", agentDir, { secretInputMode: "ref" }); // pragma: allowlist secret
      },
      expectedMaterial: "sk-openai-env",
    });
  });

  it("imports env-backed volcengine and byteplus keys into the Vault in ref mode", async () => {
    const env = await setupAuthTestEnv("player-one-onboard-auth-credentials-volc-byte-");
    lifecycle.setStateDir(env.stateDir);
    process.env.VOLCANO_ENGINE_API_KEY = "volcengine-secret"; // pragma: allowlist secret
    process.env.BYTEPLUS_API_KEY = "byteplus-secret"; // pragma: allowlist secret

    await setVolcengineApiKey("volcengine-secret", env.agentDir, { secretInputMode: "ref" }); // pragma: allowlist secret
    await setByteplusApiKey("byteplus-secret", env.agentDir, { secretInputMode: "ref" }); // pragma: allowlist secret

    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<string, { key?: string; keyRef?: unknown }>;
    }>(env.agentDir);

    for (const [profileId, provider, material] of [
      ["volcengine:default", "volcengine", "volcengine-secret"],
      ["byteplus:default", "byteplus", "byteplus-secret"],
    ] as const) {
      const profile = parsed.profiles?.[profileId];
      expect(profile, profileId).toMatchObject({ keyRef: { source: "vault", provider: "player-one" } });
      expect(profile?.key).toBeUndefined();
      expect(await resolveVaultBackedKey({ ...profile, provider })).toBe(material);
    }
  });

  it("stores shared OpenCode credentials for both runtime providers", async () => {
    const env = await setupAuthTestEnv("player-one-onboard-auth-credentials-opencode-");
    lifecycle.setStateDir(env.stateDir);
    process.env.OPENCODE_API_KEY = "sk-opencode-env"; // pragma: allowlist secret

    await setOpencodeZenApiKey("sk-opencode-env", env.agentDir, {
      secretInputMode: "ref", // pragma: allowlist secret
    });

    const parsed = await readAuthProfilesForAgent<{
      profiles?: Record<string, { key?: string; keyRef?: unknown }>;
    }>(env.agentDir);

    for (const profileId of ["opencode:default", "opencode-go:default"]) {
      expect(parsed.profiles?.[profileId], profileId).toMatchObject({
        keyRef: { source: "vault", provider: "player-one" },
      });
      expect(parsed.profiles?.[profileId]?.key).toBeUndefined();
    }
  });
});
