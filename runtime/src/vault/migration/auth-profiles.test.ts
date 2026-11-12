import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateStoredCredentialEligibility } from "../../agents/auth-profiles/credential-state.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveApiKeyForProvider } from "../../agents/model-auth.js";
import { resolveStoredProviderApiKey } from "../../agents/providers/discovery-cache.js";
import { StaticVaultKeyProvider } from "../key-provider.js";
import { resolveOAuthCredential } from "../oauth-credentials.js";
import { closeVaultRuntimeForTests, setVaultRuntimeOptionsForTests } from "../runtime.js";
import { VaultService } from "../service.js";
import { VaultStore } from "../store.js";
import type { VaultAuthorizationContext, VaultRef } from "../types.js";
import {
  applyVaultProfilesToAuthStore,
  buildIntegrationEnvironmentVaultTargets,
  buildProviderTtsVaultTargets,
  buildProviderWebVaultTargets,
  isVaultCutoverCredential,
} from "./auth-profiles.js";
import { importProviderEnvironmentMigration } from "./import.js";
import { discoverProviderCredentialCandidates } from "./provider-credentials.js";
import { discoverProviderEnvironmentCandidates } from "./provider-env.js";
import type { VaultMigrationCandidate } from "./types.js";

const mainContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:test-migration",
  consumer: "vault-migration",
  purpose: "provider cutover",
  operator: true,
};

