import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ARC_OPERATOR_CHAT_SKILL, resolveCompactionSettings } from "../agents/compaction-settings.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import {
  closeSessionsDb,
  dbReadEntry,
  dbUpsertEntry,
  setSessionsDbPathForTests,
} from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { PRE_MIGRATION_COPY_DIRNAME } from "../player-one-db/pre-migration-copy.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import {
  MAIN_IDLE_COMPACTION_BACKUP_PREFIX,
  MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
  createMainIdleCompactionDefaultsMigration,
  migration,
} from "./2026-11-28-main-idle-compaction-defaults.js";
import { PLAYER_ONE_MIGRATIONS, preparePlayerOneMigrations, runPlayerOneMigrations } from "./index.js";
import type { PlayerOneMigrationLogger } from "./types.js";

const ownershipKey = Symbol.for("player-one.gatewayProcessOwnership");

let stateDir = "";
let savedStateDir: string | undefined;
let sessionsDbFile = "";
let lines: string[] = [];

const log: PlayerOneMigrationLogger = {
  info: (line) => lines.push(line),
  warn: (line) => lines.push(`warn: ${line}`),
};

function mainStorePath(): string {
  return resolveStorePath(undefined, { agentId: DEFAULT_AGENT_ID });
}

function otherStorePath(): string {
  return resolveStorePath(undefined, { agentId: "other-agent" });
}

function makeEntry(turn: Record<string, unknown>, over: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s-1",
    updatedAt: 1_795_800_000_000,
    lastTurn: {
      sessionId: "s-1",
      turn: {
        sessionId: "s-1",
        sessionFile: "/sessions/s-1.jsonl",
        workspaceDir: "/w",
        ...turn,
      },
      request: {
        startedAt: 1_795_800_000_000,
        provider: "anthropic",
        model: "claude-test",
        promptTokens: 80_000, // secret-scan-ok -- token count
      },
    },
    ...over,
  };
}

const OPERATOR_WEBCHAT = {
  trigger: "user",
  senderIsOwner: true,
  messageChannel: "webchat",
  inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
};

const OWNER_TELEGRAM_NO_PROVENANCE = {
  trigger: "user",
  senderIsOwner: true,
  messageProvider: "telegram",
};

const OPERATOR_WROTE = { operatorTurnAt: 1_795_850_000_000 };

async function boot(step = migration) {
  const migrations = [step];
  const prepared = await preparePlayerOneMigrations({ migrations, log });
  return runPlayerOneMigrations({ migrations, log, prepared }).results;
}

function listBackups(): string[] {
  const dir = path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME);
  if (!fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .filter(
      (name) => name.startsWith(MAIN_IDLE_COMPACTION_BACKUP_PREFIX) && !name.endsWith("-wal") && !name.endsWith("-shm"),
    )
    .map((name) => path.join(dir, name));
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "idle-compaction-defaults-migration-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  sessionsDbFile = path.join(stateDir, "sessions.db");
  closePlayerOneDb();
  closeSessionsDb();
  setSessionsDbPathForTests(sessionsDbFile);
  claimGatewayProcessOwnership();
  lines = [];
});

