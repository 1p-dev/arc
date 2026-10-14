import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";

/**
 * U6 pins: what REMOVAL does to runtime config, and the raw-write boundary on
 * the way out.
 *
 * The integrity suite beside this one covers the auth STORE -- which profiles
 * survive, and the fail-closed cases. What nothing covers is the config side:
 * the order-list cleanup, which has three collapse rules and is the part a
 * reader gets wrong, and the alias guard on the legacy raw writes. Those two
 * raw writes are the last ones in the plugin, so this is the pin that has to
 * hold while they move.
 *
 * Driven through real env vars rather than a canon double, deliberately: the
 * handler moves into the runtime in this unit, and canon reads these same
 * variables either side of the move. A seam double would go inert; this does
 * not.
 */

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
  // `player-one/plugin-sdk/config-runtime`, which onboard-auth.ts does not import
  // at all: its config writes go through `mutateConfigFile` on
  // `player-one/plugin-sdk/player-one-config` (-> src/config/mutate.ts, which takes the
  // writer straight from src/config/io.ts). So the double sat outside the code
  // path entirely -- the two cases that expect a rewritten config failed, and
  // the two `not.toHaveBeenCalled` assertions passed without measuring
  // anything. Third suite bitten by that leftover of 01p's write-path move
  // (after 01m and agent-delete). The player-one-config double below calls this on
  // every real write, so all four assertions are about the handler again.
  writeConfigFile: vi.fn(),
}));

