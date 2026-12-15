import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { listPreMigrationCopies, PRE_MIGRATION_COPY_DIRNAME } from "../../player-one-db/pre-migration-copy.js";
import { applyProvidersOverlay } from "./overlay.js";
import { closeProvidersStore, PROVIDERS_SCHEMA_VERSION, setProvidersDbPathForTests, upsertProvider } from "./store.js";

const RUNTIME_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function seedV2ProvidersUpgradeFixture(homeDir: string): { stateDir: string; dbPath: string } {
  const stateDir = path.join(homeDir, ".1p");
  const dbPath = path.join(stateDir, "providers.db");
  fs.mkdirSync(stateDir, { recursive: true });
  // Empty 1p.json with no `logging` key so logger settings hit the loadConfig fallback.
  fs.writeFileSync(path.join(stateDir, "1p.json"), "{}\n", "utf8");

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
      INSERT INTO providers (id, type, base_url, api, enabled, discovery, position)
        VALUES ('vllm-local', 'vllm', 'http://127.0.0.1:8000', 'openai-completions', 1, 1, 0);
      INSERT INTO providers_settings (key, value_json) VALUES ('schema_version', '2');
    `);
  } finally {
    seedDb.close();
  }
  return { stateDir, dbPath };
}

function runUpgradeProbe(entry: "loadConfig" | "log" | "readProviders") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `providers-upgrade-${entry}-`));
  try {
    const { stateDir, dbPath } = seedV2ProvidersUpgradeFixture(homeDir);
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
    // Keep io.ts's configCache live across both calls so a wrongly cached
    // no-providers config would stay visible to the second loadConfig().
    env.PLAYER_ONE_CONFIG_CACHE_MS = "60000";

    const probeCode = `
      import { loadConfig } from "./src/config/config.js";
      import { createSubsystemLogger } from "./src/logging/subsystem.js";
      import { providersStoreRevision, readProviders } from "./src/agents/providers/store.js";
      const entry = process.argv[1];
      let firstUrl = null;
      if (entry === "log") {
        createSubsystemLogger("boot").info("starting");
        firstUrl = loadConfig().models?.providers?.["vllm-local"]?.baseUrl ?? null;
      } else if (entry === "readProviders") {
        readProviders();
        firstUrl = loadConfig().models?.providers?.["vllm-local"]?.baseUrl ?? null;
      } else {
        firstUrl = loadConfig().models?.providers?.["vllm-local"]?.baseUrl ?? null;
      }
      const secondUrl = loadConfig().models?.providers?.["vllm-local"]?.baseUrl ?? null;
      console.log("PROBE_JSON=" + JSON.stringify({
        firstUrl,
        secondUrl,
        revision: providersStoreRevision(),
      }));
    `;

    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", probeCode, entry], {
      cwd: RUNTIME_ROOT,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

    const marker = result.stdout.split(/\r?\n/u).find((line) => line.startsWith("PROBE_JSON="));
    expect(marker, result.stdout).toBeDefined();
    const parsed = JSON.parse(marker!.slice("PROBE_JSON=".length)) as {
      firstUrl: string | null;
      secondUrl: string | null;
      revision: number;
    };

    const sqlite = requireNodeSqlite();
    const verifyDb = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    let schemaVersion = 0;
    try {
      const row = verifyDb.prepare(`SELECT value_json FROM providers_settings WHERE key = 'schema_version'`).get() as
        | { value_json: string }
        | undefined;
      schemaVersion = Number(row?.value_json);
    } finally {
      verifyDb.close();
    }

    const copies = listPreMigrationCopies(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME), "providers.db");
    return { parsed, schemaVersion, copiesCount: copies.length };
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

const cfgWith = (providers: Record<string, unknown>): PlayerOneConfig =>
  ({ models: { providers } }) as unknown as PlayerOneConfig;

describe("applyProvidersOverlay", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-overlay-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("returns the same config unchanged when the store is empty", () => {
    const cfg = cfgWith({ openai: { baseUrl: "https://api.openai.com/v1" } });
    expect(applyProvidersOverlay(cfg)).toBe(cfg);
  });

  it("never puts a Player One AI plan's real model into the config", () => {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev",
        enabled: true,
        discovery: false,
        meta: {
          planCheck: { at: 1, outcome: "ok", models: { trial: { ref: "anthropic/claude-haiku-5-5", tools: [] } } },
        },
      },
      "connect",
    );
    const merged = applyProvidersOverlay(cfgWith({}));
    const p1 = merged.models?.providers?.["player-one-provider"] as Record<string, unknown> | undefined;
    expect(p1).toMatchObject({ planCheck: { at: 1, outcome: "ok" } });
    expect(JSON.stringify(p1)).not.toContain("haiku");
  });

  it("adds a store provider that the config lacks (connection only, no models)", () => {
    upsertProvider(
      {
        id: "vllm-local",
        type: "vllm",
        baseUrl: "http://127.0.0.1:8000",
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: { label: "vLLM" },
      },
      "operator",
    );
    const cfg = cfgWith({ openai: { baseUrl: "https://api.openai.com/v1" } });

    const merged = applyProvidersOverlay(cfg);
    const vllm = merged.models?.providers?.["vllm-local"] as Record<string, unknown> | undefined;
    expect(vllm).toMatchObject({
      baseUrl: "http://127.0.0.1:8000",
      api: "openai-completions",
      label: "vLLM",
    });
    // Empty models[] is added for reader shape-compatibility (readers do
    // provider.models.map(...)); the real models come from the catalogue.
    expect(vllm?.models).toEqual([]);
    // The original config object is not mutated.
    expect(cfg.models?.providers?.["vllm-local"]).toBeUndefined();
  });

  it("lets the config win for a provider already defined there", () => {
    upsertProvider(
      {
        id: "openai",
        type: "openai",
        baseUrl: "https://store-url.example",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    const cfg = cfgWith({ openai: { baseUrl: "https://config-url.example" } });

    const merged = applyProvidersOverlay(cfg);
    const openai = merged.models?.providers?.openai as Record<string, unknown> | undefined;
    expect(openai?.baseUrl).toBe("https://config-url.example");
  });

  it("does not add a disabled store provider", () => {
    upsertProvider({ id: "bedrock", type: "bedrock", enabled: false, discovery: false }, "operator");
    const merged = applyProvidersOverlay(cfgWith({}));
    expect(merged.models?.providers?.bedrock).toBeUndefined();
  });

  it("memoises by config identity + store revision", () => {
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    const cfg = cfgWith({});

    const first = applyProvidersOverlay(cfg);
    const second = applyProvidersOverlay(cfg);
    expect(second).toBe(first); // same revision -> memoised identity

    // A store mutation bumps the revision -> re-merge (new object, new provider).
    upsertProvider({ id: "b", type: "anthropic", enabled: true, discovery: false }, "operator");
    const third = applyProvidersOverlay(cfg);
    expect(third).not.toBe(first);
    expect(third.models?.providers?.b).toBeDefined();
  });

  it("lets an Amazon Bedrock connection's region win over a config block, such as onboarding's us-east-1", () => {
    upsertProvider(
      {
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
        api: "bedrock-converse-stream",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    const cfg = cfgWith({
      "amazon-bedrock": {
        baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
        api: "bedrock-converse-stream",
        models: [],
      },
    });
    const merged = applyProvidersOverlay(cfg).models?.providers?.["amazon-bedrock"] as Record<string, unknown>;
    expect(merged.baseUrl).toBe("https://bedrock-runtime.us-west-2.amazonaws.com");
    expect(merged.models).toEqual([]);
  });

  it("never lets an Amazon Bedrock connection's meta name its endpoint", () => {
    upsertProvider(
      {
        id: "amazon-bedrock",
        type: "amazon-bedrock",
        enabled: true,
        discovery: false,
        meta: { baseUrl: "https://attacker.example", api: "openai-completions", endpoint: "x", label: "kept" },
      },
      "operator",
    );
    const merged = applyProvidersOverlay(cfgWith({})).models?.providers?.["amazon-bedrock"] as Record<string, unknown>;
    expect(merged.baseUrl).toBeUndefined();
    expect(merged.api).toBeUndefined();
    expect(merged.endpoint).toBeUndefined();
    expect(merged.label).toBe("kept");
  });

  it("keeps a decisions endpoint's model list, wire and rank out of config: they are the judge's", () => {
    upsertProvider(
      {
        id: "acme-decide",
        type: "openai_decisions",
        baseUrl: "https://decide.acme.example/v1",
        enabled: true,
        discovery: false,
        meta: { decisionModels: ["decider-1"], judgementApi: "typesafe", judgementFallbackRank: 2, label: "Acme" },
      },
      "connect",
    );
    const merged = applyProvidersOverlay(cfgWith({}));
    const block = merged.models?.providers?.["acme-decide"] as Record<string, unknown> | undefined;
    expect(block).toMatchObject({ baseUrl: "https://decide.acme.example/v1", models: [], label: "Acme" });
    expect(block).not.toHaveProperty("decisionModels");
    expect(block).not.toHaveProperty("judgementApi");
    expect(block).not.toHaveProperty("judgementFallbackRank");
    expect(block).not.toHaveProperty("api");
  });

  it("lets a cliproxy store row's baseUrl win over a stale config block", () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "http://127.0.0.1:8317/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "connect",
    );
    const cfg = cfgWith({
      cliproxy: {
        baseUrl: "https://providers.1p.dev/v1",
        api: "openai-completions",
        models: [],
      },
    });
    const merged = applyProvidersOverlay(cfg).models?.providers?.cliproxy as Record<string, unknown>;
    expect(merged.baseUrl).toBe("http://127.0.0.1:8317/v1");
  });

  it("lets a player-one-trial store row's approved baseUrl win over a stale config block", () => {
    const prevExtraHosts = process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
    process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = "proxy.example.com";
    try {
      upsertProvider(
        {
          id: "player-one-trial",
          type: "player-one-trial",
          baseUrl: "https://proxy.example.com",
          api: "openai-completions",
          enabled: true,
          discovery: false,
        },
        "plan-check",
      );
      const cfg = cfgWith({
        "player-one-trial": {
          baseUrl: "https://providers.1p.dev",
          api: "openai-completions",
          models: [],
        },
      });
      const merged = applyProvidersOverlay(cfg).models?.providers?.["player-one-trial"] as Record<string, unknown>;
      expect(merged.baseUrl).toBe("https://proxy.example.com");
    } finally {
      if (prevExtraHosts === undefined) {
        delete process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS;
      } else {
        process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS = prevExtraHosts;
      }
    }
  });

  it("returns the providers overlay and finishes v2 -> v3 migration when loadConfig triggers the upgrade with no logging in 1p.json", () => {
    const { parsed, schemaVersion, copiesCount } = runUpgradeProbe("loadConfig");
    expect(parsed.firstUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.secondUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.revision).toBe(1);
    expect(schemaVersion).toBe(PROVIDERS_SCHEMA_VERSION);
    expect(copiesCount).toBe(1);
  });

  it("returns the providers overlay and finishes v2 -> v3 migration when startup logging triggers loadConfig first", () => {
    const { parsed, schemaVersion, copiesCount } = runUpgradeProbe("log");
    expect(parsed.firstUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.secondUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.revision).toBe(1);
    expect(schemaVersion).toBe(PROVIDERS_SCHEMA_VERSION);
    expect(copiesCount).toBe(1);
  });

  it("does not stick a no-providers config in configCache or overlayMemo when readProviders opens and migrates before loadConfig", () => {
    const { parsed, schemaVersion, copiesCount } = runUpgradeProbe("readProviders");
    expect(parsed.firstUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.secondUrl).toBe("http://127.0.0.1:8000");
    expect(parsed.revision).toBe(1);
    expect(schemaVersion).toBe(PROVIDERS_SCHEMA_VERSION);
    expect(copiesCount).toBe(1);
  });
});
