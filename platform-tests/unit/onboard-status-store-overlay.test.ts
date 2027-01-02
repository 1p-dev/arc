import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("player-one/plugin-sdk/provider-auth", async () => {
  const [profiles, store, integrity, credentialState] = await Promise.all([
    import("../../runtime/src/agents/auth-profiles/profiles.js"),
    import("../../runtime/src/agents/auth-profiles/store.js"),
    import("../../runtime/src/agents/auth-profiles/integrity.js"),
    import("../../runtime/src/agents/auth-profiles/credential-state.js"),
  ]);
  return {
    deleteAuthProfile: profiles.deleteAuthProfile,
    deleteProviderVaultCredentials: vi.fn(),
    evaluateStoredCredentialEligibility: credentialState.evaluateStoredCredentialEligibility,
    isAuthSingleStoreEnabled: () => true,
    loadAuthProfileStore: store.loadAuthProfileStore,
    reconcileAuthProfileStoreReferences: integrity.reconcileAuthProfileStoreReferences,
    refreshOAuthProfileWithLock: profiles.refreshOAuthProfileWithLock,
    repairAuthProfileStoreReferences: store.repairAuthProfileStoreReferences,
    resolveOAuthProfileCredential: profiles.resolveOAuthProfileCredential,
    upsertAuthProfileAccount: profiles.upsertAuthProfileAccount,
    upsertAuthProfileVaultBacked: profiles.upsertAuthProfileVaultBacked,
  };
});

import { checkOnboardStatus } from "../../runtime/src/agents/auth-profiles/onboard-status.js";

// Issue #94: onboard.status read the raw 1p.json only, so a provider whose
// CONNECTION the runtime moved into providers.db (model-system v2) and the plugin
// scrubbed out of the config read as "no credentials" -- wrongly re-triggering
// onboarding on a fully configured tenant. checkOnboardStatus now folds the
// enabled provider-store ids in (mirroring the runtime overlay), so a scrubbed
// runnable provider (e.g. a keyless-local ollama) is still recognised, while a
// keyless curated catalogue id (anthropic/openai/openai-codex) still must not
// count on its own. Exercised against a THROWAWAY state dir, never anything live.

const require = createRequire(import.meta.url);

/** Create a providers.db with the given rows. enabled defaults to 1. */
function makeProvidersDb(
  stateDir: string,
  rows: Array<{ id: string; type?: string; enabled?: boolean; baseUrl?: string; meta?: Record<string, unknown> }>,
): void {
  const sqlite = require("node:sqlite") as typeof import("node:sqlite");
  const db = new sqlite.DatabaseSync(path.join(stateDir, "providers.db"));
  db.exec(
    `CREATE TABLE IF NOT EXISTS providers (id TEXT PRIMARY KEY, type TEXT NOT NULL, base_url TEXT, api TEXT, enabled INTEGER NOT NULL DEFAULT 1, discovery INTEGER NOT NULL DEFAULT 0, meta_json TEXT, position INTEGER NOT NULL DEFAULT 0);`,
  );
  const insert = db.prepare(`INSERT INTO providers (id, type, enabled, base_url, meta_json) VALUES (?, ?, ?, ?, ?)`);
  rows.forEach((r) => insert.run(r.id, r.type ?? r.id, r.enabled === false ? 0 : 1, r.baseUrl ?? null, r.meta ? JSON.stringify(r.meta) : null));
  db.close();
}

// The env vars onboard-auth source #2 (LLM_ENV_VARS) recognises. Cleared per
// test so a credential in the developer's own shell can't satisfy onboarding and
// mask what the store overlay is (or is not) contributing.
const LLM_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
];

