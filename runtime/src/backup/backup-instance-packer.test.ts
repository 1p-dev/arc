import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPLACED_HARNESS_SETTINGS_PREFIX } from "../agents/routing/replaced-harness-settings.js";
import { HISTORY_READ_SERVICE_KEY_NAME } from "../gateway/api-keys-store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import { captureEnv } from "../test-utils/env.js";
import {
  censusKey,
  EXPORT_WARNINGS_LISTED,
  INSTANCE_ARCHIVE_PATHS,
  rowDumpArchivePath,
  type ExportWarning,
  type InstanceBundle,
} from "./full-contracts.js";
import { StagedArchive } from "./import-archive.js";
import { BinaryCellError, dumpTableRows, redactDatabaseCopy } from "./instance-databases.js";
import { isSecretPath } from "./pack-files.js";
import { packInstance } from "./pack-instance.js";
import { SECRET_SENTINEL } from "./redact.js";
import { bundleCensusProblems } from "./restore-census.js";
import { mergeStagedConfigKeys } from "./restore-config-merge.js";
import {
  assertFileHasNoTokenShape,
  hasTokenShape,
  maskTokenShapesInText,
  ObservedZipPartWriter,
  TokenShapeError,
  vendoredPackageOf,
} from "./token-scan.js";
import type { LeftOutFile } from "./zip-stream.js";

// The vault's own export is tested where it lives (backup-vault-import.test.ts).
// Here the packer's call into it is observed: these parts are not encrypted,
// and a ticked export refuses the vault into an unencrypted part.
const vaultCalls = vi.hoisted(() => [] as Array<{ includeSecrets: boolean; encrypted: boolean }>);
vi.mock("./instance-vault.js", () => ({
  packVaultForBackup: async (params: { includeSecrets: boolean; encrypted: boolean }) => {
    vaultCalls.push({ includeSecrets: params.includeSecrets, encrypted: params.encrypted }); // secret-scan-ok: a flag name, not a credential
    return {
      vault: null,
      omittedVaultItems: params.includeSecrets ? [] : [{ id: "item-9", title: "Payments key", kind: "api-key" }],
    };
  },
}));

/** Every entry of one part under `dir`, read in place the way the import reads it (`StagedArchive`). */
async function extractAllToDir(partPath: string, dir: string): Promise<void> {
  const partNumber = Number(/-part-(\d+)\.zip$/.exec(partPath)?.[1] ?? "1");
  const archive = await StagedArchive.open("test", [{ partNumber, path: partPath }], null);
  try {
    await archive.extractPrefix("", dir);
  } finally {
    archive.close();
  }
}

// A unique canary in every secret store. Without "Include secrets" no canary
// may reach the archive, in any part, as text or inside a database; with it,
// every one travels. Each canary is credential-shaped, so the token scan would
// also catch it if a redaction missed.

function canary(name: string): string {
  return `sk-canary${name}A1b2C3d4E5f6G7h8`;
}

const CANARIES = {
  env: canary("env"),
  toolSecrets: canary("toolsecrets"),
  whatsapp: canary("whatsapp"),
  claude: canary("claude"),
  codex: canary("codex"),
  gws: canary("gws"),
  rclone: canary("rclone"),
  matrixCrypto: canary("matrixcrypto"),
  browser: canary("browser"),
  homeCredentials: canary("homecredentials"),
  authKey: canary("authkey"),
  oauthAccess: canary("oauthaccess"),
  oauthRefresh: canary("oauthrefresh"),
  telegramBot: canary("telegrambot"),
  modelKey: canary("modelkey"),
  envVar: canary("envvar"),
  dynamicTool: canary("dynamictool"),
  apiKeyRow: canary("apikeyrow"),
  oauthSession: canary("oauthsession"),
  webhookSecret: canary("webhooksecret"),
  phoneLineSecret: canary("phonelinesecret"),
  teamChatPost: canary("teamchatpost"),
} as const;

/**
 * Secrets the token scan cannot see: a binary key store, and webhook names
 * that are their own credential (random, with no credential's prefix). Only
 * the census keeps them out, by naming their stores secret.
 */
const SHAPELESS_CANARIES = {
  legacyMatrixCrypto: "legacyMatrixCryptoPickleQ7",
  webhookPathName: "Tq8vXk2LmZ0pRw5sYb3nHc",
  webhookOneShotName: "Hn4cWp9ZrT1vKx6mQs2yLd",
  /** A hosted site's id is its access link. */
  hostedSiteId: "5d0c7f3e9a1b4c2d8e6f0a1b2c3d4e5f",
  /** A secret provider's program, which the target would run. */
  secretProviderCommand: "/opt/tools/secretProviderCommandQ9",
} as const;

/** Never carried, ticked or not: `gateway.*` is instance-bound. */
const GATEWAY_CANARY = canary("gatewaytoken");
/** An outstanding run notice's URL file (`run-notice/url-file.ts`): a one-use credential that never travels. */
const RUN_NOTICE_URL_CANARY = "https://arc.example.com/webhooks/rn_PackerCanaryRunNotice0123"; // secret-scan-ok: a test canary, not a credential

const ENV_KEYS = ["HOME", "PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"];

let root = "";
let state = "";
let home = "";
let env: ReturnType<typeof captureEnv>;

