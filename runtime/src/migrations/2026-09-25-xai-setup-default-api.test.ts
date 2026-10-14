/**
 * The xAI setup-default migration (#867): an explicit "openai-completions"
 * that setup wrote into the xAI connection is cleared once, from the config's
 * root document at boot and from the providers store through the common
 * runner, so the install follows the catalogue's API. Any other value, and any
 * value set after the migration ran, is left alone.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { clearConfigCache, clearConfigSnapshotCache, clearRuntimeConfigSnapshot } from "../config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../player-one-db/database.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { captureEnv, playerOneEnvNamesToClear } from "../test-utils/env.js";
import {
  XAI_SETUP_DEFAULT_API_MIGRATION_ID,
  clearXaiSetupDefaultApiFromConfig,
  isXaiSetupDefaultApi,
  migration,
} from "./2026-09-25-xai-setup-default-api.js";
import { PLAYER_ONE_MIGRATIONS, playerOneMigrationMarkerKey, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

describe("the setup default", () => {
  it("is Chat Completions and nothing else", () => {
    expect(isXaiSetupDefaultApi("openai-completions")).toBe(true);
    for (const other of ["openai-responses", undefined, "", " openai-completions", "OPENAI-COMPLETIONS"]) {
      expect(isXaiSetupDefaultApi(other)).toBe(false);
    }
  });
});

describe("at boot", () => {
  const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");
  const envKeys = [
    "HOME",
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_DISABLE_CONFIG_CACHE",
    "XAI_TEST_HEADER",
    ...playerOneEnvNamesToClear("PLAYER_ONE_HOME"),
    ...playerOneEnvNamesToClear("PLAYER_ONE_CONFIG_DIR"),
    ...playerOneEnvNamesToClear("PLAYER_ONE_TEST_FAST"),
  ];
  let envSnapshot: ReturnType<typeof captureEnv>;
  let root: string;
  let configPath: string;
  let lines: string[];
  const log: PlayerOneMigrationLogger = {
    info: (line) => lines.push(line),
    warn: (line) => lines.push(`warn: ${line}`),
  };

  const xaiBlock = (extra: Record<string, unknown> = {}) => ({
    baseUrl: "https://api.x.ai/v1",
    models: [],
    ...extra,
  });
  const writeConfig = (value: unknown) => fs.writeFileSync(configPath, `${JSON.stringify(value, null, 2)}\n`);
  type XaiRoot = { models: { providers: { xai: Record<string, unknown> } } };
  const readConfig = () => JSON.parse(fs.readFileSync(configPath, "utf8")) as XaiRoot;
  const marked = () =>
    getPlayerOneDb()
      .prepare("SELECT 1 FROM player_one_meta WHERE key = ?")
      .get(playerOneMigrationMarkerKey(XAI_SETUP_DEFAULT_API_MIGRATION_ID)) !== undefined;
  const connectXaiInStore = (api: string | undefined) =>
    upsertProvider(
      {
        id: "xai",
        type: "xai",
        baseUrl: "https://api.x.ai/v1",
        api,
        enabled: false,
        discovery: false,
        meta: { label: "Grok" },
      },
      "connect",
    );

  /** The boot as `server.impl.ts` runs it: the config half, then the runner with its preparation. */
  async function boot() {
    const bootRoot = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    const config = await clearXaiSetupDefaultApiFromConfig({ configPath, bootRoot, logger: log });
    clearConfigSnapshotCache();
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
    const summary = runPlayerOneMigrations({ migrations: [migration], log, prepared });
    return { config, outcome: summary.results[0]?.outcome };
  }

  beforeEach(() => {
    envSnapshot = captureEnv(envKeys);
    for (const key of envKeys) {
      delete process.env[key];
    }
    root = fs.mkdtempSync(path.join(os.tmpdir(), "xai-setup-default-api-"));
    const home = path.join(root, "home");
    const stateDir = path.join(root, "state");
    configPath = path.join(stateDir, "1p.json");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    process.env.HOME = home;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    closePlayerOneDb();
    claimGatewayProcessOwnership();
    lines = [];
  });

  afterEach(() => {
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
    closePlayerOneDb();
    setProvidersDbPathForTests(null);
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    envSnapshot.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is registered with the common runner", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(XAI_SETUP_DEFAULT_API_MIGRATION_ID);
  });

  it("clears the default from the config and the store, keeps everything else, and marks both done", async () => {
    process.env.XAI_TEST_HEADER = "from-env";
    writeConfig({
      models: {
        providers: {
          xai: xaiBlock({ api: "openai-completions", headers: { "X-Test": "${XAI_TEST_HEADER}" } }),
        },
      },
    });
    connectXaiInStore("openai-completions");

    expect(await boot()).toEqual({ config: "cleared", outcome: "ran" });

    const xai = readConfig().models.providers.xai;
    expect(xai).not.toHaveProperty("api");
    expect(xai.baseUrl).toBe("https://api.x.ai/v1");
    // The raw document is edited, so an env reference stays a reference.
    expect(xai.headers).toEqual({ "X-Test": "${XAI_TEST_HEADER}" });
    const record = getProvider("xai");
    expect(record?.api).toBeUndefined();
    // The operator's switch and the rest of the connection are as they were.
    expect(record).toMatchObject({ enabled: false, baseUrl: "https://api.x.ai/v1", meta: { label: "Grok" } });
    expect(marked()).toBe(true);
  });

  it("runs once: a Chat Completions set after it stays", async () => {
    writeConfig({ models: { providers: { xai: xaiBlock({ api: "openai-completions" }) } } });
    await boot();

    writeConfig({ models: { providers: { xai: xaiBlock({ api: "openai-completions" }) } } });
    connectXaiInStore("openai-completions");
    const second = await boot();

    expect(second.config).toBe("migrated-before");
    expect(readConfig().models.providers.xai.api).toBe("openai-completions");
    expect(getProvider("xai")?.api).toBe("openai-completions");
  });

  it("leaves a Responses choice alone, in the config and the store", async () => {
    writeConfig({ models: { providers: { xai: xaiBlock({ api: "openai-responses" }) } } });
    connectXaiInStore("openai-responses");
    const before = fs.readFileSync(configPath, "utf8");

    expect(await boot()).toEqual({ config: "absent", outcome: "adopted" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
    expect(getProvider("xai")?.api).toBe("openai-responses");
    expect(marked()).toBe(true);
  });

  it("clears a store-only connection, the shape Settings > Providers leaves", async () => {
    writeConfig({ agents: { defaults: {} } });
    connectXaiInStore("openai-completions");
    const before = fs.readFileSync(configPath, "utf8");

    expect(await boot()).toEqual({ config: "absent", outcome: "ran" });
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
    expect(getProvider("xai")?.api).toBeUndefined();
    expect(marked()).toBe(true);
  });

  it("is marked at once on an install with no xAI connection", async () => {
    writeConfig({ agents: { defaults: {} } });
    expect(await boot()).toEqual({ config: "absent", outcome: "adopted" });
    expect(getProvider("xai")).toBeUndefined();
    expect(marked()).toBe(true);
  });

  it("is not marked while the config still names the default, and clears the store meanwhile", async () => {
    writeConfig({ models: { providers: { xai: xaiBlock({ api: "openai-completions" }) } } });
    connectXaiInStore("openai-completions");
    // The boot step did not get to the file on this boot (a write conflict, say).
    const prepared = await preparePlayerOneMigrations({ migrations: [migration], log });
    const summary = runPlayerOneMigrations({ migrations: [migration], log, prepared });

    expect(summary.results[0]?.outcome).toBe("failed");
    expect(marked()).toBe(false);
    expect(getProvider("xai")?.api).toBeUndefined();

    // The next boot's step clears the file, and both halves are then in shape.
    expect(await boot()).toEqual({ config: "cleared", outcome: "adopted" });
    expect(marked()).toBe(true);
  });

  it("waits for a providers store that did not open rather than marking over a record it cannot see", async () => {
    const blocked = path.join(root, "state", "blocked.db");
    fs.mkdirSync(blocked); // a directory is not an openable database
    setProvidersDbPathForTests(blocked);
    writeConfig({ agents: { defaults: {} } });

    expect((await boot()).outcome).toBe("deferred");
    expect(marked()).toBe(false);
  });

  it("does nothing outside the runtime process", async () => {
    delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
    writeConfig({ models: { providers: { xai: xaiBlock({ api: "openai-completions" }) } } });
    const bootRoot = readConfig();

    expect(await clearXaiSetupDefaultApiFromConfig({ configPath, bootRoot, logger: log })).toBe("absent");
    expect(readConfig().models.providers.xai.api).toBe("openai-completions");
  });
});

describe("the boot order (source pin)", () => {
  it("clears the config half after the agent-files migration and before the config is read for boot", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, "..", "gateway", "server.impl.ts"), "utf8");
    const agentFiles = source.indexOf("await migrateAgentsListToFiles({");
    const step = source.indexOf("await clearXaiSetupDefaultApiFromConfig({");
    const configRead = source.indexOf("await readConfigFileSnapshotForWrite()");
    expect(agentFiles).toBeGreaterThan(-1);
    expect(step).toBeGreaterThan(agentFiles);
    expect(configRead).toBeGreaterThan(step);
  });
});
