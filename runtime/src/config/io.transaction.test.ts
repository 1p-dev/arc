import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireFileLock, resetFileLockStateForTest, resolveFileLockPath } from "../plugin-sdk/file-lock.js";
import {
  activateSecretsRuntimeSnapshot,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { withEnvAsync } from "../test-utils/env.js";
import { AGENT_FILE_SCHEMA_VERSION, onConfigCommitted, writeAgentDeletionTombstone } from "./agent-files.js";
import { clearConfigRecoveryAttempted } from "./io-recovery.js";
import {
  clearConfigCache,
  clearConfigSnapshotCache,
  clearRuntimeConfigSnapshot,
  createConfigIO,
  loadConfig,
  readConfigFileSnapshot,
  readConfigFileSnapshotForWrite,
  setRuntimeConfigSnapshot,
  setRuntimeConfigSnapshotRefreshHandler,
  writeConfigFile,
} from "./io.js";
import type { ReadConfigFileSnapshotForWriteResult } from "./io.js";
import type { PlayerOneConfig } from "./types.js";
import { validateConfigObjectWithPlugins } from "./validation.js";
import { withConfigWriteLease } from "./write-transaction.js";

type Fixture = {
  root: string;
  configPath: string;
  env: NodeJS.ProcessEnv;
  io: ReturnType<typeof createConfigIO>;
};

type FixtureOptions = {
  initialRaw: string | null;
  agentFilesMode?: "0" | "1" | "only";
  cache?: boolean;
  fsModule?: typeof fsSync;
};

const quietLogger = { warn: () => {}, error: () => {} };
const noRetryFileLockOptions = {
  retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
  stale: 30_000,
} satisfies Parameters<typeof acquireFileLock>[1];

function resetConfigState(): void {
  clearConfigRecoveryAttempted();
  clearSecretsRuntimeSnapshot();
  setRuntimeConfigSnapshotRefreshHandler(null);
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
}

beforeEach(() => {
  resetConfigState();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetFileLockStateForTest();
  resetConfigState();
});

function jsonRaw(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function withFixture<T>(options: FixtureOptions, run: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-config-transaction-"));
  const configPath = path.join(root, "1p.json");
  if (options.initialRaw !== null) {
    await fs.writeFile(configPath, options.initialRaw, "utf-8");
  }
  const env: NodeJS.ProcessEnv = {
    VITEST: "true",
    PLAYER_ONE_AGENT_FILES: options.agentFilesMode ?? "0",
    PLAYER_ONE_CONFIG_PATH: configPath,
    PLAYER_ONE_CONFIG_RECOVERY: "0",
    PLAYER_ONE_STATE_DIR: root,
    PLAYER_ONE_TEST_FAST: "1",
    ...(options.cache ? {} : { PLAYER_ONE_DISABLE_CONFIG_CACHE: "1" }),
  };
  const io = createConfigIO({
    configPath,
    env,
    fs: options.fsModule,
    homedir: () => root,
    logger: quietLogger,
  });
  try {
    return await run({ root, configPath, env, io });
  } finally {
    resetConfigState();
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function expectConfigConflict(operation: Promise<unknown>): Promise<Error> {
  let rejection: unknown;
  try {
    await operation;
  } catch (error) {
    rejection = error;
  }
  expect(rejection, "expected a config write conflict").toBeInstanceOf(Error);
  const error = rejection as Error;
  expect(error.name).toBe("ConfigWriteConflictError");
  expect(error.message).toMatch(/changed|conflict|retry|stale/iu);
  return error;
}

function createDurabilityTrackingFs(params: {
  configPath: string;
  stagedArtifactPath: string;
  finalArtifactPath: string;
  events: string[];
  afterStagedArtifactRename?: () => Promise<void>;
}): typeof fsSync {
  const realPromises = fsSync.promises;
  const parentPath = path.dirname(params.configPath);
  const classifyPath = (value: unknown): string => {
    const resolved = path.resolve(String(value));
    if (resolved === path.resolve(parentPath)) {
      return "parent";
    }
    if (resolved === path.resolve(params.stagedArtifactPath)) {
      return "pending";
    }
    if (resolved === path.resolve(params.finalArtifactPath)) {
      return "final";
    }
    const basename = path.basename(resolved);
    if (basename.startsWith(`${path.basename(params.stagedArtifactPath)}.`)) {
      return "pending-tmp";
    }
    if (basename.startsWith(`${path.basename(params.configPath)}.`) && basename.endsWith(".tmp")) {
      return "root-tmp";
    }
    if (resolved === path.resolve(params.configPath)) {
      return "root";
    }
    return basename;
  };
  const promises = new Proxy(realPromises, {
    get(target, property, receiver) {
      if (property === "writeFile") {
        return async (...args: Parameters<typeof realPromises.writeFile>) => {
          params.events.push(`write:${classifyPath(args[0])}`);
          return await Reflect.apply(realPromises.writeFile, target, args);
        };
      }
      if (property === "open") {
        return async (...args: Parameters<typeof realPromises.open>) => {
          const openedPath = classifyPath(args[0]);
          const handle = await Reflect.apply(realPromises.open, target, args);
          return new Proxy(handle, {
            get(handleTarget, handleProperty, handleReceiver) {
              if (handleProperty === "sync") {
                return async () => {
                  params.events.push(`sync:${openedPath}`);
                  await handleTarget.sync();
                };
              }
              const value = Reflect.get(handleTarget, handleProperty, handleReceiver) as unknown;
              return typeof value === "function" ? value.bind(handleTarget) : value;
            },
          });
        };
      }
      if (property === "rename") {
        return async (...args: Parameters<typeof realPromises.rename>) => {
          await Reflect.apply(realPromises.rename, target, args);
          const source = classifyPath(args[0]);
          const destination = classifyPath(args[1]);
          params.events.push(`rename:${source}->${destination}`);
          if (destination === "pending") {
            await params.afterStagedArtifactRename?.();
          }
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(fsSync, {
    get(target, property, receiver) {
      if (property === "promises") {
        return promises;
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function expectEventsInOrder(events: readonly string[], expected: readonly string[]): void {
  let cursor = -1;
  for (const event of expected) {
    const next = events.indexOf(event, cursor + 1);
    expect(next, `expected ${event} after event ${cursor}; observed ${events.join(", ")}`).toBeGreaterThan(cursor);
    cursor = next;
  }
}

function withGatewayPort(config: PlayerOneConfig, port: number): PlayerOneConfig {
  return {
    ...config,
    gateway: {
      ...config.gateway,
      port,
    },
  };
}

async function readPersistedConfig(configPath: string): Promise<PlayerOneConfig> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as PlayerOneConfig;
}

async function fileIdentity(filePath: string): Promise<{
  ino: bigint;
  mtimeNs: bigint;
  size: bigint;
}> {
  const stat = await fs.stat(filePath, { bigint: true });
  return { ino: stat.ino, mtimeNs: stat.mtimeNs, size: stat.size };
}

async function writeAgentFile(root: string, agentId: string, name: string): Promise<{ path: string; raw: string }> {
  const agentDir = path.join(root, "agents", agentId);
  const agentPath = path.join(agentDir, "agent.json");
  const raw = jsonRaw({
    schemaVersion: AGENT_FILE_SCHEMA_VERSION,
    agent: { id: agentId, name },
  });
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(agentPath, raw, "utf-8");
  return { path: agentPath, raw };
}

async function snapshotArtifacts(root: string): Promise<Record<string, string>> {
  const entries: Array<[string, string]> = [];
  const visit = async (directory: string): Promise<void> => {
    const dirents = await fs.readdir(directory, { withFileTypes: true });
    for (const dirent of dirents) {
      const absolute = path.join(directory, dirent.name);
      const relative = path.relative(root, absolute);
      if (relative === "logs" || relative.startsWith(`logs${path.sep}`)) {
        continue;
      }
      if (dirent.isDirectory()) {
        entries.push([`${relative}/`, "<dir>"]);
        await visit(absolute);
        continue;
      }
      if (dirent.isFile()) {
        entries.push([relative, (await fs.readFile(absolute)).toString("base64")]);
      }
    }
  };
  await visit(root);
  return Object.fromEntries(entries.toSorted(([left], [right]) => left.localeCompare(right)));
}

function createFsWithTempWriteHook(params: {
  configPath: string;
  beforeFirstTempWrite: () => Promise<void>;
  onRenameSync?: (source: fsSync.PathLike, destination: fsSync.PathLike) => void;
}): typeof fsSync {
  let injected = false;
  const hookedPromises = new Proxy(fsSync.promises, {
    get(target, property, receiver) {
      if (property !== "writeFile") {
        return Reflect.get(target, property, receiver) as unknown;
      }
      return async (...args: Parameters<typeof fsSync.promises.writeFile>) => {
        const destination = textFromUnknown(args[0]);
        const base = path.basename(destination);
        if (
          !injected &&
          path.dirname(destination) === path.dirname(params.configPath) &&
          base.startsWith(`${path.basename(params.configPath)}.`) &&
          base.endsWith(".tmp")
        ) {
          injected = true;
          await params.beforeFirstTempWrite();
        }
        return await fsSync.promises.writeFile(...args);
      };
    },
  });
  return new Proxy(fsSync, {
    get(target, property, receiver) {
      if (property === "promises") {
        return hookedPromises;
      }
      if (property === "renameSync") {
        return (source: fsSync.PathLike, destination: fsSync.PathLike) => {
          params.onRenameSync?.(source, destination);
          return target.renameSync(source, destination);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

function createFsWithReadCounter(): {
  fsModule: typeof fsSync;
  readFileSyncCount: () => number;
} {
  let count = 0;
  return {
    fsModule: new Proxy(fsSync, {
      get(target, property, receiver) {
        if (property === "readFileSync") {
          return (...args: Parameters<typeof fsSync.readFileSync>) => {
            count += 1;
            return target.readFileSync(...args);
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    }),
    readFileSyncCount: () => count,
  };
}

function createFsWithAgentTempWriteHook(params: {
  agentPath: string;
  beforeFirstAgentTempWrite: () => void;
}): typeof fsSync {
  let injected = false;
  return new Proxy(fsSync, {
    get(target, property, receiver) {
      if (property === "writeFileSync") {
        return (...args: Parameters<typeof fsSync.writeFileSync>) => {
          const destination = String(args[0]);
          const base = path.basename(destination);
          if (
            !injected &&
            path.dirname(destination) === path.dirname(params.agentPath) &&
            base.startsWith(`${path.basename(params.agentPath)}.`) &&
            base.endsWith(".tmp")
          ) {
            injected = true;
            params.beforeFirstAgentTempWrite();
          }
          return target.writeFileSync(...args);
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

function createFsWithBackupTempFailure(params: { configPath: string; error: Error }): {
  fsModule: typeof fsSync;
  failureCount: () => number;
} {
  let failures = 0;
  const hookedPromises = new Proxy(fsSync.promises, {
    get(target, property, receiver) {
      if (property !== "writeFile") {
        return Reflect.get(target, property, receiver) as unknown;
      }
      return async (...args: Parameters<typeof fsSync.promises.writeFile>) => {
        const destination = textFromUnknown(args[0]);
        const base = path.basename(destination);
        if (
          path.dirname(destination) === path.dirname(params.configPath) &&
          base.startsWith(`.${path.basename(params.configPath)}.previous.`) &&
          base.endsWith(".tmp")
        ) {
          failures += 1;
          throw params.error;
        }
        return await target.writeFile(...args);
      };
    },
  });
  return {
    fsModule: new Proxy(fsSync, {
      get(target, property, receiver) {
        if (property === "promises") {
          return hookedPromises;
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    }),
    failureCount: () => failures,
  };
}

function createFsWithConfigReadSignal(params: {
  configPath: string;
  expectedRaw: string;
  onObserved: () => void;
}): typeof fsSync {
  let observed = false;
  return new Proxy(fsSync, {
    get(target, property, receiver) {
      if (property === "readFileSync") {
        return (...args: Parameters<typeof fsSync.readFileSync>) => {
          const result = target.readFileSync(...args);
          if (
            !observed &&
            path.resolve(String(args[0])) === path.resolve(params.configPath) &&
            result === params.expectedRaw
          ) {
            observed = true;
            params.onObserved();
          }
          return result;
        };
      }
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

function createFsWithRecoveryTempHook(params: { configPath: string; repairedRaw: string }): {
  fsModule: typeof fsSync;
  injected: () => boolean;
} {
  let injected = false;
  return {
    fsModule: new Proxy(fsSync, {
      get(target, property, receiver) {
        if (property === "writeFileSync") {
          return (...args: Parameters<typeof fsSync.writeFileSync>) => {
            const result = target.writeFileSync(...args);
            if (
              !injected &&
              path.resolve(String(args[0])) === path.resolve(`${params.configPath}.${process.pid}.recover.tmp`)
            ) {
              injected = true;
              target.writeFileSync(params.configPath, params.repairedRaw, "utf-8");
            }
            return result;
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    }),
    injected: () => injected,
  };
}

function replacePhysicalLockOwner(lockPath: string): string {
  const successor = {
    ...(JSON.parse(fsSync.readFileSync(lockPath, "utf-8")) as Record<string, unknown>),
    generation: crypto.randomUUID(),
  };
  const raw = JSON.stringify(successor);
  fsSync.unlinkSync(lockPath);
  fsSync.writeFileSync(lockPath, raw, { encoding: "utf-8", flag: "wx", mode: 0o600 });
  return raw;
}

type ChildLockMessage = {
  type: string;
  role?: string;
  code?: string | null;
  message?: string;
  claimed?: boolean;
  acquired?: boolean;
};

function childMessages(child: ReturnType<typeof spawn>): {
  next: (type: string) => Promise<ChildLockMessage>;
} {
  const queued: ChildLockMessage[] = [];
  const waiters = new Map<string, Array<(message: ChildLockMessage) => void>>();
  child.on("message", (value) => {
    const message = value as ChildLockMessage;
    const waiter = waiters.get(message.type)?.shift();
    if (waiter) {
      waiter(message);
      return;
    }
    queued.push(message);
  });
  return {
    next: async (type) => {
      const index = queued.findIndex((message) => message.type === type);
      if (index >= 0) {
        return queued.splice(index, 1)[0];
      }
      return await new Promise<ChildLockMessage>((resolve) => {
        const listeners = waiters.get(type) ?? [];
        listeners.push(resolve);
        waiters.set(type, listeners);
      });
    },
  };
}

function currentCandidate(read: ReadConfigFileSnapshotForWriteResult): PlayerOneConfig {
  return withGatewayPort(structuredClone(read.snapshot.config), 18790);
}

describe("config transaction revision identity", () => {
  it("heals a legacy config through an explicit fresh snapshot and accepts it once", async () => {
    await withFixture({ initialRaw: jsonRaw({ logging: { level: "info" } }) }, async ({ io }) => {
      const read = await io.readConfigFileSnapshotForWrite();
      expect(read.snapshot.config.meta?.lastTouchedAt).toBeUndefined();

      await io.writeConfigFile(currentCandidate(read), read.writeOptions);

      expect((await io.readConfigFileSnapshot()).config.gateway?.port).toBe(18790);
    });
  });

  it("rejects a stale sibling snapshot after the first writer commits", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ io, configPath }) => {
      const first = await io.readConfigFileSnapshotForWrite();
      const second = await io.readConfigFileSnapshotForWrite();

      await io.writeConfigFile(withGatewayPort(first.snapshot.config, 18790), first.writeOptions);
      await expectConfigConflict(
        io.writeConfigFile({ ...second.snapshot.config, logging: { level: "debug" } }, second.writeOptions),
      );

      const persisted = await readPersistedConfig(configPath);
      expect(persisted.gateway?.port).toBe(18790);
      expect(persisted.logging?.level).not.toBe("debug");
    });
  });

  it("does not infer write authority from copied public metadata", async () => {
    const initial = {
      meta: {
        lastTouchedVersion: "0.0.0",
        lastTouchedAt: "2026-08-19T00:00:00.000Z",
      },
      logging: { level: "info" },
    } satisfies PlayerOneConfig;
    await withFixture({ initialRaw: jsonRaw(initial) }, async ({ io }) => {
      const untracked = withGatewayPort(structuredClone(initial), 18790);

      await expectConfigConflict(io.writeConfigFile(untracked));
    });
  });

  it("does not let a normal legacy read authorize an unrelated naked candidate", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ configPath, io }) => {
      const trustedSnapshot = await io.readConfigFileSnapshot();
      const unrelatedNakedCandidate: PlayerOneConfig = {
        gateway: { port: 18790 },
      };

      await expectConfigConflict(io.writeConfigFile(unrelatedNakedCandidate));
      expect(await fs.readFile(configPath, "utf-8")).toBe(initialRaw);

      await io.writeConfigFile(withGatewayPort(trustedSnapshot.config, 18790));
      const persisted = await readPersistedConfig(configPath);
      expect(persisted.gateway?.port).toBe(18790);
      expect(persisted.logging?.level).toBe("info");
    });
  });

  it.each([
    { name: "missing", meta: undefined },
    {
      name: "empty",
      meta: { lastTouchedVersion: "", lastTouchedAt: "" },
    },
  ])("does not infer write authority from $name public revision metadata", async ({ meta }) => {
    const initial: PlayerOneConfig = meta ? { meta } : {};
    await withFixture({ initialRaw: jsonRaw(initial) }, async ({ io }) => {
      await expectConfigConflict(io.writeConfigFile(withGatewayPort(initial, 18790)));
    });
  });

  it("binds an explicit snapshot identity to its canonical config path", async () => {
    const raw = jsonRaw({
      meta: {
        lastTouchedVersion: "0.0.0",
        lastTouchedAt: "2026-08-19T00:00:00.000Z",
      },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw: raw }, async ({ root, io, env }) => {
      const otherPath = path.join(root, "other.json");
      await fs.writeFile(otherPath, raw, "utf-8");
      const otherIo = createConfigIO({
        configPath: otherPath,
        env: { ...env, PLAYER_ONE_CONFIG_PATH: otherPath },
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const otherRead = await otherIo.readConfigFileSnapshotForWrite();
      expect(otherRead.snapshot.config.meta?.lastTouchedAt).toBe(read.snapshot.config.meta?.lastTouchedAt);

      await expectConfigConflict(otherIo.writeConfigFile(currentCandidate(read), read.writeOptions));
      await otherIo.writeConfigFile(currentCandidate(otherRead), otherRead.writeOptions);
      expect((await readPersistedConfig(otherPath)).gateway?.port).toBe(18790);
    });
  });

  it("rejects ambiguous revision lineage at one canonical config path", async () => {
    const initialRaw = jsonRaw({
      meta: {
        lastTouchedVersion: "0.0.0",
        lastTouchedAt: "2026-08-19T00:00:00.000Z",
      },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw }, async ({ configPath, io }) => {
      const firstRead = await io.readConfigFileSnapshotForWrite();
      await fs.writeFile(configPath, externalRaw, "utf-8");
      const secondRead = await io.readConfigFileSnapshotForWrite();
      expect(secondRead.snapshot.config.meta?.lastTouchedAt).toBe(firstRead.snapshot.config.meta?.lastTouchedAt);

      await expectConfigConflict(io.writeConfigFile(currentCandidate(secondRead)));
      await io.writeConfigFile(currentCandidate(secondRead), secondRead.writeOptions);
      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);
    });
  });

  it("distinguishes a missing config from an existing zero-byte config", async () => {
    await withFixture({ initialRaw: null }, async ({ io, configPath }) => {
      const missingRead = await io.readConfigFileSnapshotForWrite();
      expect(missingRead.snapshot.exists).toBe(false);
      await fs.writeFile(configPath, "", "utf-8");

      await expectConfigConflict(io.writeConfigFile({}, missingRead.writeOptions));
      expect(await fs.readFile(configPath, "utf-8")).toBe("");
    });

    await withFixture({ initialRaw: "" }, async ({ io, configPath }) => {
      const emptyRead = await io.readConfigFileSnapshotForWrite();
      expect(emptyRead.snapshot.exists).toBe(true);
      await fs.rm(configPath);

      await expectConfigConflict(io.writeConfigFile({}, emptyRead.writeOptions));
      await expect(fs.stat(configPath)).rejects.toThrow();
    });
  });

  it("mints distinct lastTouchedAt revisions when the wall clock is frozen", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T00:00:00.000Z"));
    await withFixture({ initialRaw: "{}\n" }, async ({ io, configPath }) => {
      const first = await io.readConfigFileSnapshotForWrite();
      await io.writeConfigFile(withGatewayPort(first.snapshot.config, 18790), first.writeOptions);
      const firstRevision = (await readPersistedConfig(configPath)).meta?.lastTouchedAt;

      const second = await io.readConfigFileSnapshotForWrite();
      await io.writeConfigFile(withGatewayPort(second.snapshot.config, 18791), second.writeOptions);
      const secondRevision = (await readPersistedConfig(configPath)).meta?.lastTouchedAt;

      expect(firstRevision).toBeTruthy();
      expect(secondRevision).toBeTruthy();
      expect(secondRevision).not.toBe(firstRevision);
    });
  });

  const transformations: Array<{
    name: string;
    transform: (config: PlayerOneConfig) => PlayerOneConfig;
  }> = [
    { name: "top-level spread", transform: (config) => ({ ...config }) },
    { name: "structured clone", transform: (config) => structuredClone(config) },
    {
      name: "JSON round trip",
      transform: (config) => JSON.parse(JSON.stringify(config)) as PlayerOneConfig,
    },
    {
      name: "Zod validation normalization",
      transform: (config) => {
        const validated = validateConfigObjectWithPlugins(config);
        if (!validated.ok) {
          throw new Error("fixture config failed validation");
        }
        return validated.config;
      },
    },
  ];

  it.each(transformations)("accepts an explicitly authorized $name candidate", async ({ transform }) => {
    await withFixture({ initialRaw: "{}\n" }, async ({ io, configPath }) => {
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = withGatewayPort(transform(read.snapshot.config), 18790);

      await io.writeConfigFile(candidate, read.writeOptions);

      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);
    });
  });

  it("retains attached provenance through a cached plain snapshot clone", async () => {
    const countedFs = createFsWithReadCounter();
    await withFixture({ initialRaw: "{}\n", cache: true, fsModule: countedFs.fsModule }, async ({ io, configPath }) => {
      await io.readConfigFileSnapshot();
      const readsAfterFirstSnapshot = countedFs.readFileSyncCount();
      const cachedRead = await io.readConfigFileSnapshot();
      expect(countedFs.readFileSyncCount()).toBe(readsAfterFirstSnapshot);

      await io.writeConfigFile(withGatewayPort(cachedRead.config, 18790));

      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);
    });
  });

  it("carries a legitimate legacy source through the secrets runtime clones", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ root, configPath, env }) => {
      await withEnvAsync(env, async () => {
        const trusted = await readConfigFileSnapshotForWrite();
        expect(trusted.snapshot.config.meta?.lastTouchedAt).toBeUndefined();
        const prepared = await prepareSecretsRuntimeSnapshot({
          config: trusted.snapshot.config,
          env,
          agentDirs: [path.join(root, "agent")],
          loadAuthStore: () => ({ version: 1, profiles: {} }),
        });
        activateSecretsRuntimeSnapshot(prepared);

        const derived = { ...loadConfig(), logging: { level: "debug" as const } };
        await writeConfigFile(derived);

        expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
      });
    });
  });

  it("shares active leases across independently evaluated transaction modules", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      vi.resetModules();
      const graphA = await import("./write-transaction.js");
      vi.resetModules();
      const graphB = await import("./write-transaction.js");
      let queuedEntered = false;
      let queued: Promise<void> | undefined;

      await graphA.withConfigWriteLease({ configPath, label: "graph-a", timeoutMs: 1_000 }, async (lease) => {
        const nestedResult = await graphB.withConfigWriteLease(
          { configPath, label: "graph-b-nested", lease },
          async (nestedLease) => {
            expect(nestedLease).toBe(lease);
            return "nested";
          },
        );
        expect(nestedResult).toBe("nested");

        const forgedLease = { ...lease } as typeof lease;
        await expect(
          graphB.withConfigWriteLease(
            { configPath, label: "graph-b-forged", lease: forgedLease },
            async () => undefined,
          ),
        ).rejects.toThrow(/invalid|expired/iu);

        queued = graphB.withConfigWriteLease({ configPath, label: "graph-b-queued", timeoutMs: 1_000 }, async () => {
          queuedEntered = true;
        });
        await Promise.resolve();
        expect(queuedEntered).toBe(false);
      });

      expect(queued).toBeDefined();
      await queued;
      expect(queuedEntered).toBe(true);
    });
  });

  it("shares attached and cloned config lineage across independently evaluated IO modules", async () => {
    const initialRaw = jsonRaw({
      meta: {
        lastTouchedVersion: "0.0.0",
        lastTouchedAt: "2026-08-19T00:00:00.000Z",
      },
    });
    await withFixture({ initialRaw }, async ({ root, configPath, env }) => {
      vi.resetModules();
      const graphA = await import("./io.js");
      vi.resetModules();
      const graphB = await import("./io.js");
      const ioA = graphA.createConfigIO({
        configPath,
        env,
        homedir: () => root,
        logger: quietLogger,
      });
      const ioB = graphB.createConfigIO({
        configPath,
        env,
        homedir: () => root,
        logger: quietLogger,
      });

      const cloneRead = await ioA.readConfigFileSnapshotForWrite();
      const clonedCandidate = withGatewayPort(structuredClone(cloneRead.snapshot.config), 18790);
      await ioB.writeConfigFile(clonedCandidate);
      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);

      const attachedRead = await ioA.readConfigFileSnapshotForWrite();
      const attachedCandidate = withGatewayPort({ ...attachedRead.snapshot.config }, 18791);
      await ioB.writeConfigFile(attachedCandidate);
      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18791);
    });
  });
});

describe("config transaction locking", () => {
  it("ignores the legacy .lock file and owns the shared write-lock file", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const canonicalPath = await fs.realpath(configPath);
      const legacyPath = `${canonicalPath}.lock`;
      const legacyRaw = "legacy config lock\n";
      await fs.writeFile(legacyPath, legacyRaw, "utf-8");

      const lock = await acquireFileLock(configPath, noRetryFileLockOptions);

      expect(lock.lockPath).toBe(resolveFileLockPath(canonicalPath));
      expect((await fs.stat(lock.lockPath)).isFile()).toBe(true);
      expect(await fs.readFile(legacyPath, "utf-8")).toBe(legacyRaw);
      await lock.release();
      await expect(fs.stat(lock.lockPath)).rejects.toThrow();
      expect(await fs.readFile(legacyPath, "utf-8")).toBe(legacyRaw);
    });
  });

  it("releases the config lease when its callback fails", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const sentinel = new Error("lease callback fixture failure");
      await expect(
        withConfigWriteLease({ configPath, timeoutMs: 100 }, async () => {
          throw sentinel;
        }),
      ).rejects.toBe(sentinel);

      await expect(withConfigWriteLease({ configPath, timeoutMs: 100 }, async () => "reacquired")).resolves.toBe(
        "reacquired",
      );
    });
  });

  it("cannot let a stale release closure remove its successor directory", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const first = await acquireFileLock(configPath, noRetryFileLockOptions);
      await first.release();
      const successor = await acquireFileLock(configPath, noRetryFileLockOptions);

      await first.release();
      await expect(acquireFileLock(configPath, { ...noRetryFileLockOptions, reentrant: false })).rejects.toMatchObject({
        code: "ELOCKED",
      });

      await successor.release();
      const contender = await acquireFileLock(configPath, noRetryFileLockOptions);
      await contender.release();
    });
  });

  it("keeps a live lock fresh and excludes a contender after a heartbeat", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const lock = await acquireFileLock(configPath, {
        ...noRetryFileLockOptions,
        stale: 2_000,
      });
      const initialMtime = (await fs.stat(lock.lockPath)).mtimeMs;
      const watcher = fsSync.watch(lock.lockPath, { persistent: false });
      try {
        for (;;) {
          await once(watcher, "change");
          if ((await fs.stat(lock.lockPath)).mtimeMs !== initialMtime) {
            break;
          }
        }
      } finally {
        watcher.close();
      }

      lock.assertOwned();
      await expect(
        acquireFileLock(configPath, {
          ...noRetryFileLockOptions,
          reentrant: false,
          stale: 2_000,
        }),
      ).rejects.toMatchObject({ code: "ELOCKED" });
      await lock.release();
    });
  });

  it("turns heartbeat compromise into a controlled ownership error", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      let resolveCompromise!: (error: Error) => void;
      const compromised = new Promise<Error>((resolve) => {
        resolveCompromise = resolve;
      });
      const lock = await acquireFileLock(configPath, {
        ...noRetryFileLockOptions,
        stale: 2_000,
        onCompromised: resolveCompromise,
      });

      await fs.rm(lock.lockPath, { recursive: true, force: true });
      const error = await compromised;

      expect(error).toMatchObject({ code: "ECOMPROMISED" });
      expect(() => lock.assertOwned()).toThrow(error);
      await expect(lock.release()).rejects.toBe(error);
    });
  });

  it("reclaims a lock a dead pod left behind once its heartbeat has been silent long enough", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const canonicalPath = await fs.realpath(configPath);
      const lockPath = resolveFileLockPath(canonicalPath);
      // The PID is alive on THIS host; a remote hostname must make that irrelevant.
      const deadPod = {
        version: 2,
        generation: crypto.randomUUID(),
        hostname: `${os.hostname()}-replaced-pod`,
        pid: process.pid,
        processStartTime: null,
        createdAt: Date.now() - 10 * 60_000,
      };
      await fs.writeFile(lockPath, JSON.stringify(deadPod), { encoding: "utf-8", flag: "wx" });
      const silentSince = new Date(Date.now() - 10 * 60_000);
      await fs.utimes(lockPath, silentSince, silentSince);

      const lock = await acquireFileLock(configPath, {
        retries: { retries: 3, factor: 1, minTimeout: 1, maxTimeout: 1 },
        stale: 2_000,
      });
      const owner = JSON.parse(await fs.readFile(lockPath, "utf-8")) as { hostname: string; pid: number };
      expect(owner.hostname).toBe(os.hostname());
      expect(owner.pid).toBe(process.pid);
      await lock.release();
      await expect(fs.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("leaves a remote owner's lock alone while its heartbeat is merely late", async () => {
    await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
      const canonicalPath = await fs.realpath(configPath);
      const lockPath = resolveFileLockPath(canonicalPath);
      const remotePod = {
        version: 2,
        generation: crypto.randomUUID(),
        hostname: `${os.hostname()}-other-pod`,
        pid: process.pid,
        processStartTime: null,
        createdAt: Date.now() - 60_000,
      };
      await fs.writeFile(lockPath, JSON.stringify(remotePod), { encoding: "utf-8", flag: "wx" });
      // Older than the stale window, younger than the remote silence allowance.
      const lateHeartbeat = new Date(Date.now() - 3 * 2_000);
      await fs.utimes(lockPath, lateHeartbeat, lateHeartbeat);

      await expect(
        acquireFileLock(configPath, {
          retries: { retries: 3, factor: 1, minTimeout: 1, maxTimeout: 1 },
          reentrant: false,
          stale: 2_000,
        }),
      ).rejects.toMatchObject({ code: "ELOCKED" });
      const owner = JSON.parse(await fs.readFile(lockPath, "utf-8")) as { hostname: string };
      expect(owner.hostname).toBe(remotePod.hostname);
      await fs.rm(lockPath, { force: true });
    });
  });

  it.skipIf(process.platform === "win32")(
    "does not let two processes that observed one stale generation overlap",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const seed = await acquireFileLock(configPath, noRetryFileLockOptions);
        const ownerPath = lockPath;
        const staleOwner = JSON.parse(await fs.readFile(ownerPath, "utf-8")) as {
          generation: string;
          processStartTime: number | null;
          createdAt: number;
        };
        expect(staleOwner.processStartTime).not.toBeNull();
        await seed.release();
        staleOwner.generation = crypto.randomUUID();
        staleOwner.processStartTime = Number(staleOwner.processStartTime) + 1;
        staleOwner.createdAt = 0;
        await fs.writeFile(ownerPath, JSON.stringify(staleOwner), {
          encoding: "utf-8",
          flag: "wx",
        });
        await fs.utimes(lockPath, new Date(0), new Date(0));

        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const childScript = `
          import fsPromises from "node:fs/promises";
          const role = process.argv[1];
          const target = process.argv[2];
          const expectedLockPath = process.argv[3];
          let allowClaim;
          const claimAllowed = new Promise((resolve) => { allowClaim = resolve; });
          let interceptedClaim = false;
          let interceptedBarrier;
          let enteredCritical = false;
          const realLink = fsPromises.link.bind(fsPromises);
          const realUnlink = fsPromises.unlink.bind(fsPromises);
          fsPromises.link = async (from, to) => {
            const fromPath = String(from);
            const toPath = String(to);
            const isClaim = fromPath === expectedLockPath && toPath === expectedLockPath + ".reclaim";
            if (isClaim && !interceptedClaim) {
              interceptedClaim = true;
              interceptedBarrier = toPath;
              process.send?.({ type: "saw-stale", role });
              await claimAllowed;
              try {
                await realLink(from, to);
                process.send?.({ type: "claim-result", role, code: null });
                return;
              } catch (error) {
                process.send?.({ type: "claim-result", role, code: error?.code ?? null });
                throw error;
              }
            }
            return await realLink(from, to);
          };
          fsPromises.unlink = async (candidate) => {
            try {
              return await realUnlink(candidate);
            } finally {
              if (String(candidate) === interceptedBarrier) {
                interceptedBarrier = undefined;
                process.send?.({ type: "claim-cleaned", role });
              }
            }
          };
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?race=" + role);
          process.on("message", (message) => {
            if (message === "allow-claim") allowClaim();
            if (message === "probe") process.send?.({ type: "probe", role, acquired: enteredCritical });
          });
          process.send?.({ type: "ready", role });
          await new Promise((resolve) => process.once("message", (message) => message === "go" && resolve()));
          try {
            const lock = await acquireFileLock(target, {
              retries: { retries: 500, factor: 1, minTimeout: 5, maxTimeout: 5 },
              stale: 2_000,
              reentrant: false,
            });
            enteredCritical = true;
            process.send?.({ type: "acquired", role });
            await new Promise((resolve) => process.once("message", (message) => message === "release" && resolve()));
            try {
              await lock.release();
              process.send?.({ type: "released", role });
            } catch (error) {
              process.send?.({ type: "release-error", role, code: error?.code ?? null, message: error?.message });
            }
          } catch (error) {
            process.send?.({ type: "error", role, code: error?.code ?? null, message: error?.message });
          }
        `;
        const children = ["a", "b"].map((role) => {
          const child = spawn(
            process.execPath,
            ["--import", "tsx", "--input-type=module", "-e", childScript, role, canonicalPath, lockPath],
            { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
          );
          return { child, messages: childMessages(child), exit: once(child, "exit") };
        });
        let active = 0;
        let maxActive = 0;
        const markAcquired = () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
        };
        try {
          await Promise.all(children.map(({ messages }) => messages.next("ready")));
          const staleObservations = children.map(({ messages }) => messages.next("saw-stale"));
          for (const { child } of children) {
            child.send("go");
          }
          await Promise.all(staleObservations);

          children[0].child.send("allow-claim");
          expect((await children[0].messages.next("claim-result")).code).toBeNull();
          await children[0].messages.next("claim-cleaned");
          await children[0].messages.next("acquired");
          markAcquired();
          const successorOwner = await fs.readFile(ownerPath, "utf-8");

          children[1].child.send("allow-claim");
          expect((await children[1].messages.next("claim-result")).code).toBeNull();
          await children[1].messages.next("claim-cleaned");
          children[1].child.send("probe");
          await expect(children[1].messages.next("probe")).resolves.toMatchObject({
            acquired: false,
          });
          expect(maxActive).toBe(1);
          expect(await fs.readFile(ownerPath, "utf-8")).toBe(successorOwner);
          await expect(fs.stat(`${lockPath}.reclaim`)).rejects.toThrow();
          await expect(
            acquireFileLock(configPath, { ...noRetryFileLockOptions, reentrant: false }),
          ).rejects.toMatchObject({ code: "ELOCKED" });

          children[0].child.send("release");
          await children[0].messages.next("released");
          active -= 1;
          await children[1].messages.next("acquired");
          markAcquired();
          expect(maxActive).toBe(1);
          children[1].child.send("release");
          await children[1].messages.next("released");
          active -= 1;
        } finally {
          for (const { child } of children) {
            if (child.connected) {
              child.send("allow-claim");
              child.send("release");
              child.disconnect();
            }
            if (child.exitCode === null && child.signalCode === null) {
              child.kill();
            }
          }
          await Promise.all(children.map(({ exit }) => exit.catch(() => undefined)));
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not reclaim a live owner whose lock-directory mtime was forced stale",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lock = await acquireFileLock(configPath, {
          ...noRetryFileLockOptions,
          stale: 60_000,
        });
        const ownerPath = lock.lockPath;
        const ownerRaw = await fs.readFile(ownerPath, "utf-8");
        await fs.utimes(lock.lockPath, new Date(0), new Date(0));

        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const childScript = `
          import fsPromises from "node:fs/promises";
          const target = process.argv[1];
          const expectedLockPath = process.argv[2];
          let claimed = false;
          const realLink = fsPromises.link.bind(fsPromises);
          fsPromises.link = async (from, to) => {
            if (String(from) === expectedLockPath && String(to) === expectedLockPath + ".reclaim") {
              claimed = true;
            }
            return await realLink(from, to);
          };
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?live-owner");
          try {
            const contender = await acquireFileLock(target, {
              retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
              stale: 1_000,
              reentrant: false,
            });
            await contender.release();
            process.send?.({ type: "result", code: null, claimed });
          } catch (error) {
            process.send?.({ type: "result", code: error?.code ?? null, claimed });
          }
        `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript, canonicalPath, lock.lockPath],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
        );
        const childExit = once(child, "exit");
        const messages = childMessages(child);
        try {
          await expect(messages.next("result")).resolves.toMatchObject({
            code: "ELOCKED",
            claimed: false,
          });
          expect(await fs.readFile(ownerPath, "utf-8")).toBe(ownerRaw);
        } finally {
          if (child.connected) {
            child.disconnect();
          }
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
          }
          await childExit.catch(() => undefined);
          await lock.release();
        }
      });
    },
  );

  for (const barrierState of ["main-and-barrier", "barrier-only"] as const) {
    it.skipIf(process.platform === "win32")(`recovers a stale dead-owner ${barrierState} reclaim state`, async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const barrierPath = `${lockPath}.reclaim`;
        const staleOwner = {
          version: 2,
          generation: crypto.randomUUID(),
          hostname: os.hostname(),
          pid: 2_147_483_647,
          processStartTime: null,
          createdAt: 0,
        };
        await fs.writeFile(lockPath, JSON.stringify(staleOwner), {
          encoding: "utf-8",
          flag: "wx",
        });
        await fs.link(lockPath, barrierPath);
        if (barrierState === "barrier-only") {
          await fs.unlink(lockPath);
        }
        const futureNow = Date.now() + 60_000;
        vi.spyOn(Date, "now").mockReturnValue(futureNow);

        const lock = await acquireFileLock(configPath, {
          retries: { retries: 2, factor: 1, minTimeout: 1, maxTimeout: 1 },
          stale: 1_000,
        });

        expect(lock.lockPath).toBe(lockPath);
        expect((await fs.stat(lockPath)).isFile()).toBe(true);
        await expect(fs.stat(barrierPath)).rejects.toThrow();
        await lock.release();
      });
    });
  }

  it.skipIf(process.platform === "win32")(
    "does not restore or delete a stale-looking barrier while its owner is still releasing",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const barrierPath = `${lockPath}.reclaim`;
        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const childScript = `
          import fsPromises from "node:fs/promises";
          const expectedMain = process.argv[2];
          const realUnlink = fsPromises.unlink.bind(fsPromises);
          let resumeRelease;
          const releaseResumed = new Promise((resolve) => { resumeRelease = resolve; });
          let paused = false;
          fsPromises.unlink = async (candidate) => {
            await realUnlink(candidate);
            if (!paused && String(candidate) === expectedMain) {
              paused = true;
              process.send?.({ type: "main-unlinked" });
              await releaseResumed;
            }
          };
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?live-barrier-release");
          const lock = await acquireFileLock(process.argv[1], {
            retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 120_000,
          });
          process.on("message", (message) => {
            if (message === "release") void lock.release().then(
              () => process.send?.({ type: "released" }),
              (error) => process.send?.({ type: "release-error", code: error?.code ?? null, message: error?.message }),
            );
            if (message === "resume") resumeRelease();
          });
          process.send?.({ type: "acquired" });
        `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript, canonicalPath, lockPath],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
        );
        const childExit = once(child, "exit");
        const messages = childMessages(child);
        try {
          await messages.next("acquired");
          child.send("release");
          await messages.next("main-unlinked");
          await expect(fs.stat(lockPath)).rejects.toThrow();
          const barrierRaw = await fs.readFile(barrierPath, "utf-8");
          const barrierIdentity = await fileIdentity(barrierPath);
          const futureNow = Date.now() + 300_000;
          const dateSpy = vi.spyOn(Date, "now").mockReturnValue(futureNow);

          await expect(
            acquireFileLock(configPath, {
              retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
              stale: 1_000,
            }),
          ).rejects.toMatchObject({ code: "ELOCKED" });

          expect(await fs.readFile(barrierPath, "utf-8")).toBe(barrierRaw);
          expect(await fileIdentity(barrierPath)).toEqual(barrierIdentity);
          await expect(fs.stat(lockPath)).rejects.toThrow();
          dateSpy.mockRestore();

          child.send("resume");
          await messages.next("released");
          await expect(fs.stat(lockPath)).rejects.toThrow();
          await expect(fs.stat(barrierPath)).rejects.toThrow();
          const successor = await acquireFileLock(configPath, noRetryFileLockOptions);
          await successor.release();
        } finally {
          if (child.connected) {
            child.send("resume");
            child.disconnect();
          }
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
          }
          await childExit.catch(() => undefined);
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a stale barrier-only record untouched while its remote owner is merely late",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const barrierPath = `${lockPath}.reclaim`;
        const unknownOwner = {
          version: 2,
          generation: crypto.randomUUID(),
          hostname: "unknown-remote-owner.invalid",
          pid: 2_147_483_647,
          processStartTime: null,
          createdAt: 0,
        };
        await fs.writeFile(lockPath, JSON.stringify(unknownOwner), {
          encoding: "utf-8",
          flag: "wx",
        });
        await fs.link(lockPath, barrierPath);
        await fs.unlink(lockPath);
        const barrierRaw = await fs.readFile(barrierPath, "utf-8");
        const barrierIdentity = await fileIdentity(barrierPath);
        // Past the stale window, inside the remote silence allowance (4x).
        const futureNow = Date.now() + 3_000;
        vi.spyOn(Date, "now").mockReturnValue(futureNow);

        await expect(
          acquireFileLock(configPath, {
            retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 1_000,
          }),
        ).rejects.toMatchObject({ code: "ELOCKED" });

        await expect(fs.stat(lockPath)).rejects.toThrow();
        expect(await fs.readFile(barrierPath, "utf-8")).toBe(barrierRaw);
        expect(await fileIdentity(barrierPath)).toEqual(barrierIdentity);
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "resolves a barrier-only record a dead pod left behind once its silence is long enough",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const barrierPath = `${lockPath}.reclaim`;
        const deadPod = {
          version: 2,
          generation: crypto.randomUUID(),
          hostname: "replaced-pod.invalid",
          pid: 2_147_483_647,
          processStartTime: null,
          createdAt: 0,
        };
        await fs.writeFile(lockPath, JSON.stringify(deadPod), {
          encoding: "utf-8",
          flag: "wx",
        });
        await fs.link(lockPath, barrierPath);
        await fs.unlink(lockPath);
        // Age the record by moving the clock, not the file: utimes resets ctime
        // to now, and the barrier's staleness reads ctime (red on the hosted
        // 0.3.219 battery, green on the dev box by filesystem luck).
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_000);

        const lock = await acquireFileLock(configPath, {
          retries: { retries: 3, factor: 1, minTimeout: 1, maxTimeout: 1 },
          stale: 1_000,
        });
        const owner = JSON.parse(await fs.readFile(lockPath, "utf-8")) as { hostname: string };
        expect(owner.hostname).toBe(os.hostname());
        await expect(fs.stat(barrierPath)).rejects.toThrow();
        await lock.release();
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a complete reclaimable owner when a process dies after the atomic main link",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const childScript = `
          import fsPromises from "node:fs/promises";
          const expectedMain = process.argv[2];
          const realLink = fsPromises.link.bind(fsPromises);
          fsPromises.link = async (from, to) => {
            await realLink(from, to);
            if (String(to) === expectedMain && String(from).includes(".candidate-")) {
              await new Promise((resolve) => process.send?.({ type: "main-linked" }, resolve));
              process.exit(87);
            }
          };
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?die-before-owner");
          await acquireFileLock(process.argv[1], {
            retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 1_000,
          });
        `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript, canonicalPath, lockPath],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
        );
        const childExit = once(child, "exit");
        try {
          await childMessages(child).next("main-linked");
          const [exitCode] = await childExit;
          expect(exitCode).toBe(87);
          expect((await fs.stat(lockPath)).isFile()).toBe(true);
          expect(JSON.parse(await fs.readFile(lockPath, "utf-8"))).toMatchObject({ version: 2 });
          const futureNow = Date.now() + 60_000;
          vi.spyOn(Date, "now").mockReturnValue(futureNow);

          const recovered = await acquireFileLock(configPath, {
            retries: { retries: 2, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 1_000,
          });
          await recovered.release();
          expect(
            (await fs.readdir(path.dirname(lockPath))).filter((entry) =>
              entry.startsWith(`${path.basename(lockPath)}.candidate-`),
            ),
          ).toEqual([]);
        } finally {
          if (child.connected) {
            child.disconnect();
          }
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            await childExit.catch(() => undefined);
          }
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "recovers a barrier-only state when a process dies between the two release unlinks",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const childScript = `
          import fsPromises from "node:fs/promises";
          const expectedMain = process.argv[2];
          const realUnlink = fsPromises.unlink.bind(fsPromises);
          fsPromises.unlink = async (candidate) => {
            await realUnlink(candidate);
            if (String(candidate) === expectedMain) {
              await new Promise((resolve) => process.send?.({ type: "main-unlinked" }, resolve));
              process.exit(88);
            }
          };
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?die-during-release");
          const lock = await acquireFileLock(process.argv[1], {
            retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 1_000,
          });
          process.send?.({ type: "acquired" });
          await new Promise((resolve) => process.once("message", (message) => message === "release" && resolve()));
          await lock.release();
        `;
        const child = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", childScript, canonicalPath, lockPath],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
        );
        const childExit = once(child, "exit");
        const messages = childMessages(child);
        try {
          await messages.next("acquired");
          child.send("release");
          await messages.next("main-unlinked");
          const [exitCode] = await childExit;
          expect(exitCode).toBe(88);
          await expect(fs.stat(lockPath)).rejects.toThrow();
          expect((await fs.stat(`${lockPath}.reclaim`)).isFile()).toBe(true);
          const futureNow = Date.now() + 60_000;
          vi.spyOn(Date, "now").mockReturnValue(futureNow);

          const recovered = await acquireFileLock(configPath, {
            retries: { retries: 2, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 1_000,
          });
          await recovered.release();
        } finally {
          if (child.connected) {
            child.disconnect();
          }
          if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            await childExit.catch(() => undefined);
          }
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not let a displaced owner's first late release remove its successor",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ configPath }) => {
        const canonicalPath = await fs.realpath(configPath);
        const lockPath = resolveFileLockPath(canonicalPath);
        const fileLockModuleUrl = pathToFileURL(path.resolve("src/plugin-sdk/file-lock.ts")).href;
        const holderScript = `
          const target = process.argv[1];
          const { acquireFileLock } = await import(${JSON.stringify(fileLockModuleUrl)} + "?displaced-holder");
          const lock = await acquireFileLock(target, {
            retries: { retries: 0, factor: 1, minTimeout: 1, maxTimeout: 1 },
            stale: 120_000,
            reentrant: false,
          });
          process.send?.({ type: "acquired" });
          await new Promise((resolve) => process.once("message", (message) => message === "release" && resolve()));
          try {
            await lock.release();
            process.send?.({ type: "released" });
          } catch (error) {
            process.send?.({ type: "release-error", code: error?.code ?? null, message: error?.message });
          }
        `;
        const holder = spawn(
          process.execPath,
          ["--import", "tsx", "--input-type=module", "-e", holderScript, canonicalPath],
          { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"] },
        );
        const holderExit = once(holder, "exit");
        const holderMessages = childMessages(holder);
        try {
          await holderMessages.next("acquired");
          const displacedPath = `${lockPath}.displaced`;
          await fs.rename(lockPath, displacedPath);
          await fs.rm(displacedPath, { recursive: true, force: true });

          const successor = await acquireFileLock(configPath, {
            ...noRetryFileLockOptions,
            stale: 120_000,
          });
          const successorOwnerPath = lockPath;
          const successorOwner = await fs.readFile(successorOwnerPath, "utf-8");

          holder.send("release");
          await expect(holderMessages.next("release-error")).resolves.toMatchObject({
            code: "ECOMPROMISED",
          });
          expect((await fs.stat(lockPath)).isFile()).toBe(true);
          expect(await fs.readFile(successorOwnerPath, "utf-8")).toBe(successorOwner);
          await expect(
            acquireFileLock(configPath, { ...noRetryFileLockOptions, reentrant: false }),
          ).rejects.toMatchObject({ code: "ELOCKED" });

          await successor.release();
          const afterSuccessor = await acquireFileLock(configPath, noRetryFileLockOptions);
          await afterSuccessor.release();
        } finally {
          if (holder.connected) {
            holder.send("release");
            holder.disconnect();
          }
          if (holder.exitCode === null && holder.signalCode === null) {
            holder.kill();
          }
          await holderExit.catch(() => undefined);
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "preserves a config symlink and treats its target as the same lease path",
    async () => {
      await withFixture({ initialRaw: "{}\n" }, async ({ root, configPath, env }) => {
        const aliasPath = path.join(root, "player-one-alias.json");
        await fs.symlink(configPath, aliasPath);
        const aliasIo = createConfigIO({
          configPath: aliasPath,
          env: { ...env, PLAYER_ONE_CONFIG_PATH: aliasPath },
          homedir: () => root,
          logger: quietLogger,
        });
        const read = await aliasIo.readConfigFileSnapshotForWrite();

        await withConfigWriteLease({ configPath, timeoutMs: 1_000 }, async (lease) => {
          await withConfigWriteLease({ configPath: aliasPath, lease }, async (nestedLease) => {
            expect(nestedLease).toBe(lease);
            await aliasIo.writeConfigFile(currentCandidate(read), {
              ...read.writeOptions,
              configWriteLease: nestedLease,
            });
          });
        });

        expect((await fs.lstat(aliasPath)).isSymbolicLink()).toBe(true);
        expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);
        expect((await readPersistedConfig(aliasPath)).gateway?.port).toBe(18790);
      });
    },
  );
});

describe("config transaction source graph", () => {
  it("detects a same-size, same-mtime external root edit that preserves old metadata", async () => {
    const initialRaw = jsonRaw({
      meta: {
        lastTouchedVersion: "0.0.0",
        lastTouchedAt: "2026-08-19T00:00:00.000Z",
      },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    expect(Buffer.byteLength(externalRaw)).toBe(Buffer.byteLength(initialRaw));
    await withFixture({ initialRaw, cache: true }, async ({ io, configPath }) => {
      const fixedTime = new Date("2026-08-19T00:00:00.000Z");
      await fs.utimes(configPath, fixedTime, fixedTime);
      const read = await io.readConfigFileSnapshotForWrite();

      await fs.writeFile(configPath, externalRaw, "utf-8");
      await fs.utimes(configPath, fixedTime, fixedTime);
      const stat = await fs.stat(configPath);
      expect(stat.size).toBe(Buffer.byteLength(initialRaw));
      expect(Math.abs(stat.mtimeMs - fixedTime.getTime())).toBeLessThan(2);

      await expectConfigConflict(io.writeConfigFile(currentCandidate(read), read.writeOptions));
      expect(await fs.readFile(configPath, "utf-8")).toBe(externalRaw);
    });
  });

  it("rechecks identity after validation and before replacing the root", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw }, async ({ root, configPath, env }) => {
      const hookedFs = createFsWithTempWriteHook({
        configPath,
        beforeFirstTempWrite: async () => {
          await fs.writeFile(configPath, externalRaw, "utf-8");
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();

      await expectConfigConflict(io.writeConfigFile(currentCandidate(read), read.writeOptions));

      expect(await fs.readFile(configPath, "utf-8")).toBe(externalRaw);
      const artifactNames = Object.keys(await snapshotArtifacts(root));
      expect(artifactNames.some((name) => name.endsWith(".tmp"))).toBe(false);
      expect(artifactNames.some((name) => name.includes("backup"))).toBe(false);
    });
  });

  it("detects a same-size include-only semantic edit", async () => {
    const rootRaw = jsonRaw({ $include: "./included.json" });
    const initialInclude = jsonRaw({ logging: { level: "info" } });
    const externalInclude = initialInclude.replace('"info"', '"warn"');
    expect(Buffer.byteLength(externalInclude)).toBe(Buffer.byteLength(initialInclude));
    await withFixture({ initialRaw: rootRaw }, async ({ root, configPath, io }) => {
      const includePath = path.join(root, "included.json");
      const fixedTime = new Date("2026-08-19T00:00:00.000Z");
      await fs.writeFile(includePath, initialInclude, "utf-8");
      await fs.utimes(includePath, fixedTime, fixedTime);
      const read = await io.readConfigFileSnapshotForWrite();

      await fs.writeFile(includePath, externalInclude, "utf-8");
      await fs.utimes(includePath, fixedTime, fixedTime);
      const stat = await fs.stat(includePath);
      expect(stat.size).toBe(Buffer.byteLength(initialInclude));
      expect(Math.abs(stat.mtimeMs - fixedTime.getTime())).toBeLessThan(2);
      await expectConfigConflict(io.writeConfigFile(currentCandidate(read), read.writeOptions));

      expect(await fs.readFile(configPath, "utf-8")).toBe(rootRaw);
      expect(await fs.readFile(includePath, "utf-8")).toBe(externalInclude);
    });
  });

  it("distinguishes a missing include source from an existing zero-byte source", async () => {
    const rootRaw = jsonRaw({ $include: "./included.json" });
    await withFixture({ initialRaw: rootRaw }, async ({ root, configPath, io }) => {
      const includePath = path.join(root, "included.json");
      const missingRead = await io.readConfigFileSnapshotForWrite();
      await fs.writeFile(includePath, "", "utf-8");

      await expectConfigConflict(io.writeConfigFile({}, missingRead.writeOptions));
      expect(await fs.readFile(configPath, "utf-8")).toBe(rootRaw);
      expect(await fs.readFile(includePath, "utf-8")).toBe("");
    });

    await withFixture({ initialRaw: rootRaw }, async ({ root, configPath, io }) => {
      const includePath = path.join(root, "included.json");
      await fs.writeFile(includePath, "", "utf-8");
      const emptyRead = await io.readConfigFileSnapshotForWrite();
      await fs.rm(includePath);

      await expectConfigConflict(io.writeConfigFile({}, emptyRead.writeOptions));
      expect(await fs.readFile(configPath, "utf-8")).toBe(rootRaw);
      await expect(fs.stat(includePath)).rejects.toThrow();
    });
  });

  it("detects an authoritative agent-file-only edit", async () => {
    await withFixture({ initialRaw: "{}\n", agentFilesMode: "only" }, async ({ root, configPath, io }) => {
      const original = await writeAgentFile(root, "helper", "Alpha");
      const fixedTime = new Date("2026-08-19T00:00:00.000Z");
      await fs.utimes(original.path, fixedTime, fixedTime);
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = withGatewayPort(io.loadConfig(), 18790);
      const externalRaw = original.raw.replace("Alpha", "Bravo");
      expect(Buffer.byteLength(externalRaw)).toBe(Buffer.byteLength(original.raw));

      await fs.writeFile(original.path, externalRaw, "utf-8");
      await fs.utimes(original.path, fixedTime, fixedTime);
      const stat = await fs.stat(original.path);
      expect(stat.size).toBe(Buffer.byteLength(original.raw));
      expect(Math.abs(stat.mtimeMs - fixedTime.getTime())).toBeLessThan(2);
      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(await fs.readFile(configPath, "utf-8")).toBe("{}\n");
      expect(await fs.readFile(original.path, "utf-8")).toBe(externalRaw);
    });
  });

  it("detects an external agent edit between the stage check and first mutation", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const originalAgent = await writeAgentFile(root, "helper", "Alpha");
      const externalRaw = originalAgent.raw.replace("Alpha", "Bravo");
      let injected = false;
      const hookedFs = createFsWithAgentTempWriteHook({
        agentPath: originalAgent.path,
        beforeFirstAgentTempWrite: () => {
          injected = true;
          fsSync.writeFileSync(originalAgent.path, externalRaw, "utf-8");
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
      if (!helper) {
        throw new Error("helper agent missing from fixture");
      }
      helper.name = "Charlie";

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(injected).toBe(true);
      expect(await fs.readFile(configPath, "utf-8")).toBe(initialRaw);
      expect(await fs.readFile(originalAgent.path, "utf-8")).toBe(externalRaw);
      expect(Object.keys(await snapshotArtifacts(root)).some((name) => name.endsWith(".tmp"))).toBe(false);
    });
  });

  it("does not bless an external edit to a later agent after the first agent is staged", async () => {
    const initialRaw = jsonRaw({
      agents: {
        list: [
          { id: "alpha", name: "Alpha" },
          { id: "bravo", name: "Bravo" },
        ],
      },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const alphaFile = await writeAgentFile(root, "alpha", "Alpha");
      const bravoFile = await writeAgentFile(root, "bravo", "Bravo");
      const externalBravoRaw = bravoFile.raw.replace("Bravo", "External Bravo");
      let injected = false;
      let externalBravoIdentity: Awaited<ReturnType<typeof fileIdentity>> | undefined;
      const hookedFs = new Proxy(fsSync, {
        get(target, property, receiver) {
          if (property === "renameSync") {
            return (source: fsSync.PathLike, destination: fsSync.PathLike) => {
              const result = target.renameSync(source, destination);
              if (!injected && path.resolve(String(destination)) === path.resolve(alphaFile.path)) {
                injected = true;
                target.writeFileSync(bravoFile.path, externalBravoRaw, "utf-8");
                const stat = target.statSync(bravoFile.path, { bigint: true });
                externalBravoIdentity = {
                  ino: stat.ino,
                  mtimeNs: stat.mtimeNs,
                  size: stat.size,
                };
              }
              return result;
            };
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      const alpha = candidate.agents?.list?.find((entry) => entry.id === "alpha");
      const bravo = candidate.agents?.list?.find((entry) => entry.id === "bravo");
      if (!alpha || !bravo) {
        throw new Error("agent fixtures missing from composed config");
      }
      alpha.name = "Candidate Alpha";
      bravo.name = "Candidate Bravo";

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(injected).toBe(true);
      expect(externalBravoIdentity).toBeDefined();
      expect(await fs.readFile(configPath, "utf-8")).toBe(initialRaw);
      expect(await fs.readFile(alphaFile.path, "utf-8")).toBe(alphaFile.raw);
      expect(await fs.readFile(bravoFile.path, "utf-8")).toBe(externalBravoRaw);
      expect(await fileIdentity(bravoFile.path)).toEqual(externalBravoIdentity);
      expect(Object.keys(await snapshotArtifacts(root)).some((name) => name.endsWith(".tmp"))).toBe(false);
    });
  });

  it("preserves a file-only agent during an unrelated dual-mode config write", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "root-agent", name: "Root Agent" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, io }) => {
      await writeAgentFile(root, "root-agent", "Root Agent");
      const fileOnlyAgent = await writeAgentFile(root, "file-only", "File Only");
      const fileOnlyIdentity = await fileIdentity(fileOnlyAgent.path);
      const read = await io.readConfigFileSnapshotForWrite();
      const rootOnlyCandidate = structuredClone(read.snapshot.parsed) as PlayerOneConfig;
      rootOnlyCandidate.logging = { level: "debug" };

      await io.writeConfigFile(rootOnlyCandidate, read.writeOptions);

      expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
      expect(await fs.readFile(fileOnlyAgent.path, "utf-8")).toBe(fileOnlyAgent.raw);
      expect(await fileIdentity(fileOnlyAgent.path)).toEqual(fileOnlyIdentity);
      await expect(fs.stat(path.join(root, "agents", "file-only", ".deleted"))).rejects.toThrow();
    });
  });

  it("detects a new agent deletion tombstone in the source identity", async () => {
    await withFixture({ initialRaw: "{}\n", agentFilesMode: "only" }, async ({ root, configPath, env, io }) => {
      await writeAgentFile(root, "helper", "Helper");
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = withGatewayPort(io.loadConfig(), 18790);

      writeAgentDeletionTombstone("helper", env);
      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(await fs.readFile(configPath, "utf-8")).toBe("{}\n");
      await expect(fs.stat(path.join(root, "agents", "helper", ".deleted"))).resolves.toBeTruthy();
    });
  });
});

describe("config transaction side-effect boundary", () => {
  it("does not recover or mutate an invalid live root while preparing a normal write", async () => {
    const invalidRaw = "{ definitely broken\n";
    const backupRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw: invalidRaw }, async ({ root, configPath, io }) => {
      await fs.writeFile(`${configPath}.bak`, backupRaw, "utf-8");
      const before = await snapshotArtifacts(root);
      const read = await io.readConfigFileSnapshotForWrite();
      expect(read.snapshot.valid).toBe(false);
      expect(read.snapshot.raw).toBe(invalidRaw);
      const invalidCandidate: PlayerOneConfig = {
        bindings: "not-an-array" as unknown as PlayerOneConfig["bindings"],
      };

      await expect(io.writeConfigFile(invalidCandidate, read.writeOptions)).rejects.toThrow(
        /config validation failed/iu,
      );

      expect(await snapshotArtifacts(root)).toEqual(before);
      expect(await fs.readFile(configPath, "utf-8")).toBe(invalidRaw);
      expect(await fs.readFile(`${configPath}.bak`, "utf-8")).toBe(backupRaw);
    });
  });

  it("rechecks boot recovery under the lease instead of overwriting a concurrent repair", async () => {
    const invalidRaw = "{ definitely broken\n";
    const backupRaw = jsonRaw({ gateway: { port: 18000 } });
    await withFixture({ initialRaw: invalidRaw }, async ({ root, configPath, env }) => {
      await fs.writeFile(`${configPath}.bak`, backupRaw, "utf-8");
      let signalObserved!: () => void;
      const observedInvalidRead = new Promise<void>((resolve) => {
        signalObserved = resolve;
      });
      const recoveryEnv = { ...env, PLAYER_ONE_CONFIG_RECOVERY: "1" };
      const recoveryIo = createConfigIO({
        configPath,
        env: recoveryEnv,
        fs: createFsWithConfigReadSignal({
          configPath,
          expectedRaw: invalidRaw,
          onObserved: signalObserved,
        }),
        homedir: () => root,
        logger: quietLogger,
      });
      let bootRead: ReturnType<typeof recoveryIo.readGatewayBootConfigSnapshot> | undefined;

      await withConfigWriteLease({ configPath, label: "repair-fixture" }, async (lease) => {
        bootRead = recoveryIo.readGatewayBootConfigSnapshot();
        await observedInvalidRead;
        const repairRead = await recoveryIo.readConfigFileSnapshotForWrite();
        await recoveryIo.writeConfigFile(withGatewayPort({}, 18790), {
          ...repairRead.writeOptions,
          configWriteLease: lease,
        });
      });

      if (!bootRead) {
        throw new Error("boot recovery fixture did not start");
      }
      const recovered = await bootRead;
      expect(recovered.valid).toBe(true);
      expect(recovered.config.gateway?.port).toBe(18790);
      expect((await readPersistedConfig(configPath)).gateway?.port).toBe(18790);
      expect((await readPersistedConfig(configPath)).gateway?.port).not.toBe(18000);
    });
  });

  it("aborts boot recovery when an uncooperative repair lands before the backup swap", async () => {
    const invalidRaw = "{ definitely broken\n";
    const backupRaw = jsonRaw({ gateway: { port: 18000 } });
    const repairedRaw = jsonRaw({ gateway: { port: 18790 } });
    await withFixture({ initialRaw: invalidRaw }, async ({ root, configPath, env }) => {
      await fs.writeFile(`${configPath}.bak`, backupRaw, "utf-8");
      const hooked = createFsWithRecoveryTempHook({ configPath, repairedRaw });
      const recoveryIo = createConfigIO({
        configPath,
        env: { ...env, PLAYER_ONE_CONFIG_RECOVERY: "1" },
        fs: hooked.fsModule,
        homedir: () => root,
        logger: quietLogger,
      });

      const bootSnapshot = await recoveryIo.readGatewayBootConfigSnapshot();

      expect(hooked.injected()).toBe(true);
      expect(bootSnapshot.valid).toBe(true);
      expect(bootSnapshot.config.gateway?.port).toBe(18790);
      expect(await fs.readFile(configPath, "utf-8")).toBe(repairedRaw);
      expect(await fs.readFile(`${configPath}.bak`, "utf-8")).toBe(backupRaw);
      const siblings = await fs.readdir(root);
      expect(siblings.some((entry) => entry.includes(".broken."))).toBe(false);
      expect(siblings).not.toContain("config-recovery.log");
      expect(siblings.some((entry) => entry.endsWith(".recover.tmp"))).toBe(false);
    });
  });

  it("leaves the existing backup ring untouched when predecessor temp persistence fails", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ root, configPath, env }) => {
      const primaryBackup = "primary-backup\n";
      const olderBackup = "older-backup\n";
      await fs.writeFile(`${configPath}.bak`, primaryBackup, "utf-8");
      await fs.writeFile(`${configPath}.bak.1`, olderBackup, "utf-8");
      const injected = createFsWithBackupTempFailure({
        configPath,
        error: new Error("backup predecessor fixture failure"),
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: injected.fsModule,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(read.snapshot.config);
      candidate.logging = { level: "debug" };

      await io.writeConfigFile(candidate, read.writeOptions);

      expect(injected.failureCount()).toBe(1);
      expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
      expect(await fs.readFile(`${configPath}.bak`, "utf-8")).toBe(primaryBackup);
      expect(await fs.readFile(`${configPath}.bak.1`, "utf-8")).toBe(olderBackup);
      expect(Object.keys(await snapshotArtifacts(root)).some((name) => name.includes(".previous."))).toBe(false);
    });
  });

  it("rolls back staged agent-file changes when the final identity check conflicts", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const originalAgent = await writeAgentFile(root, "helper", "Alpha");
      let stagedAgentRenames = 0;
      const hookedFs = createFsWithTempWriteHook({
        configPath,
        beforeFirstTempWrite: async () => {
          await fs.writeFile(configPath, externalRaw, "utf-8");
        },
        onRenameSync: (_source, destination) => {
          if (path.resolve(String(destination)) === path.resolve(originalAgent.path)) {
            stagedAgentRenames += 1;
          }
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
      if (!helper) {
        throw new Error("helper agent missing from fixture");
      }
      helper.name = "Bravo";

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(stagedAgentRenames).toBeGreaterThan(0);
      expect(await fs.readFile(configPath, "utf-8")).toBe(externalRaw);
      expect(await fs.readFile(originalAgent.path, "utf-8")).toBe(originalAgent.raw);
      await expect(fs.stat(path.join(root, "agents", "helper", ".deleted"))).rejects.toThrow();
      const artifactNames = Object.keys(await snapshotArtifacts(root));
      expect(artifactNames.some((name) => name.endsWith(".tmp"))).toBe(false);
      expect(artifactNames.some((name) => name.includes("backup"))).toBe(false);
    });
  });

  it("rolls back an explicit agent deletion including its tombstone and profile", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const originalAgent = await writeAgentFile(root, "helper", "Alpha");
      const profilePath = path.join(root, "agents", "helper", "profile.json");
      const profileRaw = jsonRaw({ displayName: "Helper Profile" });
      await fs.writeFile(profilePath, profileRaw, "utf-8");
      let tombstoneRenames = 0;
      const tombstonePath = path.join(root, "agents", "helper", ".deleted");
      const hookedFs = createFsWithTempWriteHook({
        configPath,
        beforeFirstTempWrite: async () => {
          await fs.writeFile(configPath, externalRaw, "utf-8");
        },
        onRenameSync: (_source, destination) => {
          if (path.resolve(String(destination)) === path.resolve(tombstonePath)) {
            tombstoneRenames += 1;
          }
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      candidate.agents = { ...candidate.agents, list: [] };

      await expectConfigConflict(
        io.writeConfigFile(candidate, {
          ...read.writeOptions,
          agentFileDeleteIds: ["helper"],
        }),
      );

      expect(tombstoneRenames).toBeGreaterThan(0);
      expect(await fs.readFile(configPath, "utf-8")).toBe(externalRaw);
      expect(await fs.readFile(originalAgent.path, "utf-8")).toBe(originalAgent.raw);
      expect(await fs.readFile(profilePath, "utf-8")).toBe(profileRaw);
      await expect(fs.stat(tombstonePath)).rejects.toThrow();
      expect(Object.keys(await snapshotArtifacts(root)).some((name) => name.endsWith(".tmp"))).toBe(false);
    });
  });

  it("does not rewrite an unchanged agent while rolling back another staged agent", async () => {
    const initialRaw = jsonRaw({
      agents: {
        list: [
          { id: "alpha", name: "Alpha" },
          { id: "bravo", name: "Bravo" },
        ],
      },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const alphaFile = await writeAgentFile(root, "alpha", "Alpha");
      const bravoFile = await writeAgentFile(root, "bravo", "Bravo");
      const bravoIdentity = await fileIdentity(bravoFile.path);
      const hookedFs = createFsWithTempWriteHook({
        configPath,
        beforeFirstTempWrite: async () => {
          await fs.writeFile(configPath, externalRaw, "utf-8");
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      const alpha = candidate.agents?.list?.find((entry) => entry.id === "alpha");
      if (!alpha) {
        throw new Error("alpha agent missing from fixture");
      }
      alpha.name = "Changed Alpha";

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(await fs.readFile(alphaFile.path, "utf-8")).toBe(alphaFile.raw);
      expect(await fs.readFile(bravoFile.path, "utf-8")).toBe(bravoFile.raw);
      expect(await fileIdentity(bravoFile.path)).toEqual(bravoIdentity);
    });
  });

  it("does not clobber an external agent edit that lands after staging", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    const externalRootRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const originalAgent = await writeAgentFile(root, "helper", "Alpha");
      const externalAgentRaw = originalAgent.raw.replace("Alpha", "Delta");
      let injected = false;
      const hookedFs = createFsWithTempWriteHook({
        configPath,
        beforeFirstTempWrite: async () => {
          injected = true;
          await fs.writeFile(originalAgent.path, externalAgentRaw, "utf-8");
          await fs.writeFile(configPath, externalRootRaw, "utf-8");
        },
      });
      const io = createConfigIO({
        configPath,
        env,
        fs: hookedFs,
        homedir: () => root,
        logger: quietLogger,
      });
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(io.loadConfig());
      const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
      if (!helper) {
        throw new Error("helper agent missing from fixture");
      }
      helper.name = "Charlie";

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(injected).toBe(true);
      expect(await fs.readFile(configPath, "utf-8")).toBe(externalRootRaw);
      expect(await fs.readFile(originalAgent.path, "utf-8")).toBe(externalAgentRaw);
    });
  });

  it("performs no mirror, backup, tombstone, temp, or refresh side effect on conflict", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    const externalRaw = initialRaw.replace('"info"', '"warn"');
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(loadConfig());
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        await fs.writeFile(configPath, externalRaw, "utf-8");
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const before = await snapshotArtifacts(root);

        await expectConfigConflict(writeConfigFile(candidate, read.writeOptions));

        expect(await snapshotArtifacts(root)).toEqual(before);
        expect(refresh).not.toHaveBeenCalled();
      });
    });
  });

  it("does not authorize an unrelated candidate from an ambient runtime source pair", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, env }) => {
      await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const runtimeConfig = loadConfig();
        setRuntimeConfigSnapshot(runtimeConfig, structuredClone(read.snapshot.config));
        const unrelatedNakedCandidate: PlayerOneConfig = {
          logging: { level: "debug" },
        };
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const before = await snapshotArtifacts(root);

        await expectConfigConflict(writeConfigFile(unrelatedNakedCandidate));

        expect(await snapshotArtifacts(root)).toEqual(before);
        expect(refresh).not.toHaveBeenCalled();
      });
    });
  });

  it("performs no mirror, backup, tombstone, temp, or refresh side effect on validation failure", async () => {
    const initialRaw = jsonRaw({ agents: { list: [{ id: "helper", name: "Alpha" }] } });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, env }) => {
      await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(loadConfig());
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        const invalidCandidate: PlayerOneConfig = {
          ...candidate,
          bindings: "not-an-array" as unknown as PlayerOneConfig["bindings"],
        };
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const before = await snapshotArtifacts(root);

        await expect(writeConfigFile(invalidCandidate, read.writeOptions)).rejects.toThrow(
          /config validation failed/iu,
        );

        expect(await snapshotArtifacts(root)).toEqual(before);
        expect(refresh).not.toHaveBeenCalled();
      });
    });
  });

  it("stops before agent staging when the physical lock directory disappears", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        candidate.logging = { level: "debug" };
        const before = await snapshotArtifacts(root);
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const lockPath = resolveFileLockPath(await fs.realpath(configPath));
        const realMkdir = fsSync.promises.mkdir.bind(fsSync.promises);
        let injected = false;
        const mkdirSpy = vi.spyOn(fsSync.promises, "mkdir").mockImplementation(async (...args) => {
          const result = await realMkdir(...args);
          if (!injected && path.resolve(String(args[0])) === path.resolve(path.dirname(configPath))) {
            injected = true;
            fsSync.rmSync(lockPath, { recursive: true, force: true });
          }
          return result;
        });

        await expect(writeConfigFile(candidate, read.writeOptions)).rejects.toMatchObject({
          code: "ECOMPROMISED",
        });

        expect(injected).toBe(true);
        expect(await snapshotArtifacts(root)).toEqual(before);
        expect(refresh).not.toHaveBeenCalled();
        mkdirSpy.mockRestore();
      });
    });
  });

  it("rolls back staged agents when a successor generation replaces the lock before root rename", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        candidate.logging = { level: "debug" };
        const originalAgent = await fs.readFile(path.join(root, "agents", "helper", "agent.json"), "utf-8");
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const lockPath = resolveFileLockPath(await fs.realpath(configPath));
        let successorOwnerRaw: string | undefined;
        const realWriteFile = fsSync.promises.writeFile.bind(fsSync.promises);
        let injected = false;
        const writeSpy = vi.spyOn(fsSync.promises, "writeFile").mockImplementation(async (...args) => {
          const result = await realWriteFile(...args);
          const destination = textFromUnknown(args[0]);
          const base = path.basename(destination);
          if (
            !injected &&
            path.dirname(destination) === path.dirname(configPath) &&
            base.startsWith(`${path.basename(configPath)}.`) &&
            base.endsWith(".tmp")
          ) {
            injected = true;
            successorOwnerRaw = replacePhysicalLockOwner(lockPath);
          }
          return result;
        });

        await expect(writeConfigFile(candidate, read.writeOptions)).rejects.toMatchObject({
          code: "ECOMPROMISED",
        });

        expect(injected).toBe(true);
        expect(successorOwnerRaw).toBeDefined();
        expect(await fs.readFile(configPath, "utf-8")).toBe(initialRaw);
        expect(await fs.readFile(path.join(root, "agents", "helper", "agent.json"), "utf-8")).toBe(originalAgent);
        expect(await fs.readFile(lockPath, "utf-8")).toBe(successorOwnerRaw);
        expect(
          Object.keys(await snapshotArtifacts(root)).some((name) => name.endsWith(".tmp") || name.includes("backup")),
        ).toBe(false);
        expect(refresh).not.toHaveBeenCalled();
        writeSpy.mockRestore();
        await fs.rm(lockPath, { recursive: true, force: true });
      });
    });
  });

  it("classifies a post-rename compromise as persisted and retries refresh without rewriting", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const agentFile = await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        candidate.logging = { level: "debug" };
        const options = read.writeOptions;
        const refresh = vi.fn(async () => true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const lockPath = resolveFileLockPath(await fs.realpath(configPath));
        let successorOwnerRaw: string | undefined;
        const realRename = fsSync.promises.rename.bind(fsSync.promises);
        let rootRenames = 0;
        const renameSpy = vi.spyOn(fsSync.promises, "rename").mockImplementation(async (...args) => {
          await realRename(...args);
          if (path.resolve(String(args[1])) === path.resolve(configPath)) {
            rootRenames += 1;
            successorOwnerRaw = replacePhysicalLockOwner(lockPath);
          }
        });

        let persistedFailure: unknown;
        try {
          await writeConfigFile(candidate, options);
        } catch (error) {
          persistedFailure = error;
        } finally {
          renameSpy.mockRestore();
        }

        expect(rootRenames).toBe(1);
        expect(persistedFailure).toMatchObject({
          code: "CONFIG_RUNTIME_REFRESH_FAILED",
          persisted: true,
        });
        expect((persistedFailure as Error).message).toMatch(/persisted|written/iu);
        expect(refresh).not.toHaveBeenCalled();
        expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
        expect(JSON.parse(await fs.readFile(agentFile.path, "utf-8"))).toMatchObject({
          agent: { id: "helper", name: "Bravo" },
        });
        expect(successorOwnerRaw).toBeDefined();
        expect(await fs.readFile(lockPath, "utf-8")).toBe(successorOwnerRaw);
        await fs.rm(lockPath, { force: true });
        const committedRootIdentity = await fileIdentity(configPath);
        const committedAgentIdentity = await fileIdentity(agentFile.path);
        const committedArtifacts = await snapshotArtifacts(root);

        await writeConfigFile(candidate, options);

        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith({
          sourceConfig: expect.objectContaining({ logging: { level: "debug" } }),
        });
        expect(await fileIdentity(configPath)).toEqual(committedRootIdentity);
        expect(await fileIdentity(agentFile.path)).toEqual(committedAgentIdentity);
        expect(await snapshotArtifacts(root)).toEqual(committedArtifacts);
      });
    });
  });

  it("classifies a direct factory post-rename compromise as persisted", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ root, configPath, io }) => {
      const read = await io.readConfigFileSnapshotForWrite();
      const candidate = structuredClone(read.snapshot.config);
      candidate.logging = { level: "debug" };
      const lockPath = resolveFileLockPath(await fs.realpath(configPath));
      let successorOwnerRaw: string | undefined;
      const realRename = fsSync.promises.rename.bind(fsSync.promises);
      let rootRenames = 0;
      const renameSpy = vi.spyOn(fsSync.promises, "rename").mockImplementation(async (...args) => {
        await realRename(...args);
        if (path.resolve(String(args[1])) === path.resolve(configPath)) {
          rootRenames += 1;
          successorOwnerRaw = replacePhysicalLockOwner(lockPath);
        }
      });

      let persistedFailure: unknown;
      try {
        await io.writeConfigFile(candidate, read.writeOptions);
      } catch (error) {
        persistedFailure = error;
      } finally {
        renameSpy.mockRestore();
      }

      expect(rootRenames).toBe(1);
      expect(persistedFailure).toMatchObject({ persisted: true });
      expect((persistedFailure as Error).message).toMatch(/persisted|written/iu);
      expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
      expect(successorOwnerRaw).toBeDefined();
      expect(await fs.readFile(lockPath, "utf-8")).toBe(successorOwnerRaw);
      await fs.rm(lockPath, { force: true });
      const committedIdentity = await fileIdentity(configPath);
      const committedArtifacts = await snapshotArtifacts(root);

      await expectConfigConflict(io.writeConfigFile(candidate, read.writeOptions));

      expect(await fileIdentity(configPath)).toEqual(committedIdentity);
      expect(await snapshotArtifacts(root)).toEqual(committedArtifacts);
    });
  });

  it("runs the runtime refresh after the lease is released, so another writer need not wait for it (#879)", async () => {
    // The refresh resolves secrets and applies channel changes behind the
    // hot-reload queue; held under the lease, every other writer waited for
    // it, and at boot one gave up. Now the lock is free while it runs, and the
    // write still returns only once it has.
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ configPath, env }) => {
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        candidate.logging = { level: "debug" };
        const lockPath = resolveFileLockPath(await fs.realpath(configPath));
        let otherWriterGotTheLock = false;
        const refresh = vi.fn(async () => {
          expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
          // The lock file is gone, and a second writer takes the lease at once.
          expect(fsSync.existsSync(lockPath)).toBe(false);
          await withConfigWriteLease({ configPath, label: "second-writer", timeoutMs: 200 }, async () => {
            otherWriterGotTheLock = true;
          });
          return true;
        });
        setRuntimeConfigSnapshotRefreshHandler({ refresh });

        await writeConfigFile(candidate, read.writeOptions);

        expect(refresh).toHaveBeenCalledTimes(1);
        expect(otherWriterGotTheLock).toBe(true);
      });
    });
  });

  it("runs a nested writer's refresh after the OUTER release, and the outer holder reports its failure", async () => {
    // A writer inside another's lease (mutateConfigFile, site_admin) must not
    // hold that lease through the refresh either. Its refresh waits for the
    // outermost release; the outer holder does not return before it, and a
    // refresh failure comes back from it, persisted.
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ configPath, env }) => {
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        candidate.logging = { level: "debug" };
        const refresh = vi.fn(async () => {
          throw new Error("refresh fixture failure");
        });
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        let refreshCallsWhenNestedReturned = -1;

        let outerFailure: unknown;
        try {
          await withConfigWriteLease({ configPath, label: "plugin-style-holder" }, async (lease) => {
            await writeConfigFile(candidate, { ...read.writeOptions, configWriteLease: lease });
            refreshCallsWhenNestedReturned = refresh.mock.calls.length;
          });
        } catch (error) {
          outerFailure = error;
        }

        expect(refreshCallsWhenNestedReturned).toBe(0);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(outerFailure).toMatchObject({ code: "CONFIG_RUNTIME_REFRESH_FAILED", persisted: true });
        expect((outerFailure as Error).message).toMatch(/runtime snapshot refresh failed/iu);
        expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
      });
    });
  });

  it("uses the commit receipt and reports refresh failure without a post-commit reread", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ root, configPath, env }) => {
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(read.snapshot.config);
        candidate.logging = { level: "debug" };
        const options = read.writeOptions;
        const refresh = vi
          .fn<(params: { sourceConfig: PlayerOneConfig }) => Promise<boolean>>()
          .mockRejectedValueOnce(new Error("refresh fixture failure"))
          .mockResolvedValueOnce(true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });
        const realRename = fsSync.promises.rename.bind(fsSync.promises);
        const realReadFileSync = fsSync.readFileSync.bind(fsSync);
        let rootCommitted = false;
        let rereadFaults = 0;
        const renameSpy = vi.spyOn(fsSync.promises, "rename").mockImplementation(async (...args) => {
          await realRename(...args);
          if (path.resolve(String(args[1])) === path.resolve(configPath)) {
            rootCommitted = true;
          }
        });
        const readSpy = vi.spyOn(fsSync, "readFileSync").mockImplementation((...args) => {
          if (rootCommitted && rereadFaults === 0 && path.resolve(String(args[0])) === path.resolve(configPath)) {
            rereadFaults += 1;
            throw new Error("post-commit reread fixture failure");
          }
          return realReadFileSync(...args);
        });

        let persistedFailure: unknown;
        try {
          await writeConfigFile(candidate, options);
        } catch (error) {
          persistedFailure = error;
        }
        renameSpy.mockRestore();
        readSpy.mockRestore();

        expect(rereadFaults).toBe(0);
        expect(persistedFailure).toMatchObject({
          name: "ConfigRuntimeRefreshError",
          code: "CONFIG_RUNTIME_REFRESH_FAILED",
          persisted: true,
        });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith({
          sourceConfig: expect.objectContaining({ logging: { level: "debug" } }),
        });
        expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
        const committedIdentity = await fileIdentity(configPath);
        const committedArtifacts = await snapshotArtifacts(root);

        await writeConfigFile(candidate, options);

        expect(refresh).toHaveBeenCalledTimes(2);
        expect(refresh).toHaveBeenLastCalledWith({
          sourceConfig: expect.objectContaining({ logging: { level: "debug" } }),
        });
        expect(await fileIdentity(configPath)).toEqual(committedIdentity);
        expect(await snapshotArtifacts(root)).toEqual(committedArtifacts);
      });
    });
  });

  it("tells the settings caches what a structural write committed, includes resolved, without a reread", async () => {
    const initialRaw = jsonRaw({ $include: "./included.json", logging: { level: "info" } });
    await withFixture({ initialRaw }, async ({ root, configPath, io }) => {
      const list = [{ id: "helper", name: "Alpha" }];
      await fs.writeFile(path.join(root, "included.json"), jsonRaw({ agents: { list } }), "utf-8");
      const nextRaw = jsonRaw({ $include: "./included.json", logging: { level: "debug" } });
      const told: Array<{ configPath: string; config: Record<string, unknown> }> = [];
      const listenerKey = Symbol("io.transaction.test committed listener");
      onConfigCommitted(listenerKey, (committedPath, config) => told.push({ configPath: committedPath, config }));
      const realReadFileSync = fsSync.readFileSync.bind(fsSync);
      let rereads = 0;
      const readSpy = vi.spyOn(fsSync, "readFileSync").mockImplementation((...args) => {
        const raw = realReadFileSync(...args);
        if (path.resolve(String(args[0])) === path.resolve(configPath) && String(raw) === nextRaw) {
          rereads += 1;
        }
        return raw;
      });
      try {
        await io.writeRawConfigStructuralTransaction({
          label: "committed-listener-test",
          mutate: () => ({ raw: nextRaw, result: undefined }),
        });
      } finally {
        readSpy.mockRestore();
        onConfigCommitted(listenerKey, () => {});
      }

      expect(await fs.readFile(configPath, "utf-8")).toBe(nextRaw);
      expect(rereads).toBe(0);
      expect(told).toEqual([{ configPath, config: { agents: { list }, logging: { level: "debug" } } }]);
    });
  });

  it("advances persisted identity before refresh and retries idempotently", async () => {
    const initialRaw = jsonRaw({
      agents: { list: [{ id: "helper", name: "Alpha" }] },
      logging: { level: "info" },
    });
    await withFixture({ initialRaw, agentFilesMode: "1" }, async ({ root, configPath, env }) => {
      const agentFile = await writeAgentFile(root, "helper", "Alpha");
      await withEnvAsync(env, async () => {
        const read = await readConfigFileSnapshotForWrite();
        const candidate = structuredClone(loadConfig());
        candidate.logging = { level: "debug" };
        const helper = candidate.agents?.list?.find((entry) => entry.id === "helper");
        if (!helper) {
          throw new Error("helper agent missing from fixture");
        }
        helper.name = "Bravo";
        const refresh = vi
          .fn<(params: { sourceConfig: PlayerOneConfig }) => Promise<boolean>>()
          .mockRejectedValueOnce(new Error("refresh fixture failure"))
          .mockResolvedValueOnce(true);
        setRuntimeConfigSnapshotRefreshHandler({ refresh });

        let refreshError: unknown;
        try {
          await writeConfigFile(candidate, read.writeOptions);
        } catch (error) {
          refreshError = error;
        }
        expect(refreshError).toMatchObject({ name: "ConfigRuntimeRefreshError" });
        expect((refreshError as Error).message).toMatch(/persisted|written/iu);
        expect((await readPersistedConfig(configPath)).logging?.level).toBe("debug");
        expect((await readConfigFileSnapshot()).config.logging?.level).toBe("debug");
        const afterPersistedFailure = await snapshotArtifacts(root);
        const rawAfterPersistedFailure = await fs.readFile(configPath, "utf-8");
        const rootIdentityAfterPersistedFailure = await fileIdentity(configPath);
        const agentIdentityAfterPersistedFailure = await fileIdentity(agentFile.path);

        await writeConfigFile(candidate, read.writeOptions);

        expect(refresh).toHaveBeenCalledTimes(2);
        expect(await fs.readFile(configPath, "utf-8")).toBe(rawAfterPersistedFailure);
        expect(await snapshotArtifacts(root)).toEqual(afterPersistedFailure);
        expect(await fileIdentity(configPath)).toEqual(rootIdentityAfterPersistedFailure);
        expect(await fileIdentity(agentFile.path)).toEqual(agentIdentityAfterPersistedFailure);
      });
    });
  });
});

describe("raw structural config transaction durability", () => {
  it("fsyncs the pending artifact and root before publishing the final artifact", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-structural-durability-"));
    const configPath = path.join(root, "1p.json");
    const stagedArtifactPath = path.join(root, "player-one-agents-backup.json.pending");
    const finalArtifactPath = path.join(root, "player-one-agents-backup.json");
    const events: string[] = [];
    await fs.writeFile(configPath, initialRaw, "utf-8");
    const fsModule = createDurabilityTrackingFs({
      configPath,
      stagedArtifactPath,
      finalArtifactPath,
      events,
    });
    const io = createConfigIO({
      configPath,
      env: {
        VITEST: "true",
        PLAYER_ONE_AGENT_FILES: "0",
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_CONFIG_RECOVERY: "0",
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        PLAYER_ONE_STATE_DIR: root,
      },
      fs: fsModule,
      homedir: () => root,
      logger: quietLogger,
    });
    try {
      const nextRaw = jsonRaw({ logging: { level: "debug" } });
      await io.writeRawConfigStructuralTransaction({
        label: "durability-order-test",
        mutate: () => ({
          raw: nextRaw,
          postCommitArtifact: {
            targetPath: finalArtifactPath,
            stagedPath: stagedArtifactPath,
            content: "durable standing backup\n",
          },
          result: undefined,
        }),
      });

      expect(await fs.readFile(configPath, "utf-8")).toBe(nextRaw);
      expect(await fs.readFile(finalArtifactPath, "utf-8")).toBe("durable standing backup\n");
      expectEventsInOrder(events, [
        "write:pending-tmp",
        "sync:pending-tmp",
        "rename:pending-tmp->pending",
        "sync:parent",
        "write:root-tmp",
        "sync:root-tmp",
        "rename:root-tmp->root",
        "sync:parent",
        "rename:pending->final",
        "sync:parent",
      ]);
    } finally {
      await resetFileLockStateForTest();
      resetConfigState();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("cleans the pending artifact and never publishes the final artifact on conflict", async () => {
    const initialRaw = jsonRaw({ logging: { level: "info" } });
    const winnerRaw = jsonRaw({ logging: { level: "warn" } });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-structural-conflict-"));
    const configPath = path.join(root, "1p.json");
    const stagedArtifactPath = path.join(root, "player-one-agents-backup.json.pending");
    const finalArtifactPath = path.join(root, "player-one-agents-backup.json");
    const events: string[] = [];
    await fs.writeFile(configPath, initialRaw, "utf-8");
    const fsModule = createDurabilityTrackingFs({
      configPath,
      stagedArtifactPath,
      finalArtifactPath,
      events,
      afterStagedArtifactRename: async () => {
        await fs.writeFile(configPath, winnerRaw, "utf-8");
      },
    });
    const io = createConfigIO({
      configPath,
      env: {
        VITEST: "true",
        PLAYER_ONE_AGENT_FILES: "0",
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_CONFIG_RECOVERY: "0",
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        PLAYER_ONE_STATE_DIR: root,
      },
      fs: fsModule,
      homedir: () => root,
      logger: quietLogger,
    });
    try {
      await expectConfigConflict(
        io.writeRawConfigStructuralTransaction({
          label: "artifact-conflict-test",
          mutate: () => ({
            raw: jsonRaw({ logging: { level: "debug" } }),
            postCommitArtifact: {
              targetPath: finalArtifactPath,
              stagedPath: stagedArtifactPath,
              content: "must not publish\n",
            },
            result: undefined,
          }),
        }),
      );

      expect(await fs.readFile(configPath, "utf-8")).toBe(winnerRaw);
      await expect(fs.access(stagedArtifactPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(finalArtifactPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(events).toContain("rename:pending-tmp->pending");
      expect(events).not.toContain("rename:pending->final");
      expect(events).not.toContain("rename:root-tmp->root");
    } finally {
      await resetFileLockStateForTest();
      resetConfigState();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