function write(file: string, contents: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function writeJson(file: string, value: unknown): void {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

function seedDatabase(file: string, ddl: string, insert: string, values: string[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(ddl);
    db.prepare(insert).run(...values);
  } finally {
    db.close();
  }
}

function seedInstance(): void {
  // Secret stores: left out without the tick.
  write(path.join(state, ".env"), `OPENAI_API_KEY=${CANARIES.env}\n`); // secret-scan-ok: a test canary, not a credential
  writeJson(path.join(state, "tool-secrets.json"), { weather: CANARIES.toolSecrets });
  writeJson(path.join(state, "credentials", "whatsapp", "default", "creds.json"), { noiseKey: CANARIES.whatsapp });
  writeJson(path.join(state, "credentials", "telegram-allowFrom.json"), ["12345"]);
  writeJson(path.join(state, "claude", ".credentials.json"), { oauth: CANARIES.claude });
  writeJson(path.join(state, "codex", "auth.json"), { tokens: CANARIES.codex }); // secret-scan-ok: a test canary, not a credential
  writeJson(path.join(state, "gws", "credentials.json"), { refresh: CANARIES.gws });
  write(path.join(state, "rclone", "rclone.conf"), `[drive]\ntoken = ${CANARIES.rclone}\n`); // secret-scan-ok: a test canary, not a credential
  write(
    path.join(state, "matrix", "accounts", "a", "server__user", "hash", "crypto", "store.json"),
    CANARIES.matrixCrypto,
  );
  writeJson(path.join(state, "matrix", "accounts", "a", "server__user", "hash", "bot-storage.json"), { sync: "s1" });
  // The crypto store from before per-account storage: binary, so the scan skips it.
  write(
    path.join(state, "matrix", "crypto", "store.db"),
    Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(SHAPELESS_CANARIES.legacyMatrixCrypto)]),
  );
  write(path.join(state, "browser", "work", "user-data", "Cookies"), CANARIES.browser);
  writeJson(path.join(home, "credentials", "legacy.json"), { token: CANARIES.homeCredentials }); // secret-scan-ok: a test canary, not a credential

  // Carried with values redacted.
  writeJson(path.join(home, "agents", "default", "agent", "auth-profiles.json"), {
    version: 1,
    profiles: {
      "openai:default": { type: "api_key", provider: "openai", key: CANARIES.authKey },
      "anthropic:me": {
        type: "oauth",
        provider: "anthropic",
        access: CANARIES.oauthAccess,
        refresh: CANARIES.oauthRefresh,
        expires: 1,
      },
      "groq:vault": {
        type: "api_key",
        provider: "groq",
        keyRef: { source: "vault", provider: "player-one", id: "item-1" },
      },
    },
  });
  writeJson(path.join(state, "1p.json"), {
    gateway: { mode: "local", auth: { token: GATEWAY_CANARY } }, // secret-scan-ok: a test canary, not a credential
    meta: { lastTouchedVersion: "0.3.280" },
    agents: { defaults: { maxConcurrent: 4 }, list: [{ id: "main" }] },
    channels: { telegram: { enabled: true, botToken: CANARIES.telegramBot } }, // secret-scan-ok: a test canary, not a credential
    models: {
      providers: {
        custom: { baseUrl: "https://models.example.test", apiKey: CANARIES.modelKey, models: [] }, // secret-scan-ok: a test canary, not a credential
        stored: {
          baseUrl: "https://stored.example.test",
          apiKey: { source: "vault", provider: "player-one", id: "item-2" },
          models: [],
        },
      },
    },
    env: { vars: { EXTRA: CANARIES.envVar } },
    logging: { level: "info" },
    secrets: { providers: { "vault-cli": { source: "exec", command: SHAPELESS_CANARIES.secretProviderCommand } } },
  });
  writeJson(path.join(state, "site-mounts.json"), {
    [SHAPELESS_CANARIES.hostedSiteId]: {
      id: SHAPELESS_CANARIES.hostedSiteId,
      workspaceId: "w1",
      dirPath: "",
      createdAt: 1,
    },
  });
  writeJson(path.join(state, "dynamic-tools", "weather.json"), { name: "weather", apiKey: CANARIES.dynamicTool }); // secret-scan-ok: a test canary, not a credential
  writeJson(path.join(state, "site-settings.json"), { siteName: "Acme" });
  writeJson(path.join(state, "telegram", "update-offset-default.json"), { lastUpdateId: 42 });

  // Stores that stay behind or are rebuilt.
  write(path.join(state, "logs", "gateway.log"), "log line\n");
  write(path.join(state, "run-notices", "whk_packer0001.url"), `${RUN_NOTICE_URL_CANARY}\n`);
  writeJson(path.join(state, "devices", "paired.json"), { devices: [] });
  write(path.join(state, "cron", "jobs.json"), "{}\n");
  write(path.join(state, "cron", "runs", "job-1.jsonl"), '{"ok":true}\n');

  // Databases: snapshots, and rows of the two row-dump databases.
  seedDatabase(
    path.join(state, "phone-lines.db"),
    "CREATE TABLE phone_lines (line_id TEXT PRIMARY KEY, name TEXT, webhook_secret TEXT)",
    "INSERT INTO phone_lines (line_id, name, webhook_secret) VALUES (?, ?, ?)",
    ["line-1", "Front desk", CANARIES.phoneLineSecret],
  );
  seedDatabase(
    path.join(state, "team-chat.db"),
    "CREATE TABLE team_chat_posts (id TEXT PRIMARY KEY, body TEXT)",
    "INSERT INTO team_chat_posts (id, body) VALUES (?, ?)",
    ["post-1", `here is the key ${CANARIES.teamChatPost} for the build`],
  );
  getPlayerOneDb()
    .prepare("INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("key-1", "ci", "ek_live", CANARIES.apiKeyRow, "[]", 1);
  getPlayerOneDb()
    .prepare("INSERT INTO api_keys (id, name, key_prefix, key_hash, scopes_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("key-service", HISTORY_READ_SERVICE_KEY_NAME, "ek_svc", "service-hash", '["history.read"]', 1);
  const insertPeer = getPlayerOneDb().prepare(
    "INSERT INTO a2a_peers (peer_id, key_id, public_key, label, is_self, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)",
  );
  insertPeer.run("peer-self", "key-self", "pk-self", "This instance", 1);
  insertPeer.run("peer-other", "key-other", "pk-other", "A partner", 0);
  getPlayerOneDb()
    .prepare("INSERT INTO ui_preferences (key, value_json, updated_at) VALUES (?, ?, ?)")
    .run("theme", '"dark"', "2026-09-30");
  getOrchestrationDb()
    .prepare("INSERT INTO oauth_sessions (id, provider, returnUrl, createdAt, error) VALUES (?, ?, ?, ?, ?)")
    .run("oauth-1", "google", "https://x.example.test", "2026-09-30", CANARIES.oauthSession);
  getOrchestrationDb()
    .prepare("INSERT INTO webhook_endpoints (id, name, kind, source, auth, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("hook-1", "Inbound", "flow", "operator", JSON.stringify({ mode: "hmac", secret: CANARIES.webhookSecret }), 1); // secret-scan-ok: a test canary, not a credential
  // A path-mode endpoint and a registration without a signing secret: the name is the credential.
  getOrchestrationDb()
    .prepare("INSERT INTO webhook_endpoints (id, name, kind, source, auth, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("hook-2", SHAPELESS_CANARIES.webhookPathName, "agent_turn", "agent", JSON.stringify({ mode: "path" }), 1);
  getOrchestrationDb()
    .prepare(
      "INSERT INTO webhook_registrations (name, runId, correlationId, oneShot, signingSecret, expiresAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(SHAPELESS_CANARIES.webhookOneShotName, "run-1", "corr-1", 1, null, 2, 1);
  getOrchestrationDb().prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)").run("main", "Sales");
}

interface PackedArchive {
  bundle: InstanceBundle;
  /** Every extracted entry by archive path. */
  entries: Map<string, Buffer>;
  /** What the writer listed as warnings. */
  warnings: ExportWarning[];
  /** What the writer listed as left out. */
  leftOut: readonly LeftOutFile[];
}

/**
 * The export's writer as a passphrase makes it (`encrypted`), writing parts the
 * test reads without one. The packer carries secrets only on such a writer; the
 * encryption itself is tested in backup-encryption.test.ts.
 */
class EncryptedFlagWriter extends ObservedZipPartWriter {
  override get encrypted(): boolean {
    return true;
  }
}

async function pack(includeSecrets: boolean): Promise<PackedArchive> {
  const outDir = path.join(root, `out-${includeSecrets ? "ticked" : "unticked"}`);
  fs.mkdirSync(outDir, { recursive: true });
  const writer = new (includeSecrets ? EncryptedFlagWriter : ObservedZipPartWriter)({
    outDir,
    exportId: includeSecrets ? "ticked" : "unticked",
    scanForTokenShapes: !includeSecrets,
    // Small parts, so the canaries are checked across more than one part.
    partBytesThreshold: 4096,
  });
  await packInstance({ writer, includeSecrets, includeWorkspaceFiles: false, includeAgentSkills: false });
  const parts = await writer.close();
  expect(parts.length).toBeGreaterThan(1);
  const entries = new Map<string, Buffer>();
  for (const part of parts) {
    const dir = path.join(outDir, `x-${part.partNumber}`);
    await extractAllToDir(part.path, dir);
    const walk = (current: string) => {
      for (const name of fs.readdirSync(current)) {
        const abs = path.join(current, name);
        if (fs.statSync(abs).isDirectory()) {
          walk(abs);
        } else {
          entries.set(path.relative(dir, abs).split(path.sep).join("/"), fs.readFileSync(abs));
        }
      }
    };
    walk(dir);
  }
  const primary = entries.get(INSTANCE_ARCHIVE_PATHS.primary);
  expect(primary, "instance/instance.json").toBeDefined();
  return {
    bundle: JSON.parse(primary!.toString("utf8")) as InstanceBundle,
    entries,
    warnings: writer.warnings,
    leftOut: writer.leftOut,
  };
}

function entriesHolding(entries: Map<string, Buffer>, needle: string): string[] {
  return [...entries].filter(([, data]) => data.includes(needle)).map(([name]) => name);
}

beforeEach(() => {
  env = captureEnv(ENV_KEYS);
  root = fs.mkdtempSync(path.join(os.tmpdir(), "instance-packer-"));
  state = path.join(root, "state");
  const nodeHome = path.join(root, "node");
  home = path.join(nodeHome, ".1p");
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.HOME = nodeHome;
  process.env.PLAYER_ONE_STATE_DIR = state;
  // The test runner's fast mode names the config `1p.json`; a fresh
  // install names it `1p.json`, which is what this instance has.
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(state, "1p.json");
  setOrchestrationDbPathForTests(path.join(state, "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(path.join(state, "1p.db"));
  fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
  getOrchestrationDb();
  getPlayerOneDb();
  seedInstance();
});

afterEach(() => {
  closeOrchestrationDb();
  closePlayerOneDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  env.restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the instance packer without secrets", () => {
  it("carries no canary anywhere, in any part, as text or inside a database", async () => {
    const { entries } = await pack(false);
    for (const [name, value] of Object.entries({ ...CANARIES, ...SHAPELESS_CANARIES, gateway: GATEWAY_CANARY })) {
      expect(entriesHolding(entries, value), name).toEqual([]);
    }
  });

  it("names every secret store it left out, and the vault", async () => {
    vaultCalls.length = 0;
    const { bundle } = await pack(false);
    expect(vaultCalls).toEqual([{ includeSecrets: false, encrypted: false }]);
    expect(bundle.omitted.vaultItems).toEqual([{ id: "item-9", title: "Payments key", kind: "api-key" }]);
    expect(bundle.includesSecrets).toBe(false);
    expect(bundle.omitted.secretStores).toEqual(
      expect.arrayContaining([
        censusKey({ kind: "path", root: "state", path: ".env" }),
        censusKey({ kind: "path", root: "state", path: "tool-secrets.json" }),
        censusKey({ kind: "path", root: "state", path: "credentials" }),
        censusKey({ kind: "path", root: "state", path: "claude" }),
        censusKey({ kind: "path", root: "state", path: "codex" }),
        censusKey({ kind: "path", root: "state", path: "gws" }),
        censusKey({ kind: "path", root: "state", path: "rclone" }),
        censusKey({ kind: "path", root: "state", path: "matrix/accounts/*/*/*/crypto*" }),
        censusKey({ kind: "path", root: "state", path: "matrix/crypto*" }),
        censusKey({ kind: "path", root: "cfg", path: "browser/*/user-data" }),
        censusKey({ kind: "path", root: "home", path: "credentials" }),
        censusKey({ kind: "path", root: "state", path: "vault.db" }),
        censusKey({ kind: "table", database: "1p.db", table: "api_keys" }),
        censusKey({ kind: "table", database: "orchestration.db", table: "oauth_sessions" }),
        censusKey({ kind: "table", database: "orchestration.db", table: "webhook_endpoints" }),
        censusKey({ kind: "table", database: "orchestration.db", table: "webhook_registrations" }),
        censusKey({ kind: "path", root: "state", path: "site-mounts.json" }),
        censusKey({ kind: "configKey", key: "secrets" }),
        censusKey({ kind: "configKey", key: "env" }),
      ]),
    );
    expect(bundle.files.every((file) => !file.secret)).toBe(true);
    expect(bundle.files.map((file) => file.path)).not.toContain("site-mounts.json");
    expect(bundle.configKeys).not.toContain("secrets");
  });

  it("keeps allow-lists, vault references, settings and rows, none of them secrets", async () => {
    const { bundle, entries } = await pack(false);
    expect(bundle.files.map((file) => `${file.root}:${file.path}`)).toEqual(
      expect.arrayContaining([
        "state:credentials/telegram-allowFrom.json",
        "state:site-settings.json",
        "state:telegram/update-offset-default.json",
        "state:dynamic-tools/weather.json",
        "state:matrix/accounts/a/server__user/hash/bot-storage.json",
        "cfg:cron/runs/job-1.jsonl",
        "home:agents/default/agent/auth-profiles.json",
      ]),
    );
    const carried = bundle.files.map((file) => file.path);
    expect(carried).not.toContain("logs/gateway.log");
    expect(carried).not.toContain("run-notices/whk_packer0001.url");
    expect(carried).not.toContain("devices/paired.json");
    expect(carried).not.toContain("cron/jobs.json");

    const authProfiles = JSON.parse(
      entries.get("instance/files/home/agents/default/agent/auth-profiles.json")!.toString("utf8"), // identity-scan-ok: backup archive root path, not a Linux user home
    ) as { profiles: Record<string, Record<string, unknown>> };
    expect(authProfiles.profiles["openai:default"].key).toBe(SECRET_SENTINEL);
    expect(authProfiles.profiles["anthropic:me"].access).toBe(SECRET_SENTINEL);
    expect(authProfiles.profiles["groq:vault"].keyRef).toEqual({
      source: "vault",
      provider: "player-one",
      id: "item-1",
    });

    const config = JSON.parse(entries.get(INSTANCE_ARCHIVE_PATHS.config)!.toString("utf8")) as {
      gateway?: unknown;
      meta?: unknown;
      agents?: unknown;
      logging?: unknown;
      channels: { telegram: unknown };
      models: { providers: { stored: { apiKey: unknown } } };
    };
    expect(config.gateway).toBeUndefined();
    expect(config.meta).toBeUndefined();
    expect(config.agents).toEqual({ defaults: { maxConcurrent: 4 } });
    expect(config.channels.telegram).toEqual({ enabled: true, botToken: SECRET_SENTINEL });
    expect(config.models.providers.stored.apiKey).toEqual({ source: "vault", provider: "player-one", id: "item-2" });
    expect(config.logging).toEqual({ level: "info" });
    // Every value in `env` is a secret, so it travels only with secrets, like state/.env.
    expect(bundle.configKeys).toEqual(["agents", "channels", "logging", "models"]);

    const rows = bundle.rows.map((row) => `${row.database}:${row.table}`);
    expect(rows).toEqual(expect.arrayContaining(["1p.db:ui_preferences", "orchestration.db:agent_tags"]));
    // Webhook names can be credentials: both tables stay behind without the tick.
    expect(rows).not.toContain("orchestration.db:webhook_endpoints");
    expect(rows).not.toContain("orchestration.db:webhook_registrations");
    // The phone lines are a secret store (a line's control headers can carry the provider's key): left out, and named.
    expect(bundle.databases.map((database) => database.path).toSorted()).toEqual(["team-chat.db"]);
    expect(bundle.omitted.secretStores).toContain("path:state:phone-lines.db");
    const teamChat = bundle.databases.find((database) => database.path === "team-chat.db")!;
    expect(entries.get(teamChat.archivePath)?.subarray(0, 15).toString("latin1")).toBe("SQLite format 3");
  });

  it("fails the export naming the entry when a store it carries holds a credential", async () => {
    write(path.join(state, "telegram", "notes.txt"), `pasted by mistake: ${canary("planted")}\n`);
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "leak", scanForTokenShapes: true });
    const run = packInstance({
      writer,
      includeSecrets: false,
      includeWorkspaceFiles: false,
      includeAgentSkills: false,
    });
    await expect(run).rejects.toThrow(TokenShapeError);
    await expect(run).rejects.toThrow("instance/files/state/telegram/notes.txt");
    await writer.close().catch(() => undefined);
  });

  /**
   * A database with every kind of table the scrub must reach: an FTS5 index
   * over a table of its own (external content), FTS5 and FTS4 indexes keeping
   * their own content, a contentless FTS5 index, a WITHOUT ROWID table, a BLOB
   * holding text and a BLOB holding binary data. Each holds a credential.
   */
  function seedSearchDatabase(file: string, token: string): void {
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs', content_rowid='id');
      CREATE VIRTUAL TABLE notes_fts USING fts5(title, password);
      CREATE VIRTUAL TABLE old_fts USING fts4(body);
      CREATE VIRTUAL TABLE bare_fts USING fts5(body, content='');
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
      CREATE TABLE files (id INTEGER PRIMARY KEY, name TEXT, data BLOB);
      CREATE TABLE images (id INTEGER PRIMARY KEY, png BLOB);
    `);
    db.prepare("INSERT INTO docs (id, body) VALUES (?, ?)").run(1, `deploy with ${token} today`);
    db.prepare("INSERT INTO docs (id, body) VALUES (?, ?)").run(2, "nothing secret here");
    db.exec("INSERT INTO docs_fts(docs_fts) VALUES ('rebuild')");
    db.prepare("INSERT INTO notes_fts (title, password) VALUES (?, ?)").run("wifi", "hunterTwoPlain");
    db.prepare("INSERT INTO notes_fts (title, password) VALUES (?, ?)").run(`deploy ${token}`, "");
    db.prepare("INSERT INTO old_fts (body) VALUES (?)").run(`old entry ${token}`);
    db.prepare("INSERT INTO bare_fts (body) VALUES (?)").run(`bare entry ${token}`);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("api", `use ${token}`);
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run("greeting", "hello");
    db.prepare("INSERT INTO files (id, name, data) VALUES (?, ?, ?)").run(
      1,
      "a.txt",
      Buffer.from(`key ${token} inside`),
    );
    db.prepare("INSERT INTO files (id, name, data) VALUES (?, ?, ?)").run(2, "b.txt", Buffer.from("plain words"));
    db.prepare("INSERT INTO images (id, png) VALUES (?, ?)").run(
      1,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 0xff, 0xfe]),
    );
    db.close();
  }

  it("scrubs search indexes, WITHOUT ROWID tables and text BLOBs out of a snapshot, and leaves out what it cannot read", async () => {
    const token = canary("search");
    const middle = "searchA1b2C3d4E5f6".toLowerCase();
    seedSearchDatabase(path.join(state, "usage.db"), token);
    // The check can see the credential where the backup with secrets carries it...
    const ticked = await pack(true);
    const carried = ticked.entries.get(
      ticked.bundle.databases.find((database) => database.path === "usage.db")!.archivePath,
    )!;
    expect(carried.toString("latin1").toLowerCase()).toContain(middle);
    // ...and it is nowhere in the snapshot without secrets, not even as a term of a search index.
    const { bundle, entries, leftOut } = await pack(false);
    const archivePath = bundle.databases.find((database) => database.path === "usage.db")!.archivePath;
    const scrubbed = entries.get(archivePath)!;
    expect(scrubbed.toString("latin1").toLowerCase()).not.toContain(middle);
    expect(scrubbed.toString("latin1")).not.toContain("hunterTwoPlain");
    const copy = path.join(root, "restored-usage.db");
    fs.writeFileSync(copy, scrubbed);
    const db = new DatabaseSync(copy);
    try {
      // The indexes were rebuilt from what they index: they still find every other word.
      expect(db.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'deploy'").all()).toEqual([{ rowid: 1 }]);
      expect(db.prepare("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'nothing'").all()).toEqual([{ rowid: 2 }]);
      expect(db.prepare("SELECT title FROM notes_fts WHERE notes_fts MATCH 'wifi'").all()).toEqual([{ title: "wifi" }]);
      expect(db.prepare("SELECT password FROM notes_fts WHERE notes_fts MATCH 'wifi'").all()).toEqual([
        { password: SECRET_SENTINEL },
      ]);
      expect(db.prepare("SELECT count(*) AS n FROM old_fts WHERE old_fts MATCH 'entry'").get()).toEqual({ n: 1 });
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      // A WITHOUT ROWID table is scrubbed like any other.
      expect(db.prepare("SELECT value FROM settings WHERE key = 'greeting'").get()).toEqual({ value: "hello" });
      expect(
        String((db.prepare("SELECT value FROM settings WHERE key = 'api'").get() as { value: string }).value),
      ).not.toContain(token);
      // A BLOB holding text is scrubbed as text and stays a BLOB; one that needs nothing is as it was.
      const files = db.prepare("SELECT id, data FROM files ORDER BY id").all() as Array<{ data: Uint8Array }>;
      expect(files[0].data).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(files[0].data).toString("utf8")).toMatch(/^key \S+ inside$/);
      expect(Buffer.from(files[0].data).toString("utf8")).not.toContain(token);
      expect(Buffer.from(files[1].data).toString("utf8")).toBe("plain words");
      // Binary data it cannot read is not carried: the table is emptied; the index it cannot rebuild is dropped.
      expect(db.prepare("SELECT count(*) AS n FROM images").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'bare_fts'").all()).toEqual([]);
    } finally {
      db.close();
    }
    // Both are listed as left out, by table; nothing else is.
    expect(leftOut.filter((file) => file.archivePath.startsWith(`${archivePath}#`))).toEqual([
      expect.objectContaining({ archivePath: `${archivePath}#images`, forName: false }),
      expect.objectContaining({ archivePath: `${archivePath}#bare_fts`, forName: false }),
    ]);
  });

  it("clears usage_events.served_model in exported usage.db snapshots whether secrets are included or not", async () => {
    const secretServed = "claude-haiku-5-5-internal-only";
    const usagePath = path.join(state, "usage.db");
    const seed = new DatabaseSync(usagePath);
    seed.exec(`
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY,
        model TEXT NOT NULL,
        served_model TEXT
      );
      INSERT INTO usage_events (model, served_model) VALUES ('player-one-ai', '${secretServed}');
    `);
    seed.close();

    for (const includeSecrets of [true, false]) {
      const packed = await pack(includeSecrets);
      const dbEntry = packed.bundle.databases.find((database) => database.path === "usage.db")!;
      const bytes = packed.entries.get(dbEntry.archivePath)!;
      expect(bytes.toString("latin1")).not.toContain(secretServed);
      const copy = path.join(root, `exported-usage-${includeSecrets ? "secrets" : "no-secrets"}.db`);
      fs.writeFileSync(copy, bytes);
      const check = new DatabaseSync(copy, { readOnly: true });
      try {
        expect(check.prepare("SELECT model, served_model FROM usage_events").all()).toEqual([
          { model: "player-one-ai", served_model: null },
        ]);
      } finally {
        check.close();
      }
    }

    // Live usage.db keeps its internal served_model intact.
    const live = new DatabaseSync(usagePath, { readOnly: true });
    try {
      expect(live.prepare("SELECT model, served_model FROM usage_events").all()).toEqual([
        { model: "player-one-ai", served_model: secretServed },
      ]);
    } finally {
      live.close();
    }
  });

  it("leaves the kept copies of replaced harness settings on the installation, whether secrets are included or not", async () => {
    const kept = "{private-damaged-settings";
    const routingPath = path.join(state, "routing.db");
    fs.rmSync(routingPath, { force: true });
    const seed = new DatabaseSync(routingPath);
    seed.exec("CREATE TABLE routing_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    const put = seed.prepare("INSERT INTO routing_settings (key, value_json) VALUES (?, ?)");
    put.run("harnessPool:claude", '{"accounts":[],"poolId":"studio"}');
    put.run(`${REPLACED_HARNESS_SETTINGS_PREFIX}claude:1800000000000`, kept);
    seed.close();

    for (const includeSecrets of [true, false]) {
      const packed = await pack(includeSecrets);
      const dbEntry = packed.bundle.databases.find((database) => database.path === "routing.db")!;
      const bytes = packed.entries.get(dbEntry.archivePath)!;
      expect(bytes.toString("latin1")).not.toContain(kept);
      const copy = path.join(root, `exported-routing-${includeSecrets ? "with" : "without"}.db`);
      fs.writeFileSync(copy, bytes);
      const check = new DatabaseSync(copy, { readOnly: true });
      try {
        expect(check.prepare("SELECT key FROM routing_settings").all()).toEqual([{ key: "harnessPool:claude" }]);
      } finally {
        check.close();
      }
    }

    const live = new DatabaseSync(routingPath, { readOnly: true });
    try {
      expect(
        live.prepare("SELECT value_json FROM routing_settings WHERE key LIKE 'harnessPoolReplaced:%'").all(),
      ).toEqual([{ value_json: kept }]);
    } finally {
      live.close();
    }
  });

  it("scrubs one database copy the same way, whichever kind of FTS index it holds", async () => {
    const file = path.join(root, "search.db");
    seedSearchDatabase(file, canary("unit"));
    const result = await redactDatabaseCopy(file);
    expect(result.leftOut.map((item) => `${item.what} ${item.table}`)).toEqual(["table images", "table bare_fts"]);
    expect(result.maskedValues).toBeGreaterThanOrEqual(5);
    expect(fs.readFileSync(file).toString("latin1").toLowerCase()).not.toContain("unita1b2c3d4e5f6");
  });

  it("fires no trigger while it scrubs, puts the triggers back, and leaves out one that writes to a dropped index", async () => {
    const file = path.join(root, "triggers.db");
    const token = canary("trigger");
    seedSearchDatabase(file, token);
    const db = new DatabaseSync(file);
    // `aaa_log` is scrubbed before `settings`: scrubbing `settings` would fire
    // the trigger and copy the value it replaces into the scrubbed log.
    db.exec(`
      CREATE TABLE aaa_log (old TEXT);
      CREATE TRIGGER settings_history AFTER UPDATE ON settings BEGIN INSERT INTO aaa_log (old) VALUES (OLD.value); END;
      CREATE TRIGGER docs_bare AFTER INSERT ON docs BEGIN INSERT INTO "bare_fts" (body) VALUES (NEW.body); END;
    `);
    db.close();
    const result = await redactDatabaseCopy(file);
    expect(fs.readFileSync(file).toString("latin1").toLowerCase()).not.toContain("triggera1b2c3d4e5f6");
    const copy = new DatabaseSync(file);
    try {
      expect(copy.prepare("SELECT count(*) AS n FROM aaa_log").get()).toEqual({ n: 0 });
      // Put back as it was: it fires again, on the restored copy.
      const triggers = copy.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all();
      expect(triggers).toEqual([{ name: "settings_history" }]);
      copy.prepare("UPDATE settings SET value = 'bye' WHERE key = 'greeting'").run();
      expect(copy.prepare("SELECT old FROM aaa_log").all()).toEqual([{ old: "hello" }]);
      // The one that writes to the index the scrub dropped would fail every insert: it is left out, and listed.
      copy.prepare("INSERT INTO docs (id, body) VALUES (3, 'more')").run();
    } finally {
      copy.close();
    }
    expect(result.leftOut).toContainEqual({
      what: "trigger",
      table: "docs_bare",
      reason: expect.stringContaining("bare_fts"),
    });
  });

  it("scrubs a table whose name only starts like SQLite's own, and refuses a copy that keeps index samples", async () => {
    const file = path.join(root, "names.db");
    const token = canary("cache");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE SQLiteCache (k TEXT, v TEXT); CREATE TABLE sqlitexcache (v TEXT)");
    db.prepare("INSERT INTO SQLiteCache VALUES (?, ?)").run("a", `cached ${token}`);
    db.prepare("INSERT INTO sqlitexcache VALUES (?)").run(`cached ${token}`);
    db.close();
    // The check sees the token where it was put...
    expect(fs.readFileSync(file).toString("latin1").toLowerCase()).toContain("cachea1b2c3d4e5f6");
    const result = await redactDatabaseCopy(file);
    // ...and nowhere once scrubbed: neither name is SQLite's own.
    expect(fs.readFileSync(file).toString("latin1").toLowerCase()).not.toContain("cachea1b2c3d4e5f6");
    expect(result.maskedValues).toBe(2);

    // A copy whose ANALYZE kept sample rows (STAT4) holds values no scrub reaches: refused.
    const sampled = path.join(root, "stat4.db");
    const stats = new DatabaseSync(sampled);
    stats.exec(
      "CREATE TABLE t (a TEXT); CREATE TABLE xstat (tbl, idx, neq, nlt, ndlt, sample); PRAGMA writable_schema = ON;",
    );
    stats.exec(
      "UPDATE sqlite_master SET name = 'sqlite_stat4', tbl_name = 'sqlite_stat4', sql = 'CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)' WHERE name = 'xstat'",
    );
    stats.close();
    await expect(redactDatabaseCopy(sampled)).rejects.toThrow(/sqlite_stat4/);
  });

  it("dumps a WITHOUT ROWID table and a text BLOB scrubbed, and refuses a binary BLOB it cannot read", async () => {
    const file = path.join(root, "rows.db");
    const token = canary("rows");
    seedSearchDatabase(file, token);
    const db = new DatabaseSync(file);
    try {
      const dump = async (table: string) => {
        const destinationPath = path.join(root, `${table}.jsonl`);
        await dumpTableRows({ db, table, filter: null, destinationPath, redact: true });
        return fs
          .readFileSync(destinationPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      };
      const settings = await dump("settings");
      expect(settings.map((row) => row.key)).toEqual(["api", "greeting"]);
      expect(JSON.stringify(settings)).not.toContain(token);
      const files = await dump("files");
      const text = (row: Record<string, unknown>) =>
        Buffer.from((row.data as { $base64: string }).$base64, "base64").toString("utf8");
      expect(text(files[0])).toMatch(/^key \S+ inside$/);
      expect(text(files[0])).not.toContain(token);
      expect(text(files[1])).toBe("plain words");
      await expect(dump("images")).rejects.toBeInstanceOf(BinaryCellError);
      // With secrets the binary table is carried as it is.
      await dumpTableRows({
        db,
        table: "images",
        filter: null,
        destinationPath: path.join(root, "raw.jsonl"),
        redact: false,
      });
    } finally {
      db.close();
    }
  });

  it("leaves a carried table holding binary data out of a backup without secrets, and lists it", async () => {
    getOrchestrationDb()
      .prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)")
      .run("main", Buffer.from([0x00, 0x01, 0xfe, 0xff]));
    const dumpPath = rowDumpArchivePath("orchestration.db", "agent_tags", false);
    // The check sees the table where the backup with secrets carries it...
    const ticked = await pack(true);
    expect([...ticked.entries.keys()].some((name) => name.includes("agent_tags"))).toBe(true);
    // ...and without secrets it is left out, named as a store left out, and listed.
    const { bundle, entries, leftOut } = await pack(false);
    expect(entries.has(dumpPath)).toBe(false);
    expect(bundle.omitted.secretStores).toContain("table:orchestration.db:agent_tags");
    expect(leftOut).toContainEqual(expect.objectContaining({ archivePath: dumpPath, forName: false }));
  });

  it("lists each database and row dump it masked a credential in, and no other", async () => {
    getOrchestrationDb()
      .prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)")
      .run("main", `pasted ${canary("tagged")}`);
    const { bundle, warnings } = await pack(false);
    const snapshotPath = (file: string) => bundle.databases.find((database) => database.path === file)?.archivePath;
    const listed = warnings.map((warning) => warning.archivePath);
    // The team chat post and the tag held a key's shape: masked, carried, and listed.
    expect(listed).toContain(snapshotPath("team-chat.db"));
    expect(listed).toContain(rowDumpArchivePath("orchestration.db", "agent_tags", false));
    // A masked store is listed as masked, not as carried as it is.
    expect(warnings.every((warning) => warning.kind === "masked")).toBe(true);
    expect(snapshotPath("phone-lines.db")).toBeUndefined();
  });

  it("carries the config when an environment variable is named like a key, and a reference to it", async () => {
    // A live instance named its second Fold key FOLD_TOKEN_G1: the NAME matched
    // the Fold key's shape and failed every backup without secrets. The
    // top-level `env` now stays behind without secrets, but a skill's own
    // environment travels with its names, and a reference names the variable.
    const configPath = path.join(state, "1p.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, Record<string, unknown>>;
    (config.env.vars as Record<string, string>).FOLD_TOKEN_G1 = canary("foldvar");
    config.skills = { entries: { fold: { enabled: true, env: { FOLD_TOKEN_G1: canary("skillvar") } } } };
    (config.models.providers as Record<string, unknown>).fold = {
      baseUrl: "https://fold.example.test",
      apiKey: "${FOLD_TOKEN_G1}",
      models: [],
    };
    writeJson(configPath, config);

    const { entries } = await pack(false);
    const carried = JSON.parse(entries.get(INSTANCE_ARCHIVE_PATHS.config)!.toString("utf8")) as {
      env?: unknown;
      skills: { entries: { fold: { env: Record<string, string> } } };
      models: { providers: { fold: { apiKey: unknown } } };
    };
    expect(carried.env).toBeUndefined();
    expect(carried.skills.entries.fold.env.FOLD_TOKEN_G1).toBe(SECRET_SENTINEL);
    expect(carried.models.providers.fold.apiKey).toBe("${FOLD_TOKEN_G1}");
    expect(entriesHolding(entries, canary("foldvar"))).toEqual([]);
    expect(entriesHolding(entries, canary("skillvar"))).toEqual([]);
  });

  it("leaves the target's env exactly as it was when a backup without secrets is restored", async () => {
    // What a full restore does with the config: the bundle must pass the
    // census, the applier stages config.json's keys the bundle lists, and the
    // boot merge writes those keys over the target's live config.
    const { bundle, entries } = await pack(false);
    const restoreRoots = { state, home, cfg: "state" as const };
    expect(bundleCensusProblems(bundle, restoreRoots)).toEqual([]);
    const staged = JSON.parse(entries.get(INSTANCE_ARCHIVE_PATHS.config)!.toString("utf8")) as Record<string, unknown>;
    const target: Record<string, unknown> = {
      env: {
        shellEnv: { enabled: true, timeoutMs: 1500 },
        vars: { EXTRA: "the target's own value", TARGET_ONLY: "kept" },
        PLAYER_ONE_RESTART_AT: "1",
      },
      logging: { level: "debug" },
    };
    const before = structuredClone(target.env);

    mergeStagedConfigKeys(target, staged, bundle.configKeys);

    // The control: the merge ran, and took the source's logging.
    expect(target.logging).toEqual({ level: "info" });
    expect(target.env).toEqual(before);
    expect(JSON.stringify(target)).not.toContain(SECRET_SENTINEL);
  });

  it("redacts a credential-shaped config value under a key that does not say so", async () => {
    const inUrl = canary("mcpurl");
    const inQuery = ["AIza", "Sy", "A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6"].join("");
    const configPath = path.join(state, "1p.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config.mcp = { servers: { zap: { url: `https://actions.example.test/mcp/${inUrl}/sse`, enabled: true } } };
    config.skills = {
      entries: { maps: { config: { endpoint: `https://maps.example.test/v1?key=${inQuery}`, zoom: 3 } } },
    };
    writeJson(configPath, config);

    const { entries } = await pack(false);
    const carried = JSON.parse(entries.get(INSTANCE_ARCHIVE_PATHS.config)!.toString("utf8")) as {
      mcp: { servers: { zap: Record<string, unknown> } };
      skills: { entries: { maps: { config: Record<string, unknown> } } };
    };
    // The control: the settings beside them travel as they are.
    expect(carried.mcp.servers.zap).toEqual({ url: SECRET_SENTINEL, enabled: true });
    expect(carried.skills.entries.maps.config).toEqual({ endpoint: SECRET_SENTINEL, zoom: 3 });
    expect(entriesHolding(entries, inUrl)).toEqual([]);
    expect(entriesHolding(entries, inQuery)).toEqual([]);
  });

  it("leaves behind and lists a store the census does not name", async () => {
    writeJson(path.join(state, "a-new-store", "data.json"), { hello: "world" });
    const { bundle, entries } = await pack(false);
    expect(bundle.unclassified).toContain("state:a-new-store");
    expect(bundle.files.some((file) => file.path.startsWith("a-new-store"))).toBe(false);
    expect([...entries.keys()].some((name) => name.includes("a-new-store"))).toBe(false);
  });

  it("leaves the retired runtime principals' keys on this machine", async () => {
    write(path.join(state, "runtime-principals", "keys", "principal-1"), "a private key\n");
    const { bundle } = await pack(false);
    expect(bundle.files.some((file) => file.path.startsWith("runtime-principals"))).toBe(false);
    expect(bundle.unclassified).not.toContain("state:runtime-principals");
  });
});

describe("the instance packer with secrets", () => {
  it("refuses a writer that does not encrypt, before writing anything", async () => {
    vaultCalls.length = 0;
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "plain", scanForTokenShapes: false });
    const append = vi.spyOn(writer, "append");
    const appendFile = vi.spyOn(writer, "appendFile");
    await expect(
      packInstance({ writer, includeSecrets: true, includeWorkspaceFiles: false, includeAgentSkills: false }),
    ).rejects.toThrow("secrets travel only in an encrypted backup");
    expect(append).not.toHaveBeenCalled();
    expect(appendFile).not.toHaveBeenCalled();
    expect(vaultCalls).toEqual([]);
    await writer.close().catch(() => undefined);
  });

  it("carries every canary, secret stores under instance/secrets, and never the gateway's own", async () => {
    const { bundle, entries } = await pack(true);
    for (const [name, value] of Object.entries({ ...CANARIES, ...SHAPELESS_CANARIES })) {
      expect(entriesHolding(entries, value).length, name).toBeGreaterThan(0);
    }
    expect(entriesHolding(entries, SHAPELESS_CANARIES.webhookPathName)).toEqual([
      "instance/secrets/rows/orchestration.db/webhook_endpoints.jsonl",
    ]);
    expect(entriesHolding(entries, SHAPELESS_CANARIES.legacyMatrixCrypto)).toEqual([
      "instance/secrets/files/state/matrix/crypto/store.db",
    ]);
    expect(entriesHolding(entries, GATEWAY_CANARY)).toEqual([]);
    // Outstanding run-notice URLs stay behind even with secrets included.
    expect(entriesHolding(entries, RUN_NOTICE_URL_CANARY)).toEqual([]);
    expect(bundle.files.some((file) => file.path.startsWith("run-notices"))).toBe(false);
    expect(bundle.includesSecrets).toBe(true);
    expect(bundle.omitted.secretStores).toEqual([]);
    expect(entriesHolding(entries, CANARIES.whatsapp)).toEqual([
      "instance/secrets/files/state/credentials/whatsapp/default/creds.json",
    ]);
    expect(entriesHolding(entries, CANARIES.apiKeyRow)).toEqual(["instance/secrets/rows/1p.db/api_keys.jsonl"]);
    // The runtime's own service key and this instance's own A2A identity never travel.
    const apiKeyRows = entries.get("instance/secrets/rows/1p.db/api_keys.jsonl")!.toString("utf8");
    expect(apiKeyRows).toContain('"key-1"');
    expect(apiKeyRows).not.toContain(HISTORY_READ_SERVICE_KEY_NAME);
    const peers = entries.get("instance/rows/1p.db/a2a_peers.jsonl")!.toString("utf8");
    expect(peers).toContain('"peer-other"');
    expect(peers).not.toContain('"peer-self"');
    const dotEnv = bundle.files.find((file) => file.path === ".env");
    expect(dotEnv).toMatchObject({ secret: true, archivePath: "instance/secrets/files/state/.env" });
    expect(bundle.configKeys).toContain("secrets");
    expect(bundle.configKeys).toContain("env");
    expect(bundle.files.find((file) => file.path === "site-mounts.json")).toMatchObject({
      secret: true,
      archivePath: "instance/secrets/files/state/site-mounts.json",
    });
  });

  it("carries a browser profile's own state and none of the caches Chromium rebuilds", async () => {
    // The largest part of a live backup was Chromium's on-device model, 2.36 GB,
    // over the 1 GB a move can send.
    const profile = path.join(state, "browser", "work", "user-data");
    const kept = [
      "Local State",
      "Default/Cookies",
      "Default/Login Data",
      "Default/Preferences",
      "Default/Local Storage/leveldb/000003.log",
      "Default/Service Worker/CacheStorage/abc/index",
      "Default/Extensions/ext-id/1.0/manifest.json",
    ];
    const rebuilt = [
      "OptGuideOnDeviceModel/2025.6.30.1229/weights.bin",
      "OptGuideOnDeviceClassifierModel/1/model.tflite",
      "OnDeviceHeadSuggestModel/2/model.bin",
      "component_crx_cache/abc_1.crx3",
      "extensions_crx_cache/def_2.crx3",
      "GrShaderCache/data_0",
      "GraphiteDawnCache/data_1",
      "ShaderCache/data_2",
      "GPUPersistentCache/index",
      "Crashpad/reports/x.dmp",
      "BrowserMetrics/BrowserMetrics-1.pma",
      "BrowserMetrics-spare.pma",
      "Safe Browsing/UrlMalware.store",
      "WidevineCdm/4.10/manifest.json",
      "Default/Cache/Cache_Data/f_000001",
      "Default/Code Cache/js/index",
      "Default/GPUCache/data_0",
      "Default/DawnWebGPUCache/data_0",
      "Default/DawnGraphiteCache/data_0",
      "Default/Service Worker/ScriptCache/index",
      "Profile 1/Cache/Cache_Data/f_000002",
    ];
    for (const file of [...kept, ...rebuilt]) {
      write(path.join(profile, file), `${file}\n`);
    }

    const { bundle } = await pack(true);
    const carried = new Set(
      bundle.files.filter((file) => file.path.startsWith("browser/work/user-data/")).map((file) => file.path),
    );
    for (const file of kept) {
      expect(carried.has(`browser/work/user-data/${file}`), file).toBe(true);
    }
    for (const file of rebuilt) {
      expect(carried.has(`browser/work/user-data/${file}`), file).toBe(false);
    }
  });
});

describe("the token scan", () => {
  it("fails on a system store and warns on the customer's own content", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "warn", scanForTokenShapes: true });
    const leak = `pasted: ${canary("content")}\n`;
    await writer.append("workspaces/ws-1/files/notes.md", leak);
    await writer.append("chats/c-1/uploads/key.txt", leak);
    await writer.append("workspaces/ws-1/files/clean.md", "nothing to see\n");
    // Grouped by the store each belongs to.
    expect(writer.warnings).toEqual([
      { kind: "tokenShape", archivePath: "chats/c-1/uploads/key.txt", group: "chats/c-1" },
      { kind: "tokenShape", archivePath: "workspaces/ws-1/files/notes.md", group: "workspaces/ws-1" },
    ]);
    expect(writer.warningCount).toBe(2);
    await expect(writer.append("instance/files/state/telegram/notes.txt", leak)).rejects.toThrow(TokenShapeError);
    await writer.close().catch(() => undefined);
  });

  it("lists the first hundred warnings, keeps them all, and lists a masked store as masked", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "many", scanForTokenShapes: true });
    for (let index = 0; index < 150; index += 1) {
      await writer.append(`workspaces/ws-1/files/key-${index}.txt`, canary(`n${index}`));
    }
    writer.noteMaskedStore("instance/rows/1p.db/engram_runs.jsonl");
    writer.noteMaskedStore("instance/databases/state/usage.db");
    expect(writer.warnings).toHaveLength(EXPORT_WARNINGS_LISTED);
    expect(writer.warningCount).toBe(152);
    expect(writer.allWarnings).toHaveLength(152);
    expect(writer.allWarnings.filter((warning) => warning.kind === "masked")).toEqual([
      { kind: "masked", archivePath: "instance/databases/state/usage.db", group: "path:state:usage.db" },
      { kind: "masked", archivePath: "instance/rows/1p.db/engram_runs.jsonl", group: "table:1p.db:engram_runs" },
    ]);
    await writer.close();
  });

  it("scans nothing when secrets are included", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "ticked", scanForTokenShapes: false });
    await writer.append("instance/files/state/.env", `KEY=${canary("ticked")}`); // secret-scan-ok: a test canary, not a credential
    expect(writer.warningCount).toBe(0);
    await writer.close();
  });

  it("finds a credential's shape and leaves identifiers that only start like one", () => {
    expect(hasTokenShape(`key=${canary("x")}`)).toBe(true);
    expect(hasTokenShape("ghp_abcdefghij1234567890abcd")).toBe(true);
    expect(hasTokenShape("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----")).toBe(true); // secret-scan-ok: a fake PEM block the scan must recognise
    expect(hasTokenShape('{"fold_root_path": "/data/workspaces/bay"}')).toBe(false);
    expect(hasTokenShape("re_authenticate_the_session_now")).toBe(false);
    expect(hasTokenShape("masked sk-abc123…wxyz in a log")).toBe(false);
    expect(hasTokenShape("-----BEGIN RSA PRIVATE KEY-----\n…redacted…\n-----END RSA PRIVATE KEY-----")).toBe(false); // secret-scan-ok: a fake PEM block the scan must recognise
    expect(hasTokenShape(SECRET_SENTINEL)).toBe(false);
    // An environment variable's name is a name, wherever it is mentioned; a key in its place is not.
    expect(hasTokenShape('{"FOLD_TOKEN_G1": "__REDACTED__"}')).toBe(false);
    expect(hasTokenShape("apiKey: ${FOLD_TOKEN_G1}")).toBe(false);
    expect(hasTokenShape("FOLD_API_KEY_2026")).toBe(false);
    expect(hasTokenShape(["fold", "A1b2C3d4E5f6G7h8J9k0L1m2"].join("_"))).toBe(true);
    expect(hasTokenShape(["FOLD", "A1b2C3d4E5f6G7h8J9k0L1m2"].join("_"))).toBe(true);
    expect(hasTokenShape(["AKIA", "Q7X2M4N8P1R5T9V3"].join(""))).toBe(true);
    expect(hasTokenShape(["ASIA", "Q7X2M4N8P1R5T9V3"].join(""))).toBe(true);
    expect(hasTokenShape(["ACCA", "Q7X2M4N8P1R5T9V3"].join(""))).toBe(true);
    expect(hasTokenShape(["AWPA", "Q7X2M4N8P1R5T9V3"].join(""))).toBe(true);
    expect(hasTokenShape(["AWPO", "Q7X2M4N8P1R5T9V3"].join(""))).toBe(true);
    expect(hasTokenShape(["AIza", "SyFakeFixtureKey0123456789abcdef"].join(""))).toBe(true);
    expect(hasTokenShape(["ABSK", "QmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU="].join(""))).toBe(true);
    expect(hasTokenShape(["sk", "org", "live", "FakeFixture0123456789abcd"].join("_"))).toBe(true);
    expect(hasTokenShape(["xwfp", "FakeFixture0123456789"].join("-"))).toBe(true);
    expect(hasTokenShape(["1", "", "xFakeRefreshToken0123456789abcd"].join("/"))).toBe(true);
  });

  it("finds the shapes the logs' dictionary does not hold, and masks each of them", () => {
    // Built from pieces, so no whole token sits in the source.
    const body = "A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8";
    const shapes = {
      githubOAuth: ["gho", body].join("_"),
      githubApp: ["ghs", body].join("_"),
      googleAccess: ["ya29", body].join("."),
      googleRefresh: ["1", "", `0${body}`].join("/"),
      googleRefreshDocExample: ["1", "", `x${body}`].join("/"),
      stripeLive: ["sk", "live", body].join("_"),
      stripeOrgLive: ["sk", "org", "live", body].join("_"),
      slackWorkflow: ["xwfp", body.slice(0, 20)].join("-"),
      awsWorkloadAccount: ["AWPA", "Q7X2M4N8P1R5T9V3"].join(""),
      awsWorkloadOrg: ["AWPO", "Q7X2M4N8P1R5T9V3"].join(""),
      ageIdentity: ["AGE", "SECRET", "KEY", `1${body.toUpperCase()}${body.toUpperCase()}`].join("-"),
      slackWebhook: `https://hooks.slack.com/services/T0${body.slice(0, 8)}/B0${body.slice(0, 8)}/${body}`, // secret-scan-ok: a fake webhook URL built from pieces, which the scan must recognise
      discordWebhook: `https://discord.com/api/webhooks/123456789012/${body}`,
    };
    for (const [name, value] of Object.entries(shapes)) {
      expect(hasTokenShape(`seen in a file: ${value} (end)`), name).toBe(true);
      const masked = maskTokenShapesInText(`seen in a file: ${value} (end)`);
      expect(masked, name).not.toContain(value);
      expect(hasTokenShape(masked), name).toBe(false);
    }
    // Words that only start like one are not credentials.
    expect(hasTokenShape("the gho_path_to_nowhere option")).toBe(false);
    expect(hasTokenShape("see hooks.slack.com/services for the docs")).toBe(false);
  });

  it("masks those shapes in a row it carries, lists the store, and fails nothing", async () => {
    const slack = ["https://hooks.slack.com/services", "T0A1b2C3d4", "B0E5f6G7h8", "x9Y8z7W6v5U4t3S2r1Q0p9O8"].join(
      "/",
    );
    getOrchestrationDb().prepare("INSERT INTO agent_tags (agentId, tag) VALUES (?, ?)").run("main", `alerts ${slack}`);
    const { entries, warnings } = await pack(false);
    expect(entriesHolding(entries, "x9Y8z7W6v5U4t3S2r1Q0p9O8")).toEqual([]);
    expect(warnings.map((warning) => warning.archivePath)).toContain(
      rowDumpArchivePath("orchestration.db", "agent_tags", false),
    );
  });

  it("keeps credential files out by name, in the formats the scan reads and the binaries it skips", () => {
    for (const file of [
      "home/.pgpass",
      "notes/.pypirc",
      "ops/.s3cfg",
      "ops/.boto",
      "site/.htpasswd",
      "sync/rclone.conf",
      "cluster/kubeconfig",
      "home/.kube/config",
      "home/.docker/config.json",
      "home/.config/gh/hosts.yml",
      "home/.ssh/id_ecdsa",
      "certs/client.p12",
      "certs/client.pfx",
      "android/release.jks",
      "android/release.keystore",
      "vault/passwords.kdbx",
      "putty/server.ppk",
      "matrix/recovery-key.json",
    ]) {
      expect(isSecretPath(file), file).toBe(true);
    }
    for (const file of ["ansible/hosts.yml", "app/config.json", "app/settings.toml", "app/setup.ini", "app/kube.md"]) {
      expect(isSecretPath(file), file).toBe(false);
    }
  });

  it("knows every credential store the runtime and its channels write, wherever a copy of one lands", () => {
    // Each found in the code that writes it (2026-10-01), here as a copy at the
    // top of a workspace and deep inside one.
    for (const store of [
      "auth-profiles.json",
      "auth.json",
      "oauth.json",
      "gateway-cli-token",
      "cloud-ollama-api-key",
      "telegram-pairing.json",
      "voice-credentials.json",
      "tool-secrets.json",
      "keyring.json",
      "device-auth.json",
      "node.json",
      "search-indexer-history-read.token",
      ".credentials.json",
      "oauth_creds.json",
      "application_default_credentials.json",
      "creds.json",
      "creds.json.bak",
      "github-copilot.token.json",
      "credentials-work.json",
      "recovery-key.json",
      "crypto-idb-snapshot.json",
      "gateway-key.pem",
    ]) {
      expect(isSecretPath(store), store).toBe(true);
      expect(isSecretPath(`agents/voice/${store}`), store).toBe(true);
    }
    for (const store of [
      "identity/device.json",
      "a2a/identity.json",
      "devices/paired.json",
      "devices/auth-sessions.json",
      "devices/platform-sessions.json",
      "devices/auth-users.json",
      "devices/companion-keys.json",
      "devices/push-registrations.json",
      "devices/push-voip-tokens.json",
      "nodes/pending.json",
      "clawhub/config.json",
      "credentials/whatsapp/default/session-1.json",
      "service-credentials/search-indexer.token",
      "vault-keys/keyring.json",
      "runtime-principals/sandbox/id",
    ]) {
      expect(isSecretPath(store), store).toBe(true);
      expect(isSecretPath(`copy/${store}`), store).toBe(true);
    }
    // Generic names stay ordinary outside their store's own folder, and an allow-list is policy.
    for (const file of [
      "app/device.json",
      "app/identity.json",
      "web/paired.json",
      "app/config.json",
      "notes/auth.md",
      "credentials/telegram-allowFrom.json",
    ]) {
      expect(isSecretPath(file), file).toBe(false);
    }
  });

  it("knows the cloud and package tools' credential files, at the top of a folder and inside one", () => {
    for (const file of [
      // A bare credentials file (`~/.aws/credentials`, a tool's own `.credentials`), at the top as well as nested.
      "credentials",
      ".credentials",
      "home/.aws/credentials",
      // Yarn Berry's auth token.
      ".yarnrc.yml",
      "app/.yarnrc.yml",
      // The Azure CLI's token caches.
      "msal_token_cache.json",
      "home/.azure/msal_token_cache.bin",
      ".azure/accessTokens.json",
      "home/.azure/accessTokens.json",
      // gcloud's token databases.
      "home/.config/gcloud/access_tokens.db",
      "home/.config/gcloud/credentials.db",
      // Wrangler's and Fly's sign-ins.
      "home/.wrangler/config/default.toml",
      "home/.fly/config.yml",
    ]) {
      expect(isSecretPath(file), file).toBe(true);
    }
    // Only in their own tool's folder: the same names elsewhere are a project's own.
    for (const file of ["app/accessTokens.json", "site/config/default.toml", "deploy/config.yml", "app/yarnrc.yml"]) {
      expect(isSecretPath(file), file).toBe(false);
    }
  });

  it("reads no folder name inside a vendored package, but still every file name", () => {
    // Firebase ships its typings under a `credentials` folder (seen in a job workspace on mai).
    const firebase = "node_modules/firebase/node_modules/@firebase/auth/dist/src/core/credentials";
    for (const file of [
      `${firebase}/phone.d.ts`,
      `${firebase}/oauth.d.ts`,
      "node_modules/pkg/.credentials/notes.md",
      "app/node_modules/x/vault-keys/index.js",
    ]) {
      expect(isSecretPath(file), file).toBe(false);
    }
    // A store's own file name is one wherever it is, a package included.
    for (const file of [
      `${firebase}/.env`,
      `${firebase}/credentials`,
      "node_modules/pkg/auth-profiles.json",
      "node_modules/pkg/.docker/config.json",
    ]) {
      expect(isSecretPath(file), file).toBe(true);
    }
    // Outside a package the folder rule holds, a folder merely named like one included.
    for (const file of [
      "credentials/phone.d.ts",
      "src/core/credentials/phone.d.ts",
      "app/vault-keys/index.js",
      "node_modules_backup/credentials/a.ts",
    ]) {
      expect(isSecretPath(file), file).toBe(true);
    }
  });

  it("finds Hugging Face and GitLab tokens, and never a git commit's hex", () => {
    // Built from pieces, so no whole token sits in the source.
    const body = "A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8";
    for (const value of [
      ["hf", body].join("_"),
      ["glpat", body.slice(0, 20)].join("-"),
      ["glpat", `${body.slice(0, 20)}.01.9a8b7c6d5`].join("-"),
      ["glptt", body.slice(0, 20)].join("-"),
      ["gldt", body.slice(0, 20)].join("-"),
      ["glrt", body.slice(0, 20)].join("-"),
      ["glrtr", body.slice(0, 20)].join("-"),
      ["gljsrt", body.slice(0, 20)].join("-"),
      ["glsoat", body.slice(0, 20)].join("-"),
      ["glcbt", `64_${body.slice(0, 20)}`].join("-"),
      ["gloas", body.slice(0, 20)].join("-"),
      ["glft", body.slice(0, 20)].join("-"),
      ["glimt", body.slice(0, 25).toLowerCase()].join("-"),
      ["glwt", body.slice(0, 20)].join("-"),
      ["glffct", body.slice(0, 20)].join("-"),
      ["glagent", body.slice(0, 20)].join("-"),
      ["rk", "live", body].join("_"),
    ]) {
      expect(hasTokenShape(`token: ${value}`), value).toBe(true);
      const masked = maskTokenShapesInText(`token: ${value}`);
      expect(masked, value).not.toContain(value);
      expect(hasTokenShape(masked), value).toBe(false);
    }
    // A commit id or a content hash: hex alone, with no prefix, is never a credential,
    // including SHA-256 digests starting with `acca` (pure hex) or lowercase AWS/base64 prefixes.
    for (const hex of [
      "6a76b7aad1c3e5f7091b2d4f6a8c0e2a4c6e8f01",
      "f2b477879",
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6",
      "akia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
      "asia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
    ]) {
      expect(hasTokenShape(`commit ${hex}`), hex).toBe(false);
      expect(maskTokenShapesInText(`commit ${hex}`), hex).toBe(`commit ${hex}`);
    }
    // Base64 and base64url digests whose characters only collide case-insensitively must not warn or mask,
    // covering both dictionary shapes and scan-only shapes (`token-scan.ts` `SCAN_ONLY_TOKEN_SPECS`).
    for (const digest of [
      "absk0123456789abcdef0123456789abcdef0123456=",
      "aiza0123456789abcdef0123456789abcdef0123456=",
      "A+aiza0123456789abcdef0123456789abcdef01234=",
      "X/akia0123456789abcdef0123456789abcdef01234=",
      "SK-0123456789abcdef0123456789abcdef01234567",
      "EK_0123456789abcdef0123456789abcdef01234567",
      "EH_0123456789abcdef0123456789abcdef01234567",
      "RE_0123456789abcdef0123456789abcdef01234567",
      "GHO_q7x2m4n8p1r5t9v3k6w0z8y2",
      "YA29.q7x2m4n8p1r5t9v3k6w0z8y2",
      "SK_LIVE_q7x2m4n8p1r5t9v3k6w0z8y2",
      "SK_ORG_LIVE_q7x2m4n8p1r5t9v3k6w0z8y2",
      "XWFP-q7x2m4n8p1r5t9v3k6w0z8y2",
      "awpa0123456789abcdef0123456789abcdef0123456=",
      "awpo0123456789abcdef0123456789abcdef0123456=",
      "AWPAabcdefghijkl0123",
      "AWPOabcdefghijkl0123",
      "1//XFakeRefreshToken0123456789abcd",
      "1//aFakeNonRefreshPath0123456789abcd",
      "https://example.com/v1//x0123456789abcdefghijkl",
      "HF_q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLPAT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLPTT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLDT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLRT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLRTR-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLJSRT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLSOAT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLCBT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLOAS-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLFT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLIMT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLWT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLFFCT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "GLAGENT-q7x2m4n8p1r5t9v3k6w0z8y2",
      "myglrt-q7x2m4n8p1r5t9v3k6w0z8y2",
      "glpat-short1234567890",
      "age-secret-key-1q7x2m4n8p1r5t9v3k6w0z8y2p9r5t9v3k6w0z8y2p9r5t9v3k6w0z8y2",
    ]) {
      expect(hasTokenShape(`digest ${digest}`), digest).toBe(false);
      expect(maskTokenShapesInText(`digest ${digest}`), digest).toBe(`digest ${digest}`);
    }
    // Words that only start like one are not either.
    expect(hasTokenShape("the hf_hub_download helper")).toBe(false);
    expect(hasTokenShape("the sk_org_live_example_only_alpha identifier")).toBe(false);
    expect(hasTokenShape("the xwfp-example-only-alpha identifier")).toBe(false);
    expect(hasTokenShape("the glrt-example-only-alpha-words identifier")).toBe(false);
  });

  it("does not warn when manifest.json carries a lowercase acca... SHA-256 digest", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "accadigest", scanForTokenShapes: true });
    await writer.append(
      "manifest.json",
      JSON.stringify({
        exportId: "acca0123456789abcdef01",
        entities: [{ sha256: "accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6" }],
      }),
    );
    await writer.close();
    expect(writer.warningCount).toBe(0);
    expect(writer.allWarnings).toEqual([]);
  });

  it("fails on a private key in a system store, and neither fails nor warns on a certificate or public key", async () => {
    const certificate =
      "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2VydGlmaWNhdGUxMjM0NTY3\n-----END CERTIFICATE-----\n"; // secret-scan-ok: a fake certificate
    const publicKey =
      "-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1234abcd\n-----END PUBLIC KEY-----\n"; // secret-scan-ok: a fake public key
    const privateKey =
      "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQ\n-----END PRIVATE KEY-----\n"; // secret-scan-ok: a fake PEM block the scan must recognise
    const encrypted =
      "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIHeMEkGCSqGSIb3DQEFDTA8MBsGCSqGSIb3DQEFDDAO\n-----END ENCRYPTED PRIVATE KEY-----\n"; // secret-scan-ok: a fake PEM block the scan must recognise
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "pem", scanForTokenShapes: true });
    await writer.append("instance/files/cfg/gateway/tls/cert.pem", certificate);
    await writer.append("instance/files/state/site/key.pub", publicKey);
    await writer.append("workspaces/ws-1/files/cert.pem", certificate);
    expect(writer.warningCount).toBe(0);
    await expect(writer.append("instance/files/state/site/key.pem", privateKey)).rejects.toThrow(TokenShapeError);
    await expect(writer.append("instance/files/state/site/enc.pem", encrypted)).rejects.toThrow(TokenShapeError);
    await writer.close().catch(() => undefined);
  });

  it("lists a vendored package once, and never lets vendored packages crowd a finding of the customer's own out of the list", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "vendored", scanForTokenShapes: true });
    const modules = "workspaces/ws-1/files/app/node_modules";
    // A package (it has a package.json, wherever it comes in the walk): one warning, named by its folder.
    for (const file of ["index.js", "test/a.js", "test/b.js"]) {
      await writer.append(`${modules}/@scope/pkg/${file}`, canary("scoped"));
    }
    await writer.append(`${modules}/@scope/pkg/package.json`, '{"name": "@scope/pkg"}');
    expect(writer.warningCount).toBe(1);
    expect(writer.warnings).toEqual([
      { kind: "tokenShape", archivePath: `${modules}/@scope/pkg/`, group: "workspaces/ws-1" },
    ]);
    // Enough other packages to fill the list...
    for (let n = 0; n < EXPORT_WARNINGS_LISTED + 20; n++) {
      await writer.append(`${modules}/pkg-${n}/package.json`, `{"name": "pkg-${n}"}`);
      await writer.append(`${modules}/pkg-${n}/index.js`, canary(`p${n}`));
    }
    expect(writer.warnings).toHaveLength(EXPORT_WARNINGS_LISTED);
    // ...and a finding of the customer's own still gets a place ahead of every package.
    await writer.append("workspaces/ws-1/files/notes.md", canary("own"));
    expect(writer.warnings).toHaveLength(EXPORT_WARNINGS_LISTED);
    expect(writer.warnings[0]?.archivePath).toBe("workspaces/ws-1/files/notes.md");
    expect(writer.warningCount).toBe(EXPORT_WARNINGS_LISTED + 22);
    await writer.close().catch(() => undefined);
  });

  it("collapses only real packages: a folder without a package.json, or a dot-folder, is listed per file", async () => {
    const writer = new ObservedZipPartWriter({ outDir: root, exportId: "notpackages", scanForTokenShapes: true });
    const modules = "workspaces/ws-1/files/app/node_modules";
    // No package.json: not a package, so each file is its own finding.
    await writer.append(`${modules}/loose/a.js`, canary("loose1"));
    await writer.append(`${modules}/loose/b.js`, canary("loose2"));
    // Dot-folders are never packages, even with a package.json.
    await writer.append(`${modules}/.cache/package.json`, "{}");
    await writer.append(`${modules}/.cache/x.js`, canary("cache1"));
    await writer.append(`${modules}/.cache/y.js`, canary("cache2"));
    // pnpm's store: the package inside it is the package.
    const pnpm = `${modules}/.pnpm/left-pad@1.3.0/node_modules/left-pad`;
    await writer.append(`${pnpm}/package.json`, '{"name": "left-pad"}');
    await writer.append(`${pnpm}/index.js`, canary("pnpm1"));
    await writer.append(`${pnpm}/lib/x.js`, canary("pnpm2"));
    expect(writer.warnings.map((warning) => warning.archivePath).toSorted()).toEqual(
      [
        `${modules}/.cache/x.js`,
        `${modules}/.cache/y.js`,
        `${modules}/loose/a.js`,
        `${modules}/loose/b.js`,
        `${pnpm}/`,
      ].toSorted(),
    );
    expect(writer.warningCount).toBe(5);
    expect(vendoredPackageOf(`${modules}/.bin/tool`)).toBeNull();
    expect(vendoredPackageOf(`${modules}/@scope/.hidden/x.js`)).toBeNull();
    expect(vendoredPackageOf("workspaces/ws-1/files/app/src/index.js")).toBeNull();
    await writer.close().catch(() => undefined);
  });

  it("scans a file across its read steps and skips binaries", async () => {
    const big = path.join(root, "big.txt");
    // The token straddles the 1 MiB step boundary.
    const filler = `${"a".repeat(1024 * 1024 - 10)} `;
    write(big, `${filler}${canary("straddle")}\n`);
    await expect(assertFileHasNoTokenShape(big, "big.txt")).rejects.toThrow(TokenShapeError);
    const binary = path.join(root, "blob.bin");
    write(binary, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(canary("binary"))]));
    await expect(assertFileHasNoTokenShape(binary, "blob.bin")).resolves.toBeUndefined();
  });
});