vi.mock("player-one/plugin-sdk/provider-auth", async () => {
  const [profiles, store, integrity, credentialState] = await Promise.all([
    import("../../runtime/src/agents/auth-profiles/profiles.js"),
    import("../../runtime/src/agents/auth-profiles/store.js"),
    import("../../runtime/src/agents/auth-profiles/integrity.js"),
    import("../../runtime/src/agents/auth-profiles/credential-state.js"),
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
vi.mock("player-one/plugin-sdk/config-runtime", async (importOriginal) => ({
  // `loadConfig` only: this seam is not onboard-auth's write path, and a double
  // of its writer here is inert (see the note on configRuntime above).
  ...(await importOriginal<typeof import("player-one/plugin-sdk/config-runtime")>()),
  loadConfig: configRuntime.loadConfig,
}));
// The write path the handler actually uses. `importOriginal` keeps the rest of
// the seam real (SKIP_WRITE above all, which the mutators return); the one
// override replaces the runtime's config transaction -- lease, schema
// validation, agent-file staging, backup ring -- with a read-modify-write over
// the fixture file, because this suite is about auth-store integrity and which
// config references survive, not about the transaction. `writeConfigFile` is
// called with the mutated config exactly when the real helper would persist.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../runtime/src/config/mutate.js")>();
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
// The remove handler moved into the runtime in chunk 11 unit 6 and calls
// `mutateConfigFile` from `config/mutate.ts` DIRECTLY, not through the seam
// above. Same read-modify-write over the fixture, aimed where the code now
// looks; doubled only on the seam it would be inert and the real config
// transaction would run.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../runtime/src/config/mutate.js")>();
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
vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: vi.fn(),
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: vi.fn(),
  shouldFallbackToLoopbackSubagent: vi.fn(() => false),
  createLoopbackGatewaySubagentBackend: vi.fn(),
}));

describe("removal's effect on gateway config", () => {
  let rootDir: string;
  let stateDir: string;
  let storePath: string;
  let killSpy: MockInstance<typeof process.kill>;
  let savedEnv: Map<string, string | undefined>;

  const PROFILE = "openai-codex:team-a";
  const SIBLING = "openai-codex:team-b";

  function writeStore() {
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        profiles: {
          [PROFILE]: { type: "oauth", provider: "openai-codex", access: "a", refresh: "r", expires: 1 },
          [SIBLING]: { type: "oauth", provider: "openai-codex", access: "b", refresh: "s", expires: 1 },
        },
      }),
    );
  }

  function writeConfig(config: unknown) {
    fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
  }

  function readConfig(): Record<string, any> {
    return JSON.parse(fs.readFileSync(paths.configPath, "utf-8"));
  }

  let infoLog: ReturnType<typeof vi.fn>;

  async function remove(profileId: string, callerStateDir = stateDir) {
    const { handleOnboardAuthRemove } = await import("../../runtime/src/agents/auth-profiles/auth-remove.js");
    infoLog = vi.fn();
    return handleOnboardAuthRemove({
      profileId,
      stateDir: callerStateDir,
      log: { info: infoLog, warn: vi.fn(), error: vi.fn() },
    });
  }

  /** Which files the handler says it rewrote. */
  function rewrittenFiles(): string[] {
    return infoLog.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.startsWith("Removed profile "))
      .map((line) => line.split(" from ").pop()!);
  }

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-u6-remove-"));
    stateDir = path.join(rootDir, "state");
    paths.configPath = path.join(stateDir, "1p.json");
    storePath = path.join(rootDir, ".1p", "agents", "default", "agent", "auth-profiles.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    savedEnv = new Map();
    for (const key of [
      "HOME",
      "USERPROFILE",
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_AUTH_SINGLE_STORE",
    ]) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.HOME = rootDir;
    process.env.USERPROFILE = rootDir;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = paths.configPath;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";

    configRuntime.writeConfigFile.mockImplementation(async (config: unknown) => {
      fs.writeFileSync(paths.configPath, `${JSON.stringify(config, null, 2)}\n`);
    });
    coreAuth.deleteProviderVaultCredentials.mockResolvedValue({ deleted: 1 });
    killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    writeStore();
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

  it("drops the profile entry and its place in the provider's order", async () => {
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" }, [SIBLING]: {} },
        order: { "openai-codex": [PROFILE, SIBLING] },
      },
    });

    expect(await remove(PROFILE)).toEqual({ ok: true });

    const config = readConfig();
    expect(config.auth.profiles[PROFILE]).toBeUndefined();
    expect(config.auth.profiles[SIBLING]).toBeDefined();
    expect(config.auth.order["openai-codex"]).toEqual([SIBLING]);
  });

  it("deletes the provider's order key when it empties, rather than leaving []", async () => {
    // An empty array is not the same as no preference: a `[]` order reads as
    // "no account is acceptable for this provider" to anything that treats the
    // list as exhaustive.
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } },
        order: { "openai-codex": [PROFILE], anthropic: ["anthropic:default"] },
      },
    });

    expect(await remove(PROFILE)).toEqual({ ok: true });

    const config = readConfig();
    expect(config.auth.order["openai-codex"]).toBeUndefined();
    // An untouched provider keeps its order exactly.
    expect(config.auth.order.anthropic).toEqual(["anthropic:default"]);
  });

  it("deletes auth.order entirely when the last provider empties", async () => {
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } },
        order: { "openai-codex": [PROFILE] },
      },
    });

    expect(await remove(PROFILE)).toEqual({ ok: true });
    expect(readConfig().auth.order).toBeUndefined();
  });

  it("leaves an order that never mentioned the profile untouched", async () => {
    // Control for the three above: the collapse rules must fire on removal of a
    // LISTED id, not on every removal.
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } },
        order: { anthropic: ["anthropic:default"] },
      },
    });

    expect(await remove(PROFILE)).toEqual({ ok: true });
    expect(readConfig().auth.order).toEqual({ anthropic: ["anthropic:default"] });
  });

  it("REFUSES to raw-write a legacy copy that is really the canonical file", async () => {
    // The alias guard, on the way out. A config file in a secondary state dir
    // symlinked at the live config would otherwise be rewritten raw -- outside
    // the lock, outside the snapshot refresh -- immediately after the locked
    // mutation had already done the work properly. Asserted through what the
    // handler SAYS it rewrote, so the pin survives the writer moving into the
    // runtime.
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } },
        order: { "openai-codex": [PROFILE] },
      },
    });
    const secondaryStateDir = path.join(rootDir, "secondary-state");
    fs.mkdirSync(secondaryStateDir, { recursive: true });
    fs.symlinkSync(paths.configPath, path.join(secondaryStateDir, "1p.json"));

    expect(await remove(PROFILE, secondaryStateDir)).toEqual({ ok: true });

    // The locked mutation's one write, and no raw write behind it.
    expect(rewrittenFiles()).toEqual(["1p.json"]);
    expect(readConfig().auth.profiles[PROFILE]).toBeUndefined();
  });

  it("control: a genuinely separate legacy copy IS rewritten", async () => {
    // Without this the refusal above would pass just as well if the legacy loop
    // never ran at all.
    writeConfig({
      auth: {
        profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } },
        order: { "openai-codex": [PROFILE] },
      },
    });
    const secondaryStateDir = path.join(rootDir, "secondary-state");
    fs.mkdirSync(secondaryStateDir, { recursive: true });
    const legacyPath = path.join(secondaryStateDir, "1p.json");
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({ auth: { profiles: { [PROFILE]: { provider: "openai-codex", mode: "oauth" } } } }),
    );

    expect(await remove(PROFILE, secondaryStateDir)).toEqual({ ok: true });

    expect(rewrittenFiles()).toEqual(["1p.json", "1p.json"]);
    const legacy = JSON.parse(fs.readFileSync(legacyPath, "utf-8"));
    expect(legacy.auth.profiles[PROFILE]).toBeUndefined();
  });
});