describe("provider auth-profile vault cutover", () => {
  let root: string;
  let dbPath: string;
  let keyProvider: StaticVaultKeyProvider;
  let store: VaultStore;
  let service: VaultService;
  let previousOpenAiKey: string | undefined;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-profile-cutover-"));
    dbPath = path.join(root, "vault.db");
    keyProvider = new StaticVaultKeyProvider({
      activeKeyId: "cutover-key",
      keys: { "cutover-key": Buffer.alloc(32, 29) },
      protection: "memory",
    });
    store = new VaultStore({ dbPath, keyProvider });
    service = new VaultService({ store });
    await service.initialize();
    previousOpenAiKey = process.env.OPENAI_API_KEY;
  });

  afterEach(() => {
    closeVaultRuntimeForTests();
    store.close();
    if (previousOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = previousOpenAiKey;
    } // secret-scan-ok
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function importedOpenAi() {
    const env = { OPENAI_API_KEY: "vault-backed-openai-key" }; // secret-scan-ok
    const imported = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env,
      authStore: { version: 1, profiles: {} },
    });
    const record = imported.records[0];
    if (!record?.ref) {
      throw new Error("Expected imported OpenAI ref");
    }
    const candidates = discoverProviderEnvironmentCandidates({ env }).candidates;
    return { env, ref: record.ref, candidates };
  }

  it("adds native refs after existing profiles without changing previous precedence", async () => {
    const imported = await importedOpenAi();
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:existing": {
          type: "api_key",
          provider: "openai",
          key: "existing-profile-key",
        },
      },
    };
    const result = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: imported.candidates,
      refs: new Map<string, VaultRef>([[imported.candidates[0].sourceId, imported.ref]]),
    });
    const created = result.records[0];
    expect(created).toMatchObject({ provider: "openai", status: "created" });
    expect(authStore.order?.openai).toEqual(["openai:existing", created?.profileId]);
    expect(authStore.profiles[created.profileId!]).toMatchObject({
      type: "api_key",
      keyRef: imported.ref,
      metadata: { vaultCutover: "player-one-vault-v1" },
    });
    expect(authStore.profiles[created.profileId!]).not.toHaveProperty("key");
    expect(
      evaluateStoredCredentialEligibility({
        credential: /* secret-scan-ok: ref-only fixture */ authStore.profiles[created.profileId!],
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });
  });

  it("reuses the profile an older build bound under its own source id, instead of adding a second (ruling 45)", () => {
    const ref: VaultRef = { source: "vault", provider: "player-one", id: "item-imported-earlier" };
    const material = Buffer.from("config-held-openai-key", "utf8"); // secret-scan-ok
    const candidate: VaultMigrationCandidate = {
      sourceId: "player-one-config:models.providers.openai.apiKey",
      legacySourceIds: ["openclaw-config:models.providers.openai.apiKey"],
      sourceType: "player-one-config",
      sourceName: "models.providers.openai.apiKey",
      title: "models.providers.openai.apiKey",
      kind: "api-key",
      providers: ["openai"],
      consumers: ["provider:openai"],
      precedence: 0,
      status: "ready",
      tokenCredential: false,
      oauthCredential: false,
      material,
    };
    // The profile id and source the build before the rename wrote.
    const oldProfileId = "openai:vault-openclaw-config-models-providers-openai-apikey";
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        [oldProfileId]: {
          type: "api_key",
          provider: "openai",
          keyRef: ref,
          metadata: {
            vaultCutover: "player-one-vault-v1",
            vaultCutoverMode: "secure",
            vaultMigrationSource: "openclaw-config:models.providers.openai.apiKey",
          },
        },
      },
    };

    const result = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: [candidate],
      refs: new Map([[candidate.sourceId, ref]]),
    });

    expect(result.records).toEqual([
      expect.objectContaining({ provider: "openai", profileId: oldProfileId, status: "already-configured" }),
    ]);
    expect(Object.keys(authStore.profiles)).toEqual([oldProfileId]);
  });

  it("resolves through the vault and never falls back to the legacy environment", async () => {
    const imported = await importedOpenAi();
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    const applied = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: imported.candidates,
      refs: new Map([[imported.candidates[0].sourceId, imported.ref]]),
    });
    const credential = authStore.profiles[applied.records[0].profileId!]; // secret-scan-ok
    expect(isVaultCutoverCredential(credential)).toBe(true);

    process.env.OPENAI_API_KEY = "legacy-environment-fallback"; // secret-scan-ok
    store.close();
    setVaultRuntimeOptionsForTests({
      dbPath,
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "cutover-key",
        keys: { "cutover-key": Buffer.alloc(32, 29) },
        protection: "memory",
      }),
    });
    await expect(resolveApiKeyForProvider({ provider: "openai", cfg: {}, store: authStore })).resolves.toMatchObject({
      apiKey: "vault-backed-openai-key", // secret-scan-ok
      source: `profile:${applied.records[0].profileId}`,
      environmentFallbacksDisabled: true,
    });
    await expect(
      resolveStoredProviderApiKey({
        provider: "openai",
        cfg: {},
        store: authStore,
        agentDir: root,
      }),
    ).resolves.toBe("vault-backed-openai-key");

    setVaultRuntimeOptionsForTests({ dbPath });
    await expect(resolveApiKeyForProvider({ provider: "openai", cfg: {}, store: authStore })).rejects.toThrow(
      /Vault-backed credentials/u,
    );
  });

  it("binds ENV credentials only to configured web surfaces", () => {
    const env = {
      GEMINI_API_KEY: "google-web-key", // secret-scan-ok
      BRAVE_API_KEY: "brave-web-key", // secret-scan-ok
      FIRECRAWL_API_KEY: "firecrawl-web-key", // secret-scan-ok
    };
    const candidates = discoverProviderEnvironmentCandidates({ env }).candidates;
    const refs = new Map<string, VaultRef>(
      candidates.map((candidate, index) => [
        candidate.sourceId,
        { source: "vault", provider: "player-one", id: `item-${index}` },
      ]),
    );
    const targets = buildProviderWebVaultTargets({
      config: {
        tools: {
          web: {
            search: { provider: "gemini" },
            fetch: { firecrawl: {} },
          },
        },
      },
      candidates,
      refs,
    });
    expect(targets.map((target) => target.path).toSorted()).toEqual([
      "plugins.entries.google.config.webSearch.apiKey",
      "tools.web.fetch.firecrawl.apiKey",
    ]);
    expect(buildProviderWebVaultTargets({ config: {}, candidates, refs })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "plugins.entries.brave.config.webSearch.apiKey" }),
        expect.objectContaining({ path: "plugins.entries.firecrawl.config.webSearch.apiKey" }),
        expect.objectContaining({ path: "plugins.entries.google.config.webSearch.apiKey" }),
        expect.objectContaining({ path: "tools.web.fetch.firecrawl.apiKey" }),
      ]),
    );
  });

  it("binds an OpenRouter environment key to Perplexity's search config and to no Perplexity profile", () => {
    const candidates = discoverProviderEnvironmentCandidates({
      env: { OPENROUTER_API_KEY: "openrouter-shared-key" }, // secret-scan-ok
    }).candidates;
    const refs = new Map<string, VaultRef>(
      candidates.map((candidate, index) => [
        candidate.sourceId,
        { source: "vault", provider: "player-one", id: `openrouter-item-${index}` },
      ]),
    );

    // Perplexity's search runs on that key, so it binds to the search config...
    expect(buildProviderWebVaultTargets({ config: {}, candidates, refs }).map((target) => target.path)).toContain(
      "plugins.entries.perplexity.config.webSearch.apiKey",
    );

    // ...but the key is OpenRouter's: the auth store gets an OpenRouter profile and no Perplexity one, which would
    // otherwise make Perplexity's chat provider send the OpenRouter key to api.perplexity.ai.
    const authStore: AuthProfileStore = { version: 1, profiles: {} };
    const applied = applyVaultProfilesToAuthStore({ store: authStore, candidates, refs });
    expect(applied.records.map((record) => record.provider)).toEqual(["openrouter"]);
    expect(Object.values(authStore.profiles).map((credential) => credential.provider)).toEqual(["openrouter"]);
  });

  it("prefers a Perplexity key to an OpenRouter one for Perplexity's search config", () => {
    const candidates = discoverProviderEnvironmentCandidates({
      env: { OPENROUTER_API_KEY: "openrouter-shared-key", PERPLEXITY_API_KEY: "perplexity-own-key" }, // secret-scan-ok
    }).candidates;
    const refs = new Map<string, VaultRef>(
      candidates.map((candidate) => [
        candidate.sourceId,
        { source: "vault", provider: "player-one", id: `ref-${candidate.sourceName}` },
      ]),
    );

    const target = buildProviderWebVaultTargets({ config: {}, candidates, refs }).find(
      (entry) => entry.path === "plugins.entries.perplexity.config.webSearch.apiKey",
    );
    expect(target?.ref.id).toBe("ref-PERPLEXITY_API_KEY");
  });

  it("binds only observed TTS environment credentials", () => {
    const candidates = discoverProviderEnvironmentCandidates({
      env: {
        OPENAI_API_KEY: "openai-tts-key", // secret-scan-ok
        ELEVENLABS_API_KEY: "elevenlabs-tts-key", // secret-scan-ok
      },
    }).candidates;
    const refs = new Map<string, VaultRef>(
      candidates.map((candidate, index) => [
        candidate.sourceId,
        { source: "vault", provider: "player-one", id: `tts-item-${index}` },
      ]),
    );

    expect(
      buildProviderTtsVaultTargets({ candidates, refs })
        .map((target) => target.path)
        .toSorted(),
    ).toEqual(["messages.tts.elevenlabs.apiKey", "messages.tts.openai.apiKey"]);
    expect(buildProviderTtsVaultTargets({ candidates: [], refs })).toEqual([]);
    expect(
      buildProviderTtsVaultTargets({
        config: {
          plugins: {
            entries: {
              "voice-call": {
                enabled: true,
                config: {
                  streaming: { enabled: true },
                  tts: { enabled: true, provider: "elevenlabs" },
                },
              },
            },
          },
        },
        candidates,
        refs,
      })
        .map((target) => target.path)
        .toSorted(),
    ).toEqual([
      "messages.tts.elevenlabs.apiKey",
      "messages.tts.openai.apiKey",
      "plugins.entries.voice-call.config.streaming.openaiApiKey",
      "plugins.entries.voice-call.config.tts.elevenlabs.apiKey",
    ]);
  });

  it("binds active channel environment credentials without creating provider profiles", () => {
    const discovered = discoverProviderCredentialCandidates({
      env: { DISCORD_BOT_TOKEN: "discord-environment-token" }, // secret-scan-ok
      config: {},
      authStore: { version: 1, profiles: {} },
    });
    expect(discovered.unknown).toEqual([]);
    expect(discovered.candidates).toHaveLength(1);
    const candidate = discovered.candidates[0];
    const ref: VaultRef = { source: "vault", provider: "player-one", id: "discord-item" };
    const authStore: AuthProfileStore = { version: 1, profiles: {} };

    const applied = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: discovered.candidates,
      refs: new Map([[candidate.sourceId, ref]]),
    });
    expect(applied).toMatchObject({ changed: false, records: [] });
    expect(authStore.profiles).toEqual({});
    expect(
      buildIntegrationEnvironmentVaultTargets({
        config: {},
        candidates: discovered.candidates,
        refs: new Map([[candidate.sourceId, ref]]),
      }),
    ).toEqual([
      expect.objectContaining({
        path: "channels.discord.token",
        ref,
      }),
    ]);
  });

  it("binds one deterministic ref when process and config environment values collide", () => {
    const discovered = discoverProviderCredentialCandidates({
      env: { TELEGRAM_BOT_TOKEN: "process-token" }, // secret-scan-ok
      config: { env: { vars: { TELEGRAM_BOT_TOKEN: "config-token" } } }, // secret-scan-ok
      authStore: { version: 1, profiles: {} },
    });
    const refs = new Map<string, VaultRef>([
      ["process-env:TELEGRAM_BOT_TOKEN", { source: "vault", provider: "player-one", id: "telegram-process-item" }],
      ["config-env:TELEGRAM_BOT_TOKEN", { source: "vault", provider: "player-one", id: "telegram-config-item" }],
    ]);

    expect(discovered.candidates).toHaveLength(2);
    expect(
      buildIntegrationEnvironmentVaultTargets({
        config: { env: { vars: { TELEGRAM_BOT_TOKEN: "config-token" } } }, // secret-scan-ok
        candidates: discovered.candidates,
        refs,
      }),
    ).toEqual([
      expect.objectContaining({
        path: "channels.telegram.botToken",
        ref: refs.get("process-env:TELEGRAM_BOT_TOKEN"),
      }),
    ]);
  });

  it("replaces a plaintext auth profile in place and preserves account order", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai:work": {
          type: "api_key",
          provider: "openai",
          key: "plaintext-profile-key",
          email: "operator@example.test", // pii-ok
        },
      },
      order: { openai: ["openai:work"] },
    };
    const discovered = discoverProviderCredentialCandidates({ env: {}, authStore });
    expect(discovered.candidates).toHaveLength(1);
    expect(JSON.stringify(discovered)).not.toContain("plaintext-profile-key");
    const imported = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env: {},
      authStore,
    });
    const ref = imported.records[0]?.ref;
    expect(ref).toBeDefined();

    const applied = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: discovered.candidates,
      refs: new Map([[discovered.candidates[0].sourceId, ref!]]),
    });
    expect(applied.records[0]).toMatchObject({
      profileId: "openai:work",
      status: "created",
    });
    expect(authStore.order?.openai).toEqual(["openai:work"]);
    expect(authStore.profiles["openai:work"]).toEqual(
      expect.objectContaining({
        type: "api_key",
        provider: "openai",
        email: "operator@example.test", // pii-ok
        keyRef: ref,
        metadata: expect.objectContaining({ vaultCutover: "player-one-vault-v1" }),
      }),
    );
    expect(authStore.profiles["openai:work"]).not.toHaveProperty("key");
  });

  it("moves an OAuth bundle behind one ref and resolves it through the provider owner", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:work": {
          type: "oauth",
          provider: "openai-codex",
          access: "legacy-oauth-access",
          refresh: "legacy-oauth-refresh",
          expires: Date.now() + 60_000,
          email: "operator@example.test", // pii-ok
          accountId: "account-one",
        },
      },
      order: { "openai-codex": ["openai-codex:work"] },
    };
    const discovered = discoverProviderCredentialCandidates({ env: {}, authStore });
    expect(discovered.unknown).toEqual([]);
    expect(discovered.candidates).toHaveLength(1);
    expect(discovered.candidates[0]).toMatchObject({
      kind: "oauth-bundle",
      oauthCredential: true,
      sourceName: "openai-codex:work",
    });
    expect(JSON.stringify(discovered)).not.toContain("legacy-oauth-access");
    expect(JSON.stringify(discovered)).not.toContain("legacy-oauth-refresh");

    const imported = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env: {},
      authStore,
    });
    const ref = imported.records[0]?.ref;
    expect(ref).toBeDefined();
    const applied = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: discovered.candidates,
      refs: new Map([[discovered.candidates[0].sourceId, ref!]]),
    });
    expect(applied.records[0]).toMatchObject({
      profileId: "openai-codex:work",
      status: "created",
    });
    expect(authStore.profiles["openai-codex:work"]).toMatchObject({
      type: "oauth",
      provider: "openai-codex",
      oauthRef: ref,
      expires: expect.any(Number),
      email: "operator@example.test", // pii-ok
      accountId: "account-one",
      metadata: expect.objectContaining({ vaultCutover: "player-one-vault-v1" }),
    });
    expect(authStore.profiles["openai-codex:work"]).not.toHaveProperty("access");
    expect(authStore.profiles["openai-codex:work"]).not.toHaveProperty("refresh");
    expect(isVaultCutoverCredential(authStore.profiles["openai-codex:work"])).toBe(true);
    expect(
      evaluateStoredCredentialEligibility({
        credential: /* secret-scan-ok: ref-only fixture */ authStore.profiles["openai-codex:work"],
      }),
    ).toEqual({ eligible: true, reasonCode: "ok" });

    const storedOAuth = authStore.profiles["openai-codex:work"];
    if (storedOAuth?.type !== "oauth") {
      throw new Error("expected OAuth profile");
    }
    await expect(
      resolveOAuthCredential({
        profileId: "openai-codex:work",
        credential: storedOAuth, // secret-scan-ok
        service,
      }),
    ).resolves.toMatchObject({
      access: "legacy-oauth-access",
      refresh: "legacy-oauth-refresh",
    });
  });

  it("folds an active Chutes client-secret fallback into the migrated OAuth bundle", async () => {
    const authStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "chutes:work": {
          type: "oauth",
          provider: "chutes",
          access: "chutes-access",
          refresh: "chutes-refresh",
          expires: Date.now() + 60_000,
          clientId: "chutes-client",
        },
      },
    };
    const env = { CHUTES_CLIENT_SECRET: "chutes-client-secret" }; // secret-scan-ok
    const discovered = discoverProviderCredentialCandidates({ env, authStore });
    expect(discovered.unknown).toEqual([]);
    expect(discovered.candidates).toHaveLength(2);
    expect(JSON.stringify(discovered)).not.toContain("chutes-client-secret");

    const imported = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env,
      authStore,
    });
    const refs = new Map<string, VaultRef>();
    for (const record of imported.records) {
      if (record.ref) {
        refs.set(record.sourceId, record.ref);
      }
    }
    const applied = applyVaultProfilesToAuthStore({
      store: authStore,
      candidates: discovered.candidates,
      refs,
    });
    expect(applied.records).toHaveLength(1);
    const stored = authStore.profiles["chutes:work"];
    expect(stored).not.toHaveProperty("clientSecret");
    if (stored?.type !== "oauth") {
      throw new Error("expected Chutes OAuth profile");
    }
    await expect(
      resolveOAuthCredential({
        profileId: "chutes:work",
        credential: stored,
        service,
      }),
    ).resolves.toMatchObject({
      access: "chutes-access",
      refresh: "chutes-refresh",
      clientSecret: "chutes-client-secret", // secret-scan-ok
    });
  });
});