describe("row dumps without secrets", () => {
  it("leaves out rows whose identifying value is redacted, so a restore cannot collapse them onto one key", async () => {
    const db = new DatabaseSync(path.join(root, "unique.db"));
    try {
      db.exec(`
        CREATE TABLE invites (id TEXT PRIMARY KEY, token_digest TEXT NOT NULL UNIQUE, label TEXT);
        CREATE TABLE notes (id TEXT PRIMARY KEY, api_token TEXT);
        INSERT INTO invites VALUES ('i1', 'digest-one', 'first'), ('i2', 'digest-two', 'second');
        INSERT INTO notes VALUES ('n1', 'tok-1'), ('n2', 'tok-2');
      `);
      const dump = async (table: string, redact: boolean) => {
        const destinationPath = path.join(root, `${table}-${String(redact)}.jsonl`);
        const result = await dumpTableRows({ db, table, filter: null, destinationPath, redact });
        const rows = fs
          .readFileSync(destinationPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
        return { result, rows };
      };
      const invites = await dump("invites", true);
      expect(invites.rows).toEqual([]);
      expect(invites.result).toMatchObject({ rowCount: 0, skippedRows: 2 });
      // A secret column that identifies nothing is redacted and the row kept.
      const notes = await dump("notes", true);
      expect(notes.rows.map((row) => [row.id, row.api_token])).toEqual([
        ["n1", SECRET_SENTINEL],
        ["n2", SECRET_SENTINEL],
      ]);
      // With secrets, every row travels as it is.
      expect((await dump("invites", false)).rows.map((row) => row.token_digest)).toEqual(["digest-one", "digest-two"]);
    } finally {
      db.close();
    }
  });
});
