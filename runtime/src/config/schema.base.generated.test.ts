import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { PRE_MIGRATION_COPY_DIRNAME, PRE_MIGRATION_COPY_EVENT } from "../player-one-db/pre-migration-copy.js";
import { computeBaseConfigSchemaResponse } from "./schema-base.js";
import { GENERATED_BASE_CONFIG_SCHEMA } from "./schema.base.generated.js";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function buildGeneratorEnv(homeDir: string, stateDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.VITEST;
  delete env.PLAYER_ONE_TEST_FAST;
  delete env.PLAYER_ONE_CONFIG_PATH;
  delete env.PLAYER_ONE_TEST_CONSOLE;
  delete env.PLAYER_ONE_TEST_FILE_LOG;
  delete env.PLAYER_ONE_LOG_LEVEL;
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.PLAYER_ONE_STATE_DIR = stateDir;
  return env;
}

function runSchemaCheckSubprocess(homeDir: string, stateDir: string) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/generate-base-config-schema.ts", "--check"], {
    cwd: RUNTIME_ROOT,
    env: buildGeneratorEnv(homeDir, stateDir),
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("generated base config schema", () => {
  it("matches the computed base config schema payload", () => {
    expect(
      computeBaseConfigSchemaResponse({
        generatedAt: GENERATED_BASE_CONFIG_SCHEMA.generatedAt,
      }),
    ).toEqual(GENERATED_BASE_CONFIG_SCHEMA);
  });

  it("checks the schema without creating or opening providers.db in a fresh state dir", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "schema-check-fresh-"));
    const stateDir = path.join(homeDir, ".1p");
    try {
      const result = runSchemaCheckSubprocess(homeDir, stateDir);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(fs.existsSync(path.join(stateDir, "providers.db"))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME))).toBe(false);
      expect(`${result.stdout}${result.stderr}`).not.toContain(PRE_MIGRATION_COPY_EVENT);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("checks the schema without migrating or copying an older providers.db", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "schema-check-v2-"));
    const stateDir = path.join(homeDir, ".1p");
    const dbPath = path.join(stateDir, "providers.db");
    fs.mkdirSync(stateDir, { recursive: true });

    const sqlite = requireNodeSqlite();
    const seedDb = new sqlite.DatabaseSync(dbPath);
    try {
      seedDb.exec(`
        CREATE TABLE providers (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          base_url TEXT,
          api TEXT,
          enabled INTEGER NOT NULL DEFAULT 1,
          discovery INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT,
          position INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER,
          updated_by TEXT
        );
        CREATE TABLE providers_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL
        );
        INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', '2');
      `);
    } finally {
      seedDb.close();
    }

    try {
      const result = runSchemaCheckSubprocess(homeDir, stateDir);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain(PRE_MIGRATION_COPY_EVENT);
      expect(fs.existsSync(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME))).toBe(false);

      const verifyDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = verifyDb.prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`).get() as
          | { value_json: string }
          | undefined;
        expect(row?.value_json).toBe("2");
      } finally {
        verifyDb.close();
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
