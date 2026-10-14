import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../../runtime/src/agents/agent-scope.js";
import { withAuthProfileStorePathLocks } from "../../runtime/src/agents/auth-profiles/auth-profile-store-path-lock.js";
import { acquireAuthStoreTransactionLock } from "../../runtime/src/agents/auth-profiles/auth-store-transaction-lock.js";
import { AUTH_STORE_LOCK_OPTIONS } from "../../runtime/src/agents/auth-profiles/constants.js";
import {
  isAuthSingleStoreEnabled,
  recheckAuthSingleStoreEnabled,
} from "../../runtime/src/agents/auth-profiles/paths.js";
import {
  __testing as storeTesting,
  resolveAuthProfileStoreIdentity,
  withAuthProfileStoreLock,
} from "../../runtime/src/agents/auth-profiles/store.js";
import type { PlayerOneConfig } from "../../runtime/src/config/config.js";
import {
  discoverAuthProfileStorePaths,
  migrateAuthProfilesToSingleStore,
} from "../../runtime/src/agents/auth-profiles/symlinks.js";

const previousEnvironment = {
  home: process.env.HOME,
  playerOneHome: process.env.PLAYER_ONE_HOME,
  singleStore: process.env.PLAYER_ONE_AUTH_SINGLE_STORE,
  stateDir: process.env.PLAYER_ONE_STATE_DIR,
};
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

function discover(config: PlayerOneConfig = {}): string[] {
  return discoverAuthProfileStorePaths({
    loadConfig: () => config,
    resolveAgentDir,
  });
}

