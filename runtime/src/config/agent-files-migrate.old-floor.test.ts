// The agent-files boot migration on a config that predates the current schema.
//
// Three tenants upgrading from the 0.3.171 / 0.3.176 fleet floor logged this
// pair on every boot, in this order:
//
//   agent-files-migration: config changed or migration failed; retry next boot:
//     Error: Config structural migration requires a valid config snapshot.
//   agent-files-migration: mode=only, N written, N config entries, divergence: none
//
// Both halves were wrong. The structural transaction demanded a strictly valid
// snapshot at a point in boot BEFORE anything repairs the config shape on disk,
// so it deferred itself for ever; and the summary then reported the files that
// already existed as "written this boot" against an empty baseline, so a boot
// that wrote nothing and pruned nothing read as a clean success.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateAgentsListToFiles } from "./agent-files-migrate.js";
import { AGENT_FILE_SCHEMA_VERSION } from "./agent-files.js";
import { createConfigIO, writeRawConfigStructuralTransaction } from "./io.js";
import type { PlayerOneConfig } from "./types.js";

const AGENTS = [
  { id: "main", default: true, name: "Main" },
  { id: "helper", name: "Helper" },
];

// A key the current schema does not know: the shape a config written by an
// older release drifts into once the release that owned the key is gone. The
// runtime boots on such a config by design (see boot-sanitize.ts).
const OLD_FLOOR_KEY = "retiredFeatureFromAnOlderRelease";

let root: string | undefined;

afterEach(() => {
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  root = undefined;
});

