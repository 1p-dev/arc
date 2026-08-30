import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

const paths = vi.hoisted(() => ({ configPath: "" }));
const coreAuth = vi.hoisted(() => ({
  deleteProviderVaultCredentials: vi.fn(),
}));
const configRuntime = vi.hoisted(() => ({
  loadConfig: vi.fn(() => ({})),
  // The recorder for "the handler wrote the live config", and the thing the
  // fail-closed cases assert was never called.
  //
  // It used to be a double of `writeConfigFile` on
  // `easy/plugin-sdk/config-runtime`, which onboard-auth.ts does not import
  // at all: its config writes go through `mutateConfigFile` on
  // `easy/plugin-sdk/easy-config` (-> src/config/mutate.ts, which takes the
  // writer straight from src/config/io.ts). So the double sat outside the code
  // path entirely -- the two cases that expect a rewritten config failed, and
  // the two `not.toHaveBeenCalled` assertions passed without measuring
  // anything. Third suite bitten by that leftover of 01p's write-path move
  // (after 01m and agent-delete). The easy-config double below calls this on
  // every real write, so all four assertions are about the handler again.
  writeConfigFile: vi.fn(),
}));

vi.mock("easy/plugin-sdk/provider-auth", async () => {
  const [profiles, store, integrity, credentialState] = await Promise.all([
    import("../../easyclaw/src/agents/auth-profiles/profiles.js"),
    import("../../easyclaw/src/agents/auth-profiles/store.js"),
    import("../../easyclaw/src/agents/auth-profiles/integrity.js"),
    import("../../easyclaw/src/agents/auth-profiles/credential-state.js"),
  ]);
  return {
    deleteAuthProfile: profiles.deleteAuthProfile,
    deleteProviderVaultCredentials: coreAuth.deleteProviderVaultCredentials,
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
vi.mock("easy/plugin-sdk/config-runtime", async (importOriginal) => ({
  // `loadConfig` only: this seam is not onboard-auth's write path, and a double
  // of its writer here is inert (see the note on configRuntime above).
  ...(await importOriginal<typeof import("easy/plugin-sdk/config-runtime")>()),
  loadConfig: configRuntime.loadConfig,
}));
// The write path the handler actually uses. `importOriginal` keeps the rest of
// the seam real (SKIP_WRITE above all, which the mutators return); the one
// override replaces the gateway's config transaction -- lease, schema
// validation, agent-file staging, backup ring -- with a read-modify-write over
// the fixture file, because this suite is about auth-store integrity and which
// config references survive, not about the transaction. `writeConfigFile` is
// called with the mutated config exactly when the real helper would persist.
vi.mock("easy/plugin-sdk/easy-config", async (importOriginal) => {
  const original = await importOriginal<typeof import("easy/plugin-sdk/easy-config")>();
  return {
    ...original,
    mutateConfigFile: async (mutator: (config: Record<string, any>) => unknown) => {
      // `node:fs` inside the factory, not the file's own import: mock factories
      // are hoisted above it.
      const nodeFs = await import("node:fs");
      const config = JSON.parse(nodeFs.readFileSync(paths.configPath, "utf-8")) as Record<
        string,
        any
      >;
      const outcome = await mutator(config);
      if (outcome === original.SKIP_WRITE) {
        return outcome;
      }
      await configRuntime.writeConfigFile(config);
      return outcome;
    },
  };
});
// The remove handler moved into the gateway in chunk 11 unit 6 and calls
// `mutateConfigFile` from `config/mutate.ts` DIRECTLY, not through the seam
// above. Same read-modify-write over the fixture, aimed where the code now
// looks; doubled only on the seam it would be inert and the real config
// transaction would run.
// Vault deletion likewise: the gateway module imports it from
// `vault/provider-credentials.ts`, not from the provider-auth seam.
vi.mock("../../easyclaw/src/vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteProviderVaultCredentials: coreAuth.deleteProviderVaultCredentials,
}));
vi.mock("../../easyclaw/src/config/mutate.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../easyclaw/src/config/mutate.js")>();
  return {
    ...original,
    mutateConfigFile: async (mutator: (config: Record<string, any>) => unknown) => {
      const nodeFs = await import("node:fs");
      const config = JSON.parse(nodeFs.readFileSync(paths.configPath, "utf-8")) as Record<
        string,
        any
      >;
      const outcome = await mutator(config);
      if (outcome === original.SKIP_WRITE) {
        return outcome;
      }
      await configRuntime.writeConfigFile(config);
      return outcome;
    },
  };
});
vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
  withLoopbackGateway: vi.fn(),
}));