afterEach(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[ownershipKey];
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closePlayerOneDb();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the one-time main idle compaction defaults migration", () => {
  it("is registered in the unified migration registry and prepares a backup first", () => {
    expect(PLAYER_ONE_MIGRATIONS.map((entry) => entry.id)).toContain(MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID);
    expect(typeof migration.prepare).toBe("function");
  });

  it("clears stored idle on main operator, Admin, and arc operator chats, backs up sessions.db, leaves every other session alone, and runs once", async () => {
    const mainStore = mainStorePath();
    const otherStore = otherStorePath();

    // Live case 1: arc operator chat (Mai's shape) storing { enabled: true, percent: 60 }.
    const arcOperatorKey = "agent:main:aa:2fc3bbe1-d0af-4d1f-a577-9d9ebdaf2a96";
    dbUpsertEntry(
      mainStore,
      arcOperatorKey,
      makeEntry(OPERATOR_WEBCHAT, {
        ...OPERATOR_WROTE,
        pins: [
          {
            id: "pin-arc",
            kind: "skill",
            value: ARC_OPERATOR_CHAT_SKILL,
            by: { operator: true },
            at: 1_795_850_000_000,
          },
        ],
        loadedSkills: [ARC_OPERATOR_CHAT_SKILL],
        compaction: { idle: { enabled: true, percent: 60 } },
      }),
    );

    // Live case 2: agent:main:main (Telegram owner DM without inputProvenance) storing { enabled: true, percent: 30 }.
    const mainMainKey = "agent:main:main";
    dbUpsertEntry(
      mainStore,
      mainMainKey,
      makeEntry(OWNER_TELEGRAM_NO_PROVENANCE, {
        chatType: "direct",
        compaction: { idle: { enabled: true, percent: 30 } },
      }),
    );

    // Admin assistant (Help / Site Assist) chat storing an explicit idle setting.
    const adminChatKey = "agent:main:aa:8467f7ec-2e2e-40bf-be24-a24bd3cea2b6";
    dbUpsertEntry(
      mainStore,
      adminChatKey,
      makeEntry(OPERATOR_WEBCHAT, {
        ...OPERATOR_WROTE,
        compaction: { idle: { enabled: true, percent: 55 } },
      }),
    );

    // Operator chat with trigger, summary, and idle: only idle must be cleared; trigger, summary, updatedAt stay intact.
    const operatorCustomKey = "agent:main:aa:f348cfe4-f672-4a16-9319-73987be4af04";
    dbUpsertEntry(
      mainStore,
      operatorCustomKey,
      makeEntry(
        { trigger: "user", senderIsOwner: true, messageChannel: "webchat" },
        {
          updatedAt: 1_795_777_000_000,
          compaction: { trigger: { percent: 50 }, summary: { percent: 5 }, idle: { percent: 20 } },
        },
      ),
    );

    // Outside-driven main chats: MUST be left untouched.
    const httpSessionKey = "agent:main:openai:req-1";
    dbUpsertEntry(
      mainStore,
      httpSessionKey,
      makeEntry(
        { ...OPERATOR_WEBCHAT, inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } },
        { compaction: { idle: { enabled: true, percent: 45 } } },
      ),
    );
    const contactDmKey = "agent:main:telegram:direct:77";
    dbUpsertEntry(
      mainStore,
      contactDmKey,
      makeEntry(
        { trigger: "user", senderIsOwner: false, messageProvider: "telegram" },
        { chatType: "direct", compaction: { idle: { enabled: true, percent: 45 } } },
      ),
    );
    const groupChatKey = "agent:main:telegram:group:-100";
    dbUpsertEntry(
      mainStore,
      groupChatKey,
      makeEntry(
        { ...OWNER_TELEGRAM_NO_PROVENANCE, groupId: "-100" },
        { chatType: "group", compaction: { idle: { enabled: true, percent: 45 } } },
      ),
    );
    const a2aKey = "agent:main:a2a:peer-1";
    dbUpsertEntry(
      mainStore,
      a2aKey,
      makeEntry(
        { trigger: "user", inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" } },
        { compaction: { idle: { enabled: true, percent: 45 } } },
      ),
    );
    const mcpKey = "agent:main:mcp:default:direct:key-1";
    dbUpsertEntry(
      mainStore,
      mcpKey,
      makeEntry(
        { ...OPERATOR_WEBCHAT, inputProvenance: { kind: "external_user", sourceChannel: "mcp" } },
        { compaction: { idle: { enabled: true, percent: 45 } } },
      ),
    );

    // Non-operator main sessions: MUST be left untouched.
    const subagentKey = "agent:main:subagent:a2a-d1e8168c-184e-4eca-9e08-03e68525e0ef";
    dbUpsertEntry(
      mainStore,
      subagentKey,
      makeEntry(OPERATOR_WEBCHAT, { compaction: { idle: { enabled: true, percent: 40 } } }),
    );
    const harnessKey = "agent:main:acp:harness-1";
    dbUpsertEntry(
      mainStore,
      harnessKey,
      makeEntry(OPERATOR_WEBCHAT, { compaction: { idle: { enabled: true, percent: 40 } } }),
    );
    const cronKey = "agent:main:cron:nightly:run:abc";
    dbUpsertEntry(
      mainStore,
      cronKey,
      makeEntry(OPERATOR_WEBCHAT, { compaction: { idle: { enabled: true, percent: 40 } } }),
    );
    const flowKey = "agent:main:flowdown:run-1";
    dbUpsertEntry(
      mainStore,
      flowKey,
      makeEntry(OPERATOR_WEBCHAT, { compaction: { idle: { enabled: true, percent: 40 } } }),
    );

    // Another agent's operator chat: MUST be left untouched.
    const otherAgentKey = "agent:other-agent:aa:0b6f4c8e-2f1d-4f6a-8d0e-3c9b1a7e5f20";
    dbUpsertEntry(
      otherStore,
      otherAgentKey,
      makeEntry(OPERATOR_WEBCHAT, { ...OPERATOR_WROTE, compaction: { idle: { enabled: true, percent: 50 } } }),
    );

    // First boot: runs migration and writes verified backup.
    const first = await boot();
    expect(first).toEqual([
      expect.objectContaining({
        id: MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
        outcome: "ran",
        verified: true,
      }),
    ]);

    // Backup exists, mode 0600, no .partial/sidecars left, and holds pre-migration stored idle values.
    const backups = listBackups();
    expect(backups).toHaveLength(1);
    const backupFile = backups[0];
    expect(backupFile).not.toMatch(/\.partial$/);
    if (process.platform !== "win32") {
      expect(fs.statSync(backupFile).mode & 0o777).toBe(0o600);
    }
    expect(fs.existsSync(`${backupFile}-wal`)).toBe(false);
    expect(fs.existsSync(`${backupFile}-shm`)).toBe(false);
    const backupDb = new DatabaseSync(backupFile, { readOnly: true });
    try {
      const backupMai = backupDb
        .prepare("SELECT data_json FROM sessions WHERE agent_id = ? AND session_key = ?")
        .get("main", arcOperatorKey) as { data_json: string } | undefined;
      expect(backupMai).toBeDefined();
      expect(JSON.parse(backupMai!.data_json).compaction).toEqual({ idle: { enabled: true, percent: 60 } });
    } finally {
      backupDb.close();
    }

    // Live case resolved settings & source after migration.
    const maiAfter = dbReadEntry(mainStore, arcOperatorKey);
    expect(maiAfter?.compaction).toBeUndefined();
    expect(resolveCompactionSettings({ config: undefined, sessionKey: arcOperatorKey, entry: maiAfter })).toMatchObject(
      {
        idle: { enabled: true, percent: 60 },
        source: { idleEnabled: "default", idlePercent: "default" },
      },
    );

    const mainAfter = dbReadEntry(mainStore, mainMainKey);
    expect(mainAfter?.compaction).toBeUndefined();
    expect(resolveCompactionSettings({ config: undefined, sessionKey: mainMainKey, entry: mainAfter })).toMatchObject({
      idle: { enabled: true, percent: 30 },
      source: { idleEnabled: "default", idlePercent: "default" },
    });

    const adminAfter = dbReadEntry(mainStore, adminChatKey);
    expect(adminAfter?.compaction).toBeUndefined();
    expect(resolveCompactionSettings({ config: undefined, sessionKey: adminChatKey, entry: adminAfter })).toMatchObject(
      {
        idle: { enabled: true, percent: 30 },
        source: { idleEnabled: "default", idlePercent: "default" },
      },
    );

    const customAfter = dbReadEntry(mainStore, operatorCustomKey);
    expect(customAfter?.compaction).toEqual({ trigger: { percent: 50 }, summary: { percent: 5 } });
    expect(customAfter?.updatedAt).toBe(1_795_777_000_000);
    expect(
      resolveCompactionSettings({ config: undefined, sessionKey: operatorCustomKey, entry: customAfter }),
    ).toMatchObject({
      trigger: { percent: 50 },
      summary: { percent: 5 },
      idle: { enabled: true, percent: 30 },
      source: { trigger: "session", summary: "session", idleEnabled: "default", idlePercent: "default" },
    });

    // Every non-eligible session kept its stored compaction.idle untouched.
    for (const [store, key, expectedPercent] of [
      [mainStore, httpSessionKey, 45],
      [mainStore, contactDmKey, 45],
      [mainStore, groupChatKey, 45],
      [mainStore, a2aKey, 45],
      [mainStore, mcpKey, 45],
      [mainStore, subagentKey, 40],
      [mainStore, harnessKey, 40],
      [mainStore, cronKey, 40],
      [mainStore, flowKey, 40],
      [otherStore, otherAgentKey, 50],
    ] as const) {
      expect(dbReadEntry(store, key)?.compaction?.idle, key).toEqual({ enabled: true, percent: expectedPercent });
    }

    // Logs recorded each migrated session and the summary.
    expect(lines).toContainEqual(
      expect.stringContaining(`evt=compaction_idle_defaults_migrated session=${arcOperatorKey}`),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(`evt=compaction_idle_defaults_migrated session=${mainMainKey}`),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(`evt=compaction_idle_defaults_migrated session=${adminChatKey}`),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(`evt=compaction_idle_defaults_migrated session=${operatorCustomKey}`),
    );
    expect(lines).toContainEqual(expect.stringContaining("evt=compaction_idle_defaults_migration_complete migrated=4"));

    // Second boot: already-marked, does nothing, takes no second backup, and preserves a post-migration explicit override.
    lines = [];
    dbUpsertEntry(mainStore, adminChatKey, {
      ...adminAfter!,
      compaction: { idle: { enabled: false, percent: 70 } },
    });
    const second = await boot();
    expect(second).toEqual([
      expect.objectContaining({
        id: MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
        outcome: "already-marked",
        verified: null,
      }),
    ]);
    expect(listBackups()).toHaveLength(1);
    expect(lines).toEqual([]);
    expect(dbReadEntry(mainStore, adminChatKey)?.compaction?.idle).toEqual({ enabled: false, percent: 70 });
  });

  it("marks itself adopted without creating a backup when no eligible main row stores idle settings", async () => {
    const mainStore = mainStorePath();
    dbUpsertEntry(mainStore, "agent:main:main", makeEntry(OPERATOR_WEBCHAT, OPERATOR_WROTE));

    const results = await boot();
    expect(results).toEqual([
      expect.objectContaining({
        id: MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
        outcome: "adopted",
        verified: true,
      }),
    ]);
    expect(listBackups()).toEqual([]);
  });

  it("refuses to modify sessions.db or write its marker when the backup cannot be written", async () => {
    const mainStore = mainStorePath();
    const key = "agent:main:main";
    dbUpsertEntry(
      mainStore,
      key,
      makeEntry(OPERATOR_WEBCHAT, { ...OPERATOR_WROTE, compaction: { idle: { enabled: true, percent: 30 } } }),
    );
    // Block the backup directory with a regular file so mkdir/snapshot fails.
    fs.writeFileSync(path.join(stateDir, PRE_MIGRATION_COPY_DIRNAME), "not-a-directory");

    const step = createMainIdleCompactionDefaultsMigration();
    const results = await boot(step);
    expect(results).toEqual([
      expect.objectContaining({
        id: MAIN_IDLE_COMPACTION_DEFAULTS_MIGRATION_ID,
        outcome: "failed",
      }),
    ]);
    // Original stored idle setting stays untouched.
    expect(dbReadEntry(mainStore, key)?.compaction?.idle).toEqual({ enabled: true, percent: 30 });
  });
});