function setup(rawConfig: Record<string, unknown>, opts?: { withAgentFiles?: boolean }) {
  // Resolve the real temp root: on macOS /var is a symlink to /private/var and
  // the config identity checks compare canonical paths.
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
  const configPath = path.join(root, "1p.json");
  fs.writeFileSync(configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");
  if (opts?.withAgentFiles) {
    for (const agent of AGENTS) {
      const dir = path.join(root, "agents", agent.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "agent.json"),
        `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
        "utf8",
      );
    }
  }
  return {
    configPath,
    logger: { info: vi.fn(), warn: vi.fn() },
    env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root },
    backupPath: path.join(root, "player-one-agents-backup.json"),
    readRoot: () => JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>,
  };
}

describe("agent-files boot migration on an old-floor config", () => {
  it("completes on a config the current schema rejects, and preserves the offending key", async () => {
    const config = { agents: { list: AGENTS }, [OLD_FLOOR_KEY]: { enabled: true } };
    const { configPath, logger, env, backupPath, readRoot } = setup(config);

    const result = await migrateAgentsListToFiles({
      config: config as unknown as PlayerOneConfig,
      configPath,
      env,
      logger,
    });

    // The migration did its actual job: the roster moved to files, the root
    // lost agents.list, and the standing backup exists.
    expect(result?.prunedFromConfig).toBe(2);
    expect(result?.written).toBe(2);
    expect(result?.divergence).toEqual([]);
    expect(fs.existsSync(backupPath)).toBe(true);
    const rootConfig = readRoot();
    expect((rootConfig.agents as Record<string, unknown>).list).toBeUndefined();
    // The pre-existing invalidity is carried through verbatim -- the migration
    // does not repair it and must not silently drop it either. The boot steps
    // that run after this one own that repair.
    expect(rootConfig[OLD_FLOOR_KEY]).toEqual({ enabled: true });

    // And it no longer defers itself.
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("retry next boot"));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("requires a valid config snapshot"));
  });

  it("completes on the exact tenant shape: an old-floor config whose agent files already exist", async () => {
    // The canary tenants' state: files already on disk, so the boot snapshot
    // composes agents.list FROM those files and hands it to the migration.
    const onDisk = { agents: { list: AGENTS }, [OLD_FLOOR_KEY]: { enabled: true } };
    const { configPath, logger, env, backupPath, readRoot } = setup(onDisk, { withAgentFiles: true });

    const result = await migrateAgentsListToFiles({
      config: { ...onDisk, agents: { list: AGENTS } } as unknown as PlayerOneConfig,
      configPath,
      env,
      logger,
    });

    expect(result?.prunedFromConfig).toBe(2);
    // Nothing was written this boot -- the files were already correct. The
    // reported count must say so rather than counting them as fresh work.
    expect(result?.written).toBe(0);
    expect(fs.existsSync(backupPath)).toBe(true);
    expect((readRoot().agents as Record<string, unknown>).list).toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("never reports files that already existed as written when the transaction does not run", async () => {
    // Force the transaction to fail after the validity gate by pointing the
    // migration at a config path that is a directory: the summary must not
    // manufacture a write count out of the files already on disk.
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    fs.mkdirSync(configPath);
    for (const agent of AGENTS) {
      const dir = path.join(root, "agents", agent.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "agent.json"),
        `${JSON.stringify({ schemaVersion: AGENT_FILE_SCHEMA_VERSION, agent }, null, 2)}\n`,
        "utf8",
      );
    }
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await migrateAgentsListToFiles({
      config: { agents: { list: AGENTS } } as unknown as PlayerOneConfig,
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root },
      logger,
    });

    expect(result?.written).toBe(0);
    expect(result?.prunedFromConfig).toBe(0);
    // The summary says the transaction did not commit, so the counts after it
    // cannot be read as work this boot performed.
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("TRANSACTION DID NOT COMMIT"));
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining("2 written"));
  });

  it("says plainly that a refusal will not clear itself, instead of promising a retry", async () => {
    // A config whose $include the security guards reject: a real, permanent
    // refusal rather than a race. "retry next boot" would be a promise nothing
    // in the boot sequence can honour -- which is how the fleet defect hid.
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    const includePath = path.join(root, "included.json");
    fs.writeFileSync(includePath, `${JSON.stringify({ logging: { level: "info" } }, null, 2)}\n`, "utf8");
    fs.linkSync(includePath, path.join(root, "included-alias.json"));
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ $include: "./included.json", agents: { list: AGENTS } }, null, 2)}\n`,
      "utf8",
    );
    const logger = { info: vi.fn(), warn: vi.fn() };

    await migrateAgentsListToFiles({
      config: { agents: { list: AGENTS } } as unknown as PlayerOneConfig,
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root },
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("a retry cannot clear it on its own"));
    // And it names what is missing rather than shrugging.
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("cannot read this config"));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("retry next boot"));
  });

  it("still calls a genuine write conflict transient, because that one does clear", async () => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    fs.mkdirSync(configPath);
    const logger = { info: vi.fn(), warn: vi.fn() };

    await migrateAgentsListToFiles({
      config: { agents: { list: AGENTS } } as unknown as PlayerOneConfig,
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root },
      logger,
    });

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("retry next boot"));
  });
});