describe("checkOnboardStatus -- providers-store overlay (#94)", () => {
  let dir: string;
  const saved = new Map<string, string | undefined>();

  const stash = (k: string) => saved.set(k, process.env[k]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-store-"));
    saved.clear();
    for (const k of [
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_AUTH_SINGLE_STORE",
      "HOME",
      "USERPROFILE",
      ...LLM_ENV_VARS,
    ]) {
      stash(k);
    }
    process.env.PLAYER_ONE_STATE_DIR = dir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    delete process.env.PLAYER_ONE_CONFIG_PATH; // resolve <dir>/1p.json
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    for (const k of LLM_ENV_VARS) delete process.env[k];
  });

  afterEach(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const writeConfig = (obj: unknown) =>
    fs.writeFileSync(path.join(dir, "1p.json"), JSON.stringify(obj, null, 2));

  const writeAuthStore = (store: Record<string, unknown>) => {
    const authDir = path.join(dir, ".1p", "agents", "default", "agent");
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(
      path.join(authDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, ...store }, null, 2),
    );
  };

  const writeAuthProfiles = (profiles: Record<string, unknown>) => {
    writeAuthStore({ profiles });
  };

  it("projects the provider switch per row, alias-normalised once runtime-side (#488)", () => {
    // anthropic switched off, openai on; kimi switched off under its alias
    // spelling -- a row for the canonical id must still read as off.
    makeProvidersDb(dir, [
      { id: "anthropic", enabled: false },
      { id: "openai", enabled: true },
      { id: "kimi-code", enabled: false },
    ]);
    writeConfig({ models: {} });
    writeAuthProfiles({
      "anthropic:default": { type: "api_key", provider: "anthropic", key: "sk-ant" },
      "openai:default": { type: "api_key", provider: "openai", key: "sk-oai" },
      "kimi:default": { type: "api_key", provider: "kimi", key: "sk-kimi" },
    });

    const status = checkOnboardStatus(dir);
    const byId = new Map(status.providers.map((row) => [row.id, row]));
    expect(byId.get("anthropic:default")?.providerSwitchedOff).toBe(true);
    expect(byId.get("openai:default")?.providerSwitchedOff).toBe(false);
    expect(byId.get("kimi:default")?.providerSwitchedOff).toBe(true);
    // Always present: absence must never be read as "on" by a consumer.
    for (const row of status.providers) {
      expect(typeof row.providerSwitchedOff).toBe("boolean");
    }
  });

  it("keeps migrated vault-backed profiles visible without plaintext material", () => {
    writeConfig({ models: {} });
    writeAuthProfiles({
      "anthropic:default": {
        type: "oauth",
        provider: "anthropic",
        expires: Date.now() + 60_000,
        oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
      },
      "openai:primary": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "vault", provider: "player-one", id: "key-item" },
        metadata: { displayName: "D2" },
      },
      "operator-provider:slot": {
        type: "token",
        provider: "operator-provider",
        tokenRef: { source: "vault", provider: "player-one", id: "token-item" },
      },
    });

    const status = checkOnboardStatus(dir);

    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toEqual(
      expect.arrayContaining([
        "profile:anthropic:default",
        "profile:openai:primary",
        "profile:operator-provider:slot",
      ]),
    );
    expect(status.providers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "anthropic:default",
          provider: "anthropic",
          source: "profile",
          preview: "OAuth token",
        }),
        expect.objectContaining({
          id: "openai:primary",
          provider: "openai",
          source: "profile",
          preview: "Vault key",
          customName: "D2",
        }),
        expect.objectContaining({
          id: "operator-provider:slot",
          provider: "operator-provider",
          source: "profile",
          preview: "Vault token",
        }),
      ]),
    );
  });

  it("never exposes missing profile ids through account order or last-good", () => {
    writeConfig({ models: {} });
    writeAuthStore({
      profiles: {
        "openai-codex:live": {
          type: "oauth",
          provider: "openai-codex",
          expires: Date.now() + 60_000,
          oauthRef: { source: "vault", provider: "player-one", id: "oauth-item" },
        },
      },
      order: {
        "openai-codex": [
          "openai-codex:missing-a",
          "openai-codex:live",
          "openai-codex:missing-b",
          "openai-codex:live",
        ],
      },
      lastGood: { "openai-codex": "openai-codex:missing-a" },
    });

    const status = checkOnboardStatus(dir);

    expect(status.accountOrder).toEqual({ "openai-codex": ["openai-codex:live"] });
    expect(status.lastGood).toEqual({});
  });

  it("does not treat an infrastructure-managed Groq profile as a chat provider", () => {
    writeConfig({ models: {} });
    writeAuthProfiles({
      "groq:player-one-infrastructure": {
        type: "api_key",
        provider: "groq",
        keyRef: { source: "vault", provider: "player-one", id: "managed-groq-item" },
        metadata: { vaultManaged: "managed-infrastructure-groq-v1" },
      },
    });

    const status = checkOnboardStatus(dir);

    expect(status.hasCredentials).toBe(false);
    expect(status.sources).toEqual([]);
    expect(status.providers).toEqual([]);
  });

  it("counts a scrubbed keyless-local provider that now lives only in the store", () => {
    // ollama's connection was migrated to the store and removed from config.
    writeConfig({ models: {} });
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:ollama");
  });

  it("does NOT count a keyless curated catalogue id that only lives in the store", () => {
    // A bare anthropic/openai/openai-codex connection with no matching auth is a
    // catalogue entry, not a usable credential -- it must not suppress onboarding.
    writeConfig({ models: {} });
    makeProvidersDb(dir, [{ id: "anthropic" }, { id: "openai" }, { id: "openai-codex" }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
    expect(status.sources).toEqual([]);
  });

  it("lists a switched-off keyless provider that lives only in the store, and never counts it as a connection", () => {
    writeConfig({ models: {} });
    makeProvidersDb(dir, [
      { id: "ollama", enabled: false },
      { id: "my-endpoint", enabled: false },
    ]);

    const status = checkOnboardStatus(dir);
    expect(status.providers).toMatchObject([
      { id: "ollama:config", provider: "ollama", source: "config", keyless: true, providerSwitchedOff: true },
      { id: "my-endpoint:config", provider: "my-endpoint", source: "config", providerSwitchedOff: true },
    ]);
    expect(status.hasCredentials).toBe(false);
    expect(status.sources).toEqual([]);
  });

  const billingBySwitch = () =>
    Object.fromEntries(checkOnboardStatus(dir).providers.map((row) => [row.id, row.switchOnCanBill]));

  it("says what can bill once a switched-off provider is on, by how it is connected", () => {
    writeConfig({
      models: {
        providers: {
          "config-ollama": {
            baseUrl: "http://127.0.0.1:11434",
            api: "ollama",
            models: [{ id: "local-model" }],
          },
          "aws-proxy": { baseUrl: "http://127.0.0.1:9000", auth: "aws-sdk", models: [] },
        },
      },
    });
    makeProvidersDb(dir, [
      { id: "ollama", enabled: false, baseUrl: "http://127.0.0.1:11434" },
      { id: "my-ollama", type: "ollama", enabled: false, baseUrl: "http://127.0.0.1:11434" },
      { id: "far-ollama", type: "ollama", enabled: false, baseUrl: "http://ollama.example.invalid:11434" },
      { id: "config-ollama", enabled: false },
      { id: "aws-proxy", enabled: false },
      { id: "here", enabled: false, baseUrl: "http://127.0.0.1:8080/v1" },
      { id: "elsewhere", enabled: false, baseUrl: "https://llm.example.invalid/v1" },
      { id: "no-address", enabled: false },
      { id: "elsewhere-on", baseUrl: "https://llm.example.invalid/v1" },
      { id: "cliproxy", enabled: false, baseUrl: "https://router.example.invalid/v1" },
    ]);
    writeAuthProfiles({ "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router" } }); // secret-scan-ok: inert fixture

    expect(billingBySwitch()).toEqual({
      "ollama:config": "ollama_cloud",
      "my-ollama:config": "ollama_cloud",
      "far-ollama:config": "ollama_cloud",
      "config-ollama:config": "ollama_cloud",
      "aws-proxy:config": "any_use",
      "here:config": undefined,
      "elsewhere:config": "any_use",
      "no-address:config": "any_use",
      "elsewhere-on:config": undefined,
      "cliproxy:default": "any_use",
    });
  });

  it("says that an Ollama with an account can bill through Ollama Cloud, and nothing while it is on", () => {
    writeConfig({ models: {} });
    writeAuthProfiles({ "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } }); // secret-scan-ok: inert fixture
    expect(billingBySwitch()).toEqual({ "ollama:default": undefined });

    makeProvidersDb(dir, [{ id: "ollama", enabled: false }]);
    expect(billingBySwitch()).toEqual({ "ollama:default": "ollama_cloud" });
  });

  it("says switching on can bill for Ollama Cloud with an open plan question or a paid plan, marks unknown-overage plans, and clears once the account's answer is known", () => {
    writeConfig({ models: {} });
    const now = Date.now();
    makeProvidersDb(dir, [
      { id: "cloud-ollama", enabled: false },
      { id: "minimax-portal", enabled: false },
      { id: "qianfan-token-plan", enabled: false },
      { id: "synthetic", enabled: false },
      { id: "volcengine-plan", enabled: false },
      { id: "anthropic", enabled: false },
      { id: "kimi", enabled: false },
      { id: "opencode-go", enabled: false },
    ]);
    writeAuthStore({
      profiles: {
        "cloud-ollama:open": {
          type: "api_key",
          provider: "cloud-ollama",
          key: "test-ollama-open", // secret-scan-ok: inert fixture
        },
        "cloud-ollama:paid": {
          type: "api_key",
          provider: "cloud-ollama",
          key: "test-ollama-paid", // secret-scan-ok: inert fixture
          metadata: { accountPlan: "on" },
        },
        "cloud-ollama:never-asked": {
          type: "api_key",
          provider: "cloud-ollama",
          key: "test-ollama-default", // secret-scan-ok: inert fixture
        },
        "cloud-ollama:payg": {
          type: "api_key",
          provider: "cloud-ollama",
          key: "test-ollama-payg", // secret-scan-ok: inert fixture
          metadata: { accountPlan: "off" },
        },
        "cloud-ollama:extra-off": {
          type: "api_key",
          provider: "cloud-ollama",
          key: "test-ollama-no-extra", // secret-scan-ok: inert fixture
          metadata: { accountPlan: "on", paidExtra: "off" },
        },
        "minimax-portal:default": {
          type: "oauth",
          provider: "minimax-portal",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
        },
        "qianfan-token-plan:default": {
          type: "api_key",
          provider: "qianfan-token-plan",
          key: "test-qianfan-plan", // secret-scan-ok: inert fixture
        },
        "synthetic:paid": {
          type: "api_key",
          provider: "synthetic",
          key: "test-synthetic-plan", // secret-scan-ok: inert fixture
          metadata: { accountPlan: "on" },
        },
        "volcengine-plan:default": {
          type: "api_key",
          provider: "volcengine-plan",
          key: "test-volcengine-plan", // secret-scan-ok: inert fixture
        },
        "anthropic:plan": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
        },
        "anthropic:extra-off": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
          metadata: { paidExtra: "off" },
        },
        "anthropic:extra-on": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
          metadata: { paidExtra: "on" },
        },
        "kimi:default": {
          type: "oauth",
          provider: "kimi",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
        },
        "opencode-go:default": {
          type: "oauth",
          provider: "opencode-go",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
        },
      },
      accountPlace: { "cloud-ollama:open": "not_routable" },
      accountKindPlaces: {
        "cloud-ollama:open": { places: {}, stepOpenAt: now, everyUseWaits: true },
      },
    });

    expect(billingBySwitch()).toEqual({
      "cloud-ollama:open": "any_use",
      // Pre-v4.1.1 connections on planUnlessDeclined providers saved accountPlan="on" from a default-on switch.
      "cloud-ollama:paid": "any_use",
      "cloud-ollama:never-asked": "any_use",
      "cloud-ollama:payg": undefined,
      "cloud-ollama:extra-off": undefined,
      "minimax-portal:default": "past_plan",
      "qianfan-token-plan:default": "past_plan",
      // Synthetic uses accountPlan (not planUnlessDeclined), so it keeps unknown_past_plan.
      "synthetic:paid": "unknown_past_plan",
      "volcengine-plan:default": undefined,
      "anthropic:plan": "unknown_past_plan",
      "anthropic:extra-off": undefined,
      "anthropic:extra-on": undefined,
      "kimi:default": "unknown_past_plan",
      "opencode-go:default": "unknown_past_plan",
    });
  });

  const endsTrialBySwitch = () =>
    Object.fromEntries(checkOnboardStatus(dir).providers.map((row) => [row.id, row.switchOnEndsTrial]));

  it("marks switched-off rows whose turn-on would end the Player One free trial (trial vs no trial, Chat on vs off)", () => {
    writeConfig({ models: {} });
    const now = Date.now();
    makeProvidersDb(dir, [
      { id: "openai", enabled: false },
      { id: "anthropic", enabled: false },
      { id: "google", enabled: true },
      { id: "kimi", enabled: false },
      { id: "xai", enabled: false },
      { id: "cloud-ollama", enabled: false },
      { id: "cliproxy", enabled: false, baseUrl: "https://router.example.invalid/v1" },
    ]);
    const ownProfiles = {
      "openai:chat-on": { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok: inert fixture
      "anthropic:chat-off": {
        type: "oauth",
        provider: "anthropic",
        access: "a",
        refresh: "r",
        expires: now + 3_600_000,
      },
      "google:on": { type: "api_key", provider: "google", key: "test-google" }, // secret-scan-ok: inert fixture
      "kimi:chat-off": { type: "oauth", provider: "kimi", access: "a", refresh: "r", expires: now + 3_600_000 },
      "kimi:chat-on": { type: "oauth", provider: "kimi", access: "a", refresh: "r", expires: now + 3_600_000 },
      "xai:account-off": { type: "api_key", provider: "xai", key: "test-xai" }, // secret-scan-ok: inert fixture
      "cloud-ollama:open": { type: "api_key", provider: "cloud-ollama", key: "test-ollama" }, // secret-scan-ok: inert fixture
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "test-router" }, // secret-scan-ok: inert fixture
    };
    const commonStore = {
      accountPlace: {
        "openai:chat-on": "routable",
        "anthropic:chat-off": "not_routable",
        "google:on": "routable",
        "kimi:chat-off": "not_routable",
        "kimi:chat-on": "routable",
        "xai:account-off": "routable",
        "cloud-ollama:open": "not_routable",
        "cliproxy:default": "routable",
      },
      accountKindPlaces: {
        "cloud-ollama:open": { places: {}, stepOpenAt: now, everyUseWaits: true },
      },
      operatorDisabled: {
        "xai:account-off": { setAt: now - 1_000 },
      },
    };

    // Without a free trial account, switching nothing on ends a trial.
    writeAuthStore({ profiles: ownProfiles, ...commonStore });
    expect(endsTrialBySwitch()).toEqual({
      "openai:chat-on": undefined,
      "anthropic:chat-off": undefined,
      "google:on": undefined,
      "kimi:chat-off": undefined,
      "kimi:chat-on": undefined,
      "xai:account-off": undefined,
      "cloud-ollama:open": undefined,
      "cliproxy:default": undefined,
    });

    // With an active Player One free trial account, every switched-off provider with an account on for Chat marks true.
    writeAuthStore({
      profiles: {
        ...ownProfiles,
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: "player-one-trial",
          keyRef: { source: "vault", provider: "player-one", id: "trial-1" },
        },
      },
      ...commonStore,
    });
    expect(endsTrialBySwitch()).toEqual({
      "openai:chat-on": true,
      "anthropic:chat-off": undefined,
      "google:on": undefined,
      "kimi:chat-off": true,
      "kimi:chat-on": true,
      "xai:account-off": undefined,
      "cloud-ollama:open": undefined,
      "cliproxy:default": true,
      "player-one-trial:plan-trial": undefined,
    });
    // An unknown-overage plan with Chat on carries both unknown_past_plan and switchOnEndsTrial.
    expect(billingBySwitch()["kimi:chat-on"]).toBe("unknown_past_plan");

    // Router with Chat off: switching it on does not end the free trial.
    writeAuthStore({
      profiles: {
        "cliproxy:default": ownProfiles["cliproxy:default"],
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: "player-one-trial",
          keyRef: { source: "vault", provider: "player-one", id: "trial-1" },
        },
      },
      accountPlace: { "cliproxy:default": "not_routable" },
    });
    expect(endsTrialBySwitch()).toEqual({
      "cliproxy:default": undefined,
      "player-one-trial:plan-trial": undefined,
    });
  });

  it("marks single turned-off accounts with billing and trial warnings while their provider is on", () => {
    writeConfig({ models: {} });
    const now = Date.now();
    makeProvidersDb(dir, [
      { id: "openai", enabled: true },
      { id: "anthropic", enabled: true },
      { id: "volcengine-plan", enabled: true },
    ]);
    writeAuthStore({
      profiles: {
        "openai:disabled-key": { type: "api_key", provider: "openai", key: "test-openai" }, // secret-scan-ok: inert fixture
        "anthropic:disabled-extra": {
          type: "oauth",
          provider: "anthropic",
          access: "a",
          refresh: "r",
          expires: now + 3_600_000,
          metadata: { paidExtra: "on" },
        },
        "volcengine-plan:disabled-flat": {
          type: "api_key",
          provider: "volcengine-plan",
          key: "test-volcengine", // secret-scan-ok: inert fixture
        },
        "player-one-trial:plan-trial": {
          type: "api_key",
          provider: "player-one-trial",
          keyRef: { source: "vault", provider: "player-one", id: "trial-1" },
        },
      },
      accountPlace: {
        "openai:disabled-key": "routable",
        "anthropic:disabled-extra": "not_routable",
        "volcengine-plan:disabled-flat": "not_routable",
      },
      operatorDisabled: {
        "openai:disabled-key": { setAt: now - 1_000 },
        "anthropic:disabled-extra": { setAt: now - 1_000 },
        "volcengine-plan:disabled-flat": { setAt: now - 1_000 },
      },
    });

    expect(billingBySwitch()).toEqual({
      "openai:disabled-key": "any_use",
      "anthropic:disabled-extra": "past_plan",
      "volcengine-plan:disabled-flat": undefined,
      "player-one-trial:plan-trial": undefined,
    });
    expect(endsTrialBySwitch()).toEqual({
      "openai:disabled-key": true,
      "anthropic:disabled-extra": undefined,
      "volcengine-plan:disabled-flat": undefined,
      "player-one-trial:plan-trial": undefined,
    });
  });

  it("says that Bedrock can bill beside an environment key only where the host's AWS login serves it", () => {
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "test-bedrock"); // secret-scan-ok: inert fixture
    makeProvidersDb(dir, [{ id: "amazon-bedrock", enabled: false }]);
    try {
      writeConfig({ models: { bedrockDiscovery: { enabled: false } } });
      expect(billingBySwitch()).toEqual({ "env:AWS_BEARER_TOKEN_BEDROCK": undefined });
      writeConfig({ models: { bedrockDiscovery: { enabled: true } } });
      expect(billingBySwitch()).toEqual({ "env:AWS_BEARER_TOKEN_BEDROCK": "any_use" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lists no row for a switched-off catalogue provider without an account, nor for a row that only holds a switch", () => {
    writeConfig({ models: {} });
    makeProvidersDb(dir, [
      { id: "openai", enabled: false },
      { id: "my-sign-in", enabled: false, meta: { switchOnly: true } },
    ]);

    expect(checkOnboardStatus(dir).providers).toEqual([]);
  });

  it("gives a switched-off provider's environment key row the id its switch is saved under", () => {
    writeConfig({ models: {} });
    makeProvidersDb(dir, [{ id: "google", enabled: false }]);
    process.env.GEMINI_API_KEY = "test-gemini"; // secret-scan-ok: inert fixture

    expect(checkOnboardStatus(dir).providers).toMatchObject([
      { id: "env:GEMINI_API_KEY", canonicalProvider: "google", providerSwitchedOff: true },
    ]);
  });

  it("does not double-count a provider present in both config and store (config wins)", () => {
    writeConfig({ models: { providers: { ollama: { models: [] } } } });
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    const ollamaSources = status.sources.filter((s) => s === "config:ollama");
    expect(ollamaSources).toHaveLength(1);
  });

  it("marks every config row keyless, and counts a remote endpoint with only an inline key as not connected", () => {
    writeConfig({
      models: {
        providers: {
          ollama: { models: [] },
          "local-llm": { baseUrl: "http://127.0.0.1:8080/v1", api: "openai-completions", models: [{ id: "local-model" }] },
          // On this machine, but with no models of its own: dispatch gives it no local marker.
          "bare-local": { baseUrl: "http://127.0.0.1:8081/v1", api: "openai-completions", models: [] },
          "moonshot-kimi-api": { apiKey: "sk-test-xxxxxxxx", models: [] }, // secret-scan-ok: inert fixture
        },
      },
    });
    const status = checkOnboardStatus(dir);
    const rows = new Map(status.providers.map((row) => [row.provider, row]));
    expect(rows.get("ollama")).toMatchObject({ source: "config", type: "api_key", keyless: true });
    expect(rows.get("local-llm")).toMatchObject({ source: "config", type: "api_key", keyless: true });
    expect(rows.has("bare-local")).toBe(false);
    // An inline key is never read (one-provider-connection, phase 7): a remote
    // endpoint with nothing else has no connection, gets no row and is not counted.
    expect(rows.has("moonshot-kimi-api")).toBe(false);
    expect(status.sources).not.toContain("config:moonshot-kimi-api");
  });

  it("counts a Vertex entry on a host with Google credentials, and not one on a host without", () => {
    writeConfig({ models: { providers: { "google-vertex": { models: [] } } } });
    const adc = path.join(dir, "adc.json");
    fs.writeFileSync(adc, "{}\n");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", adc);
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "fixture-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "europe-west4");
    try {
      expect(checkOnboardStatus(dir).sources).toContain("config:google-vertex");
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", path.join(dir, "missing.json"));
      expect(checkOnboardStatus(dir).sources).not.toContain("config:google-vertex");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not let a remote endpoint whose inline key was removed suppress the onboarding gate", () => {
    writeConfig({ models: { providers: { "remote-endpoint": { baseUrl: "https://llm.example.invalid/v1", models: [] } } } });

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
    expect(status.sources).toEqual([]);
  });

  it("fails open to the config view when no providers.db exists", () => {
    // No store file at all -- the read-only open throws and is swallowed; the
    // config-level keyless local provider is still counted.
    writeConfig({
      models: {
        providers: {
          "local-llm": { baseUrl: "http://localhost:11500/v1", api: "openai-completions", models: [{ id: "local-model" }] },
        },
      },
    });

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:local-llm");
  });

  it("still folds the store in when the config is unreadable (the regression-fix branch)", () => {
    // The headline restructure: a config-read failure must NOT skip the store
    // fold. Write a malformed 1p.json so JSON.parse throws; the enabled
    // store provider must still be counted.
    fs.writeFileSync(path.join(dir, "1p.json"), "{ this is not valid json");
    makeProvidersDb(dir, [{ id: "ollama" }]);

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(true);
    expect(status.sources).toContain("config:ollama");
  });

  it("fails open when providers.db exists but has no providers table", () => {
    // open succeeds, the SELECT throws (no such table) -- the inner finally
    // closes the handle and the catch returns [], reverting to the config view.
    writeConfig({ models: {} });
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(path.join(dir, "providers.db"));
    db.exec(`CREATE TABLE unrelated (k TEXT);`);
    db.close();

    const status = checkOnboardStatus(dir);
    expect(status.hasCredentials).toBe(false);
  });
});