describe("handleOnboardAuthRemove auth-store integrity (#351)", () => {
  const profileA = "openai-codex:team-a";
  const profileB = "openai-codex:team-b";
  const missingA = "openai-codex:missing-a";
  const missingB = "openai-codex:missing-b";

  let rootDir: string;
  let stateDir: string;
  let storePath: string;
  // `ReturnType<typeof vi.spyOn>` drops the generics and resolves to the
  // constraint, which no concrete spy satisfies; name the spied function.
  let killSpy: MockInstance<typeof process.kill>;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();

    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-auth-remove-"));
    stateDir = path.join(rootDir, "state");
    paths.configPath = path.join(stateDir, "openclaw.json");
    storePath = path.join(rootDir, ".openclaw", "agents", "default", "agent", "auth-profiles.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    savedEnv = new Map();
    for (const key of [
      "HOME",
      "USERPROFILE",
      "OPENCLAW_STATE_DIR",
      "OPENCLAW_CONFIG_PATH",
      "OPENCLAW_AUTH_SINGLE_STORE",
    ]) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.HOME = rootDir;
    process.env.USERPROFILE = rootDir;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_CONFIG_PATH = paths.configPath;
    process.env.OPENCLAW_AUTH_SINGLE_STORE = "1";

    configRuntime.writeConfigFile.mockImplementation(async (config: unknown) => {
      fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
    });
    coreAuth.deleteProviderVaultCredentials.mockResolvedValue({ deleted: 1 });
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
  });

  afterEach(() => {
    killSpy.mockRestore();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
    vi.resetModules();
  });

  it("atomically removes one profile and every persisted reference while preserving its sibling", async () => {
    const accountA = {
      provider: "openai-codex",
      profileSource: "oauth",
      accountId: "workspace-a",
      email: "member-a@example.test", // pii-ok: synthetic fixture
      fetchedAt: 1,
    };
    const accountB = {
      provider: "openai-codex",
      profileSource: "oauth",
      accountId: "workspace-b",
      email: "member-b@example.test", // pii-ok: synthetic fixture
      fetchedAt: 2,
    };
    const historicalTombstone = {
      accountId: "workspace-old",
      email: "member-old@example.test", // pii-ok: synthetic fixture
      removedAt: 10,
    };

    fs.writeFileSync(
      storePath,
      `${JSON.stringify(
        {
          version: 1,
          profiles: {
            [profileA]: {
              type: "oauth",
              provider: "openai-codex",
              expires: Date.now() + 60_000,
              oauthRef: { source: "vault", provider: "easy", id: "oauth-a" },
            },
            [profileB]: {
              type: "oauth",
              provider: "openai-codex",
              expires: Date.now() + 60_000,
              oauthRef: { source: "vault", provider: "easy", id: "oauth-b" },
            },
          },
          order: {
            "openai-codex": [missingA, profileA, profileB, profileB, missingB],
          },
          lastGood: { "openai-codex": profileB },
          usageStats: {
            [profileA]: { lastUsed: 100 },
            [profileB]: { lastUsed: 200, errorCount: 1 },
            [missingA]: { lastUsed: 300 },
          },
          accounts: {
            [profileA]: accountA,
            [profileB]: accountB,
            [missingB]: {
              provider: "openai-codex",
              profileSource: "oauth",
              accountId: "workspace-missing",
              fetchedAt: 3,
            },
          },
          externalCliRemoved: {
            "openai-codex:historical": historicalTombstone,
          },
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(
      paths.configPath,
      `${JSON.stringify(
        {
          auth: {
            profiles: {
              [profileA]: { provider: "openai-codex", mode: "oauth" },
              [profileB]: { provider: "openai-codex", mode: "oauth" },
            },
            order: {
              "openai-codex": [profileB, profileA, profileB],
              anthropic: ["anthropic:keep"],
            },
          },
          untouched: { keep: true },
        },
        null,
        2,
      )}\n`,
    );

    const { handleOnboardAuthRemove } = await import("../../easyclaw/src/agents/auth-profiles/auth-remove.js");
    const result = await handleOnboardAuthRemove({
      profileId: profileB,
      stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true });

    // Re-read both files from disk: the handler must leave no restart-only or
    // in-memory cleanup for the next process to discover.
    const stored = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    expect(stored.profiles).toEqual({
      [profileA]: expect.objectContaining({ provider: "openai-codex", type: "oauth" }),
    });
    expect(stored.order).toEqual({ "openai-codex": [profileA] });
    expect(stored.lastGood).toBeUndefined();
    expect(stored.usageStats).toEqual({ [profileA]: { lastUsed: 100 } });
    expect(stored.accounts).toEqual({ [profileA]: accountA });
    expect(stored.externalCliRemoved["openai-codex:historical"]).toEqual(historicalTombstone);
    expect(stored.externalCliRemoved[profileB]).toEqual({
      accountId: accountB.accountId,
      email: accountB.email,
      removedAt: expect.any(Number),
    });

    const config = JSON.parse(fs.readFileSync(paths.configPath, "utf-8"));
    expect(config).toEqual({
      auth: {
        profiles: {
          [profileA]: { provider: "openai-codex", mode: "oauth" },
        },
        order: {
          "openai-codex": [profileA],
          anthropic: ["anthropic:keep"],
        },
      },
      untouched: { keep: true },
    });
    expect(coreAuth.deleteProviderVaultCredentials).toHaveBeenCalledWith({
      provider: "openai-codex",
      labels: ["team-b"],
      profileIds: [profileB],
    });
    expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGUSR2");
  });

  it("fails closed without stripping config when the auth store is unreadable", async () => {
    const corrupt = "{ not valid json";
    const config = {
      auth: {
        profiles: {
          [profileB]: { provider: "openai-codex", mode: "oauth" },
        },
        order: { "openai-codex": [profileB] },
      },
      untouched: { keep: true },
    };
    fs.writeFileSync(storePath, corrupt, "utf8");
    fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const { handleOnboardAuthRemove } = await import("../../easyclaw/src/agents/auth-profiles/auth-remove.js");
    const result = await handleOnboardAuthRemove({
      profileId: profileB,
      stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("auth profile storage is unavailable"),
    });
    expect(fs.readFileSync(storePath, "utf8")).toBe(corrupt);
    expect(JSON.parse(fs.readFileSync(paths.configPath, "utf8"))).toEqual(config);
    expect(coreAuth.deleteProviderVaultCredentials).not.toHaveBeenCalled();
    expect(configRuntime.writeConfigFile).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("fails closed without stripping config when the auth-store lock cannot be acquired", async () => {
    const store = {
      version: 1,
      profiles: {
        [profileB]: {
          type: "oauth",
          provider: "openai-codex",
          access: "access",
          refresh: "refresh",
          expires: Date.now() + 60_000,
        },
      },
    };
    const config = {
      auth: {
        profiles: {
          [profileB]: { provider: "openai-codex", mode: "oauth" },
        },
        order: { "openai-codex": [profileB] },
      },
      untouched: { keep: true },
    };
    fs.writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    fs.mkdirSync(`${storePath}.lock.sqlite`);
    fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const { handleOnboardAuthRemove } = await import("../../easyclaw/src/agents/auth-profiles/auth-remove.js");
    const result = await handleOnboardAuthRemove({
      profileId: profileB,
      stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining("auth profile storage is unavailable"),
    });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8"))).toEqual(store);
    expect(JSON.parse(fs.readFileSync(paths.configPath, "utf8"))).toEqual(config);
    expect(coreAuth.deleteProviderVaultCredentials).not.toHaveBeenCalled();
    expect(configRuntime.writeConfigFile).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("treats an absent profile as idempotent success and removes stale config references", async () => {
    const store = {
      version: 1,
      profiles: {
        [profileA]: { type: "api_key", provider: "openai-codex", key: "keep" },
      },
    };
    fs.writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
    fs.writeFileSync(
      paths.configPath,
      `${JSON.stringify(
        {
          auth: {
            profiles: {
              [profileA]: { provider: "openai-codex", mode: "api_key" },
              [profileB]: { provider: "openai-codex", mode: "oauth" },
            },
            order: { "openai-codex": [profileA, profileB] },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { handleOnboardAuthRemove } = await import("../../easyclaw/src/agents/auth-profiles/auth-remove.js");
    const result = await handleOnboardAuthRemove({
      profileId: profileB,
      stateDir,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(result).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(storePath, "utf8"))).toEqual(store);
    expect(JSON.parse(fs.readFileSync(paths.configPath, "utf8"))).toEqual({
      auth: {
        profiles: {
          [profileA]: { provider: "openai-codex", mode: "api_key" },
        },
        order: { "openai-codex": [profileA] },
      },
    });
    expect(coreAuth.deleteProviderVaultCredentials).not.toHaveBeenCalled();
    expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGUSR2");
  });
});