describe("structural transaction validity contract", () => {
  it("still refuses a transaction that introduces a validation issue of its own", async () => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    // Already invalid for one reason ...
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ logging: { level: "info" }, [OLD_FLOOR_KEY]: { enabled: true } }, null, 2)}\n`,
      "utf8",
    );

    await expect(
      writeRawConfigStructuralTransaction({
        configPath,
        env: { PLAYER_ONE_AGENT_FILES: "0", PLAYER_ONE_STATE_DIR: root, PLAYER_ONE_CONFIG_PATH: configPath },
        label: "introduces-its-own-issue",
        mutate: () => ({
          // ... and the candidate adds a SECOND, different one. Being allowed to
          // run on an invalid config is not a licence to make it worse.
          raw: `${JSON.stringify(
            {
              logging: { level: "info" },
              [OLD_FLOOR_KEY]: { enabled: true },
              anotherKeyTheSchemaDoesNotKnow: true,
            },
            null,
            2,
          )}\n`,
          result: undefined,
        }),
      }),
    ).rejects.toThrow(/introduced by the structural migration/u);
  });

  it("still refuses a config it could not READ, and names the reason", async () => {
    // An $include the security guards reject is not schema drift: the source
    // graph did not resolve, so the identity carries no include entries and the
    // transaction's backup-path guards have nothing to protect. Being allowed to
    // run on a config that merely drifted out of schema must not extend to this.
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    const includePath = path.join(root, "included.json");
    fs.writeFileSync(includePath, `${JSON.stringify({ logging: { level: "info" } }, null, 2)}\n`, "utf8");
    // A second hard link to the include is what the guard refuses.
    fs.linkSync(includePath, path.join(root, "included-alias.json"));
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ $include: "./included.json", agents: { list: AGENTS } }, null, 2)}\n`,
      "utf8",
    );

    await expect(
      writeRawConfigStructuralTransaction({
        configPath,
        env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root, PLAYER_ONE_CONFIG_PATH: configPath },
        label: "unreadable-config",
        mutate: () => ({ raw: "{}\n", result: undefined }),
      }),
    ).rejects.toThrow(/cannot read this config[\s\S]*will not clear until the config is repaired/u);
  });

  it("carries an already-invalid config through unchanged when it adds nothing", async () => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ logging: { level: "info" }, [OLD_FLOOR_KEY]: { enabled: true } }, null, 2)}\n`,
      "utf8",
    );
    const nextRaw = `${JSON.stringify({ logging: { level: "debug" }, [OLD_FLOOR_KEY]: { enabled: true } }, null, 2)}\n`;

    await writeRawConfigStructuralTransaction({
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "0", PLAYER_ONE_STATE_DIR: root, PLAYER_ONE_CONFIG_PATH: configPath },
      label: "carries-preexisting-issue",
      mutate: () => ({ raw: nextRaw, result: undefined }),
    });

    expect(fs.readFileSync(configPath, "utf8")).toBe(nextRaw);
  });

  it("does not warn that a config fails validation when its only issue is an auto-migrated legacy key", async () => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agent-files-old-floor-"));
    const configPath = path.join(root, "1p.json");
    const legacyConfig = {
      logging: { level: "info" },
      agents: { defaults: { contextPruning: { mode: "cache-ttl", ttl: "1h" } } },
    };
    fs.writeFileSync(configPath, `${JSON.stringify(legacyConfig, null, 2)}\n`, "utf8");
    const nextRaw = `${JSON.stringify({ ...legacyConfig, logging: { level: "debug" } }, null, 2)}\n`;
    const ioLogger = { warn: vi.fn(), error: vi.fn() };

    const io = createConfigIO({
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "0", PLAYER_ONE_STATE_DIR: root, PLAYER_ONE_CONFIG_PATH: configPath },
      logger: ioLogger,
    });
    await io.writeRawConfigStructuralTransaction({
      label: "carries-auto-migrated-legacy-key",
      mutate: () => ({ raw: nextRaw, result: undefined }),
    });

    expect(fs.readFileSync(configPath, "utf8")).toBe(nextRaw);
    expect(ioLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining("already fails validation"));

    // Still refuses a newly introduced validation error alongside the legacy key.
    await expect(
      io.writeRawConfigStructuralTransaction({
        label: "introduces-issue-beside-legacy-key",
        mutate: () => ({
          raw: `${JSON.stringify({ ...legacyConfig, anotherKeyTheSchemaDoesNotKnow: true }, null, 2)}\n`,
          result: undefined,
        }),
      }),
    ).rejects.toThrow(/introduced by the structural migration/u);

    // Still warns when an unmigrated invalid key sits beside the legacy key.
    ioLogger.warn.mockClear();
    const mixedConfig = { ...legacyConfig, [OLD_FLOOR_KEY]: { enabled: true } };
    fs.writeFileSync(configPath, `${JSON.stringify(mixedConfig, null, 2)}\n`, "utf8");
    await io.writeRawConfigStructuralTransaction({
      label: "mixed-legacy-and-old-floor",
      mutate: () => ({
        raw: `${JSON.stringify({ ...mixedConfig, logging: { level: "warn" } }, null, 2)}\n`,
        result: undefined,
      }),
    });
    expect(ioLogger.warn).toHaveBeenCalledWith(expect.stringContaining("already fails validation"));
  });
});