describe("auth profile centralisation locking", () => {
  let root: string;
  let stateDir: string;
  let homeDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "auth-centralisation-lock-"));
    stateDir = path.join(root, "z-state");
    homeDir = path.join(root, "a-home");
    process.env.HOME = homeDir;
    process.env.PLAYER_ONE_HOME = homeDir;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    recheckAuthSingleStoreEnabled();
    fs.rmSync(root, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(previousEnvironment)) {
      const envKey =
        key === "home"
          ? "HOME"
          : key === "playerOneHome"
            ? "PLAYER_ONE_HOME"
            : key === "singleStore"
              ? "PLAYER_ONE_AUTH_SINGLE_STORE"
              : "PLAYER_ONE_STATE_DIR";
      if (value === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = value;
      }
    }
    recheckAuthSingleStoreEnabled();
  });

  it("locks a configured external agentDir while an in-flight source rotation finishes", async () => {
    const sourceDir = path.join(root, "external-worker");
    const sourcePath = path.join(sourceDir, "auth-profiles.json");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(
      sourcePath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "source-access",
            refresh: "source-refresh",
            expires: Date.now() + 60 * 60_000,
          },
        },
      })}\n`,
      "utf8",
    );
    let releaseWriter!: () => void;
    let signalWriterEntered!: () => void;
    const writerEntered = new Promise<void>((resolve) => {
      signalWriterEntered = resolve;
    });
    const writerRelease = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });
    const writer = withAuthProfileStoreLock({
      agentDir: sourceDir,
      task: async () => {
        signalWriterEntered();
        await writerRelease;
        fs.writeFileSync(
          sourcePath,
          `${JSON.stringify({
            version: 1,
            profiles: {
              "openai-codex:default": {
                type: "oauth",
                provider: "openai-codex",
                access: "rotated-access",
                refresh: "rotated-refresh",
                expires: Date.now() + 2 * 60 * 60_000,
              },
            },
          })}\n`,
          "utf8",
        );
      },
    });
    await writerEntered;

    // The barren home resolves the Player One config home, so the single-store
    // canonical lands under ~/.1p (fresh-install default, amended 1.1
    // ruling, 03652c89d). The seeded-home cases below keep pinning that an
    // existing ~/.1p wins.
    const canonicalPath = path.join(
      homeDir,
      ".1p",
      "agents",
      "default",
      "agent",
      "auth-profiles.json",
    );
    const authPaths = discover({
      agents: { list: [{ id: "worker", agentDir: sourceDir }] },
    });
    expect(authPaths).toEqual(
      expect.arrayContaining([
        canonicalPath,
        sourcePath,
        path.join(sourceDir, "agent", "auth-profiles.json"),
      ]),
    );
    expect(canonicalPath < sourcePath).toBe(true);
    let migrationEntered = false;
    const migration = withAuthProfileStorePathLocks({
      authPaths,
      task: async () => {
        migrationEntered = true;
        expect(migrateAuthProfilesToSingleStore(undefined, authPaths)).toEqual({
          status: "complete",
        });
      },
    });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (fs.existsSync(`${canonicalPath}.lock.sqlite`)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fs.existsSync(`${canonicalPath}.lock.sqlite`)).toBe(true);
    expect(migrationEntered).toBe(false);

    releaseWriter();
    await writer;
    await migration;

    expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(sourcePath)).toBe(fs.realpathSync(canonicalPath));
    expect(JSON.parse(fs.readFileSync(canonicalPath, "utf8")).profiles).toMatchObject({
      "openai-codex:default": {
        access: "rotated-access",
        refresh: "rotated-refresh",
      },
    });
  });

  it("relocks the canonical identity when migration changes a waiting writer's source", async () => {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    const sourceDir = path.join(stateDir, "agents", "main", "agent");
    const sourcePath = path.join(sourceDir, "auth-profiles.json");
    // Barren home: the canonical resolves under ~/.1p (fresh-install
    // default, 03652c89d). The competing lock below must contend for THIS
    // path, or the relock proof degenerates into locking a name nobody
    // canonicalises to any more.
    const canonicalPath = path.join(
      homeDir,
      ".1p",
      "agents",
      "default",
      "agent",
      "auth-profiles.json",
    );
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(
      sourcePath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "openai-codex:default": {
            type: "oauth",
            provider: "openai-codex",
            access: "source-access",
            refresh: "source-refresh",
            expires: Date.now() + 60 * 60_000,
          },
        },
      })}\n`,
      "utf8",
    );
    expect(recheckAuthSingleStoreEnabled()).toBe(false);

    const authPaths = discover();
    let migrationLocked!: () => void;
    const migrationHasLocks = new Promise<void>((resolve) => {
      migrationLocked = resolve;
    });
    let continueMigration!: () => void;
    const migrationGate = new Promise<void>((resolve) => {
      continueMigration = resolve;
    });
    const migration = withAuthProfileStorePathLocks({
      authPaths,
      task: async () => {
        migrationLocked();
        await migrationGate;
        expect(migrateAuthProfilesToSingleStore(undefined, authPaths)).toEqual({
          status: "complete",
        });
        expect(recheckAuthSingleStoreEnabled()).toBe(true);
      },
    });
    await migrationHasLocks;

    let identityCaptured!: () => void;
    const writerCapturedSource = new Promise<void>((resolve) => {
      identityCaptured = resolve;
    });
    let writerEntered!: () => void;
    const writerHasStableLock = new Promise<void>((resolve) => {
      writerEntered = resolve;
    });
    let releaseWriter!: () => void;
    const writerGate = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });
    let firstIdentity: string | undefined;
    const writer = storeTesting.withAuthProfileStoreIdentityLock({
      resolveIdentity: () => {
        const identity = resolveAuthProfileStoreIdentity(sourceDir);
        if (firstIdentity === undefined) {
          firstIdentity = identity;
          identityCaptured();
        }
        return identity;
      },
      task: async () => {
        writerEntered();
        await writerGate;
      },
    });
    await writerCapturedSource;
    expect(firstIdentity).toBe(sourcePath);

    continueMigration();
    await migration;
    await writerHasStableLock;

    let competingLock: Awaited<ReturnType<typeof acquireAuthStoreTransactionLock>> | undefined;
    let competingError: unknown;
    try {
      competingLock = await acquireAuthStoreTransactionLock(canonicalPath, {
        ...AUTH_STORE_LOCK_OPTIONS,
        retries: { ...AUTH_STORE_LOCK_OPTIONS.retries, retries: 0 },
      });
    } catch (error) {
      competingError = error;
    } finally {
      await competingLock?.release();
      releaseWriter();
      await writer;
    }
    expect(competingLock).toBeUndefined();
    expect(String(competingError)).toContain("auth store transaction lock timeout");
    expect(fs.realpathSync(sourcePath)).toBe(fs.realpathSync(canonicalPath));
  });

  it("discovers and merges state-root plus both config-home agent layouts even with a marker", async () => {
    const stateSource = path.join(
      stateDir,
      "agents",
      "state-worker",
      "agent",
      "auth-profiles.json",
    );
    const configTopSource = path.join(
      homeDir,
      ".1p",
      "agents",
      "home-top",
      "auth-profiles.json",
    );
    const configNestedSource = path.join(
      homeDir,
      ".1p",
      "agents",
      "home-nested",
      "agent",
      "auth-profiles.json",
    );
    const sources = [
      [stateSource, "anthropic:state", "anthropic"],
      [configTopSource, "openai-codex:home", "openai-codex"],
      [configNestedSource, "xai:nested", "xai"],
    ] as const;
    for (const [sourcePath, profileId, provider] of sources) {
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(
        sourcePath,
        `${JSON.stringify({
          version: 1,
          profiles: {
            [profileId]: {
              type: "oauth",
              provider,
              access: `${profileId}-access`,
              refresh: `${profileId}-refresh`,
              expires: Date.now() + 60_000,
            },
          },
        })}\n`,
        "utf8",
      );
    }
    const marker = path.join(stateDir, "agents", ".auth-single-store-migrated-v1");
    fs.writeFileSync(marker, "old completion marker\n", "utf8");

    const authPaths = discover();
    expect(authPaths).toEqual(expect.arrayContaining(sources.map(([sourcePath]) => sourcePath)));
    const result = await withAuthProfileStorePathLocks({
      authPaths,
      task: async () => migrateAuthProfilesToSingleStore(undefined, authPaths),
    });

    expect(result).toEqual({ status: "complete" });
    const canonicalPath = path.join(
      homeDir,
      ".1p",
      "agents",
      "default",
      "agent",
      "auth-profiles.json",
    );
    const canonical = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
    expect(Object.keys(canonical.profiles)).toEqual(
      expect.arrayContaining(sources.map(([, profileId]) => profileId)),
    );
    for (const [sourcePath] of sources) {
      expect(fs.lstatSync(sourcePath).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(sourcePath)).toBe(fs.realpathSync(canonicalPath));
    }
  });

  it("merges an external configured store without resurrecting its tombstoned profile", async () => {
    const externalDir = path.join(root, "outside-all-agent-roots");
    const externalPath = path.join(externalDir, "auth-profiles.json");
    const canonicalPath = path.join(
      homeDir,
      ".1p",
      "agents",
      "default",
      "agent",
      "auth-profiles.json",
    );
    const removedProfileId = "openai-codex:removed";
    fs.mkdirSync(externalDir, { recursive: true });
    fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
    fs.writeFileSync(
      canonicalPath,
      `${JSON.stringify({
        version: 1,
        profiles: {},
        externalCliRemoved: {
          [removedProfileId]: { accountId: "removed-account", removedAt: 10 },
        },
      })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      externalPath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:external": {
            type: "oauth",
            provider: "anthropic",
            access: "external-access",
            refresh: "external-refresh",
            expires: Date.now() + 60_000,
          },
          [removedProfileId]: {
            type: "oauth",
            provider: "openai-codex",
            access: "removed-access",
            refresh: "removed-refresh",
            expires: Date.now() + 60_000,
          },
        },
        order: {
          anthropic: ["anthropic:external"],
          "openai-codex": [removedProfileId],
        },
        lastGood: { "openai-codex": removedProfileId },
        usageStats: { [removedProfileId]: { lastUsed: 5 } },
        accounts: { [removedProfileId]: { accountId: "removed-account" } },
      })}\n`,
      "utf8",
    );
    const authPaths = discover({
      agents: { list: [{ id: "external", agentDir: externalDir }] },
    });

    const result = await withAuthProfileStorePathLocks({
      authPaths,
      task: async () => migrateAuthProfilesToSingleStore(undefined, authPaths),
    });

    expect(result).toEqual({ status: "complete" });
    const canonical = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
    expect(canonical.profiles["anthropic:external"]).toMatchObject({
      provider: "anthropic",
    });
    expect(canonical.profiles[removedProfileId]).toBeUndefined();
    expect(canonical.order?.["openai-codex"]).toBeUndefined();
    expect(canonical.lastGood?.["openai-codex"]).toBeUndefined();
    expect(canonical.usageStats?.[removedProfileId]).toBeUndefined();
    expect(canonical.accounts?.[removedProfileId]).toBeUndefined();
    expect(canonical.externalCliRemoved[removedProfileId]).toEqual({
      accountId: "removed-account",
      removedAt: 10,
    });
    expect(fs.lstatSync(externalPath).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(externalPath)).toBe(fs.realpathSync(canonicalPath));
  });

  it("keeps the gateway deferred until the locked migration converges its state path", async () => {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    const sourcePath = path.join(stateDir, "agents", "main", "agent", "auth-profiles.json");
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(
      sourcePath,
      `${JSON.stringify({
        version: 1,
        profiles: {
          "anthropic:state": {
            type: "oauth",
            provider: "anthropic",
            access: "state-access",
            refresh: "state-refresh",
            expires: Date.now() + 60_000,
          },
        },
      })}\n`,
      "utf8",
    );

    expect(recheckAuthSingleStoreEnabled()).toBe(false);
    expect(isAuthSingleStoreEnabled()).toBe(false);
    const authPaths = discover();
    const migration = await withAuthProfileStorePathLocks({
      authPaths,
      task: async () => migrateAuthProfilesToSingleStore(undefined, authPaths),
    });

    expect(migration).toEqual({ status: "complete" });
    expect(recheckAuthSingleStoreEnabled()).toBe(true);
  });

  it("defers when a configured external source is unreadable", async () => {
    const sourceDir = path.join(root, "unreadable-external");
    const sourcePath = path.join(sourceDir, "auth-profiles.json");
    fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
    fs.writeFileSync(sourcePath, "{not-json\n", "utf8");
    const authPaths = discover({
      agents: { list: [{ id: "broken", agentDir: sourceDir }] },
    });

    const result = await withAuthProfileStorePathLocks({
      authPaths,
      task: async () => migrateAuthProfilesToSingleStore(undefined, authPaths),
    });

    expect(result).toEqual({
      status: "deferred",
      reason: "source_unavailable",
      failedStores: 1,
    });
    expect(fs.existsSync(path.join(stateDir, "agents", ".auth-single-store-migrated-v1"))).toBe(
      false,
    );
    expect(fs.lstatSync(sourcePath).isFile()).toBe(true);
  });

  it("fails closed when the composed config cannot be read", () => {
    expect(() =>
      discoverAuthProfileStorePaths({
        loadConfig: () => {
          throw new Error("config unreadable");
        },
        resolveAgentDir,
      }),
    ).toThrow("config unreadable");
  });
});
