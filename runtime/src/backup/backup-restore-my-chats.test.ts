import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { claimGatewayProcessOwnership, type GatewayProcessOwnershipClaim } from "../infra/gateway-process-context.js";
import { migration as backfillVoiceOperatorParticipation } from "../migrations/2026-12-14-backfill-voice-operator-participation.js";
import { migration as clearNonOperatorUnread } from "../migrations/2026-12-14-clear-non-operator-unread.js";
import {
  clearPlayerOneMigrationMarkersIntroducedAfter,
  playerOneMigrationMarkerKey,
  runPlayerOneMigrations,
} from "../migrations/index.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "../sidebar/operator-participation-backfill.js";
import {
  OWNER_FALLBACK_OPERATOR_ID,
  PRIMARY_OWNER_META_KEY,
  getOperatorLastAt,
} from "../sidebar/operator-participation.js";
import { listSidebarChats } from "../sidebar/store.js";
import { applyPendingRestore } from "./boot-restore.js";
import type { FreshCheckSources } from "./fresh-check.js";
import {
  INSTANCE_ARCHIVE_PATHS,
  PENDING_RESTORE_JOURNAL_PATH,
  type ImportResolutionV7,
  type InstanceBundle,
  type InstanceRowDumpEntry,
  type PendingRestoreJournal,
} from "./full-contracts.js";
import { StagedArchive } from "./import-archive.js";
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { getImport } from "./registry.js";
import { resolveRestoreRoots } from "./restore-roots.js";
import { ZipPartWriter } from "./zip-stream.js";

const TARGET_RUNTIME = "4.0.70";
const TARGET_OWNER_ID = "user-target-owner";
const SOURCE_OWNER_ID = "user-source-owner";
const AT = "2026-12-01T10:00:00.000Z";
const quiet = { info: () => {}, warn: () => {} };

type RawTranscriptRecord = Record<string, unknown>;

type SampleChat = {
  sessionKey: string;
  sessionId: string;
  title: string;
  unread?: boolean;
  unreadAgentCount?: number;
  updatedAt?: string;
  entries: readonly RawTranscriptRecord[];
};

type ParticipationDumpRow = {
  operator_id: string;
  session_key: string;
  last_at: string;
  project_id?: string;
  agent_id?: string;
};

type SampleBackupOptions = {
  sourceRuntimeVersion: string;
  chats: readonly SampleChat[];
  withInstance?: boolean;
  /** When defined, packs a `session_operator_last` row dump in `instance`; when omitted, simulates a pre-4.0.69 backup. */
  participationRows?: readonly ParticipationDumpRow[];
};

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};
let gatewayOwnership: GatewayProcessOwnershipClaim | undefined;

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function operatorTextEntry(id: string, text: string, iso: string): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.parse(iso),
      provenance: { kind: "external_user", origin: "operator", sourceChannel: "webchat" },
    },
  };
}

function assistantEntry(id: string, text: string, iso: string): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "assistant",
      provider: "a-provider",
      model: "a-model",
      content: [{ type: "text", text }],
      timestamp: Date.parse(iso),
    },
  };
}

function systemNoticeEntry(id: string, text: string, iso: string): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.parse(iso),
      provenance: { kind: "internal_system" },
    },
  };
}

function outsideContactEntry(id: string, text: string, iso: string): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "user",
      senderLabel: "Outside Contact",
      content: [{ type: "text", text: `Sender (untrusted metadata):\n${text}` }],
      timestamp: Date.parse(iso),
    },
  };
}

function voiceCallStartedEntry(
  id: string,
  iso: string,
  data: {
    callId: string;
    transport: "pipecat" | "telephony";
    startedByOrigin?: string;
    startedByOperatorId?: string;
  },
): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "user",
      content: [{ type: "text", text: "[Voice call started]" }],
      timestamp: Date.parse(iso),
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "mode-change",
        data: { event: "call-started", surface: "voice", ...data },
      },
    },
  };
}

function voiceOperatorLineEntry(id: string, text: string, iso: string, callId: string): RawTranscriptRecord {
  return {
    type: "message",
    id,
    timestamp: iso,
    message: {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.parse(iso),
      remoteLiveVoice: { speaker: "operator", callId },
    },
  };
}

function freshWorld(): Partial<FreshCheckSources> {
  return {
    listCandidates: async () => [],
    workspaceFacts: () => new Map(),
    projects: () => [{ id: DEFAULT_PROJECT_ID, name: "Default" }],
    channels: () => undefined,
    providerAccountIds: async () => [],
    apiKeys: () => [],
    vaultItems: async () => [],
    hostedSites: () => [],
    dynamicTools: async () => [],
    installedHooks: () => [],
    installedPlugins: () => [],
    a2aPairings: () => [],
    webhookEndpoints: () => [],
    phoneLines: () => [],
    teamChat: () => [],
    modelRouting: () => [],
    providerConnections: () => [],
    teams: () => [],
  };
}

function buildTranscriptJsonl(sessionId: string, entries: readonly RawTranscriptRecord[]): string {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: AT,
    cwd: "/sample",
    playerOneSessionVersion: 1,
  };
  return `${[header, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`;
}

async function stageSampleBackup(importId: string, opts: SampleBackupOptions): Promise<void> {
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];

  for (const chat of opts.chats) {
    const segment = flowArchiveSegment(chat.sessionKey);
    const transcriptArchivePath = `chats/${segment}/transcript.jsonl`;
    const transcriptJsonl = buildTranscriptJsonl(chat.sessionId, chat.entries);
    const chatPath = `chats/${segment}/chat.json`;
    const updatedAt = chat.updatedAt ?? AT;
    const unreadAgentCount = chat.unreadAgentCount ?? 0;
    const unread = chat.unread ?? unreadAgentCount > 0;
    const chatJson = JSON.stringify({
      bundleVersion: 2,
      sessionKey: chat.sessionKey,
      sessionId: chat.sessionId,
      agentId: "main",
      projectId: DEFAULT_PROJECT_ID,
      title: chat.title,
      titleSource: "user",
      header: { version: 3, playerOneSessionVersion: 1, timestamp: AT },
      catalogue: {
        messageCount: chat.entries.length,
        unread,
        unreadAgentCount,
        lastTextAt: updatedAt,
        createdAt: AT,
        updatedAt,
      },
      runtime: {},
      links: {
        reportsTo: null,
        spawnedBy: null,
        parentSessionKey: null,
        rootSessionKey: null,
        childSessionKeys: [],
        handoffFromSessionKey: null,
      },
      attachments: [],
      transcript: {
        path: transcriptArchivePath,
        entryLines: chat.entries.length,
        bytes: Buffer.byteLength(transcriptJsonl),
        redacted: false,
      },
    });
    files.push([transcriptArchivePath, transcriptJsonl], [chatPath, chatJson]);
    entities.push({
      type: "chat",
      id: chat.sessionKey,
      name: chat.title,
      path: chatPath,
      sha256: sha(chatJson),
      bytes: Buffer.byteLength(chatJson),
      deps: [],
      partNumber: 1,
      logicalKey: chat.sessionKey,
    });
  }

  if (opts.withInstance !== false) {
    const rows: InstanceRowDumpEntry[] = [];
    if (opts.participationRows !== undefined) {
      const normalized = opts.participationRows.map((row) => ({
        operator_id: row.operator_id,
        session_key: row.session_key,
        last_at: row.last_at,
        project_id: row.project_id ?? DEFAULT_PROJECT_ID,
        agent_id: row.agent_id ?? "main",
      }));
      const dumpJsonl = normalized.map((row) => JSON.stringify(row)).join("\n") + (normalized.length ? "\n" : "");
      const archivePath = "instance/rows/1p.db/session_operator_last.jsonl";
      files.push([archivePath, dumpJsonl]);
      rows.push({
        censusKey: "table:1p.db:session_operator_last",
        database: "1p.db",
        table: "session_operator_last",
        archivePath,
        columns: ["operator_id", "session_key", "last_at", "project_id", "agent_id"],
        rowCount: normalized.length,
        sha256: sha(dumpJsonl),
        filter: null,
        secret: false,
      });
    }

    const config = JSON.stringify({ ui: { theme: "dark" } });
    files.push([INSTANCE_ARCHIVE_PATHS.config, config]);
    const bundle: InstanceBundle = {
      bundleVersion: 1,
      sourceRuntimeVersion: opts.sourceRuntimeVersion,
      sourceRoots: { state: "/source/state", home: "/source/home", cfg: "state" },
      includesSecrets: false,
      configKeys: ["ui"],
      files: [],
      databases: [],
      rows,
      vault: null,
      omitted: { vaultItems: [], secretStores: [] },
      unclassified: [],
      sourceA2aOrigin: null,
    };
    const bundleJson = JSON.stringify(bundle);
    files.push([INSTANCE_ARCHIVE_PATHS.primary, bundleJson]);
    entities.push({
      type: "instance",
      id: "instance",
      name: "This Arc",
      path: INSTANCE_ARCHIVE_PATHS.primary,
      sha256: sha(bundleJson),
      bytes: Buffer.byteLength(bundleJson),
      deps: [],
      partNumber: 1,
    });
  }

  const manifest = {
    schemaVersion: 6,
    exportId: "expMyChats1",
    partNumber: 1,
    partCount: 1,
    platformVersion: opts.sourceRuntimeVersion,
    createdAt: AT,
    createdBy: {},
    selection: {},
    flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
    scope: { kind: "allProjects" },
    projects: [],
    memberships: [],
    globalLinks: [],
    foldSourceConnections: [],
    entities,
    parts: [],
  };

  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expMyChats1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

/**
 * Boot a fresh empty target Arc owned by `primaryOwnerId` where the one-time
 * backfill and the 4.0.69 unread/voice migrations already finished on 0 chats.
 */
function bootFreshTarget(primaryOwnerId: string | null = TARGET_OWNER_ID): void {
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, JSON.stringify({ agents: { list: [{ id: "main" }] } }));
  const db = getPlayerOneDb();
  const upsertMeta = db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  if (primaryOwnerId !== null) {
    upsertMeta.run(PRIMARY_OWNER_META_KEY, primaryOwnerId);
  }
  upsertMeta.run(OPERATOR_BACKFILL_DONE_META_KEY, AT);
  upsertMeta.run(
    playerOneMigrationMarkerKey(clearNonOperatorUnread.id),
    JSON.stringify({ completedAt: AT, introducedIn: "4.0.69", kind: "boot-once", outcome: "ran" }),
  );
  upsertMeta.run(
    playerOneMigrationMarkerKey(backfillVoiceOperatorParticipation.id),
    JSON.stringify({ completedAt: AT, introducedIn: "4.0.69", kind: "boot-once", outcome: "ran" }),
  );
}

function installAuthUsers(users: readonly PlayerOneAuthUser[]): void {
  const byId = new Map(users.map((user) => [user.id, user]));
  setProcessPlayerOneAuthServiceForTest({
    getUser: (id: string) => byId.get(id) ?? null,
    getUserByDeviceId: () => null,
    listUsers: () => [...users],
  } as unknown as PlayerOneAuthService);
}

function makeAuthUser(
  id: string,
  role: PlayerOneAuthUser["role"],
  opts: { isSeedUser?: boolean } = {},
): PlayerOneAuthUser {
  return {
    id,
    username: id,
    role,
    createdAt: AT,
    isSeedUser: Boolean(opts.isSeedUser),
  };
}

function listMyChats(operatorId: string = TARGET_OWNER_ID) {
  return listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    participatedByOperatorId: operatorId,
    includePinned: true,
    limit: 50,
  }).sessions;
}

function listAllChats() {
  return listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    includePinned: true,
    limit: 50,
  }).sessions;
}

function participationRowsFor(sessionKey: string): Array<{ operator_id: string; last_at: string }> {
  return getPlayerOneDb()
    .prepare("SELECT operator_id, last_at FROM session_operator_last WHERE session_key = ? ORDER BY operator_id")
    .all(sessionKey) as Array<{ operator_id: string; last_at: string }>;
}

function unreadByKey(): Record<string, { unread: boolean; unreadAgentCount: number }> {
  const rows = getPlayerOneDb()
    .prepare("SELECT sessionKey, unread, unreadAgentCount FROM session_index ORDER BY sessionKey")
    .all() as Array<{ sessionKey: string; unread: number; unreadAgentCount: number }>;
  return Object.fromEntries(
    rows.map((row) => [row.sessionKey, { unread: row.unread === 1, unreadAgentCount: row.unreadAgentCount }]),
  );
}

async function runFullRestoreAndBootMigrations(opts: SampleBackupOptions & { actor?: string }) {
  const actor = opts.actor ?? "operator";
  const rec = createImportRecord(actor);
  await stageSampleBackup(rec.id, { ...opts, withInstance: true });
  const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
  startPreview(rec.id, checks);
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

  const resolution: ImportResolutionV7 = {
    missingDeps: "skip",
    defaultCollision: "skip",
    selection: { mode: "all", except: [] },
  };
  const plan = planImportV7(rec.id, resolution);
  await startApply(
    rec.id,
    { resolution, planDigest: plan.planDigest, actor },
    { requestRestart: vi.fn(async () => "restarting" as const), checks },
  );
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("awaiting_restart");

  // Simulate process restart before boot-restore and startup migrations run.
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();

  const roots = resolveRestoreRoots();
  const journalPath = join(roots.state, PENDING_RESTORE_JOURNAL_PATH);
  if (existsSync(journalPath)) {
    const staged = JSON.parse(readFileSync(journalPath, "utf-8")) as PendingRestoreJournal;
    staged.targetRuntimeVersion = TARGET_RUNTIME;
    writeFileSync(journalPath, JSON.stringify(staged, null, 2));
  }
  const bootMigrations = [backfillVoiceOperatorParticipation, clearNonOperatorUnread];
  const outcome = await applyPendingRestore({
    roots,
    runtimeVersion: TARGET_RUNTIME,
    oldestMigrationRelease: async () => "0.3.177",
    mergeConfig: async () => {},
    clearMarkers: async (db, release) => clearPlayerOneMigrationMarkersIntroducedAfter(db, release, bootMigrations),
    log: quiet,
  });
  expect(outcome?.ok).toBe(true);

  const summary = runPlayerOneMigrations({ migrations: bootMigrations, log: quiet });
  expect(summary.skippedReason).toBeNull();
  return { outcome, summary };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-my-chats-"));
  savedEnv = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    WORKSPACE_BASE_PATH: process.env.WORKSPACE_BASE_PATH,
  };
  process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
  process.env.PLAYER_ONE_HOME = join(tmp, "home");
  process.env.PLAYER_ONE_CONFIG_PATH = join(tmp, "state", "1p.json");
  process.env.WORKSPACE_BASE_PATH = join(tmp, "workspace-base");
  mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  mkdirSync(process.env.PLAYER_ONE_HOME, { recursive: true });
  clearConfigCache();
  setSessionsDbPathForTests(join(tmp, "state", "sessions.db"));
  setOrchestrationDbPathForTests(join(tmp, "state", "jobs", "orchestration.db"));
  setPlayerOneDbPathForTests(join(tmp, "state", "1p.db"));
  setProcessPlayerOneAuthServiceForTest(undefined);
  gatewayOwnership = claimGatewayProcessOwnership();
});

afterEach(() => {
  vi.restoreAllMocks();
  setProcessPlayerOneAuthServiceForTest(undefined);
  gatewayOwnership?.release();
  gatewayOwnership = undefined;
  closeOrchestrationDb();
  closePlayerOneDb();
  closeSessionsDb();
  setOrchestrationDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("My chats participation and unread marks after restore and import", () => {
  it("full restore of a today backup onto another Arc remaps to this Arc's person with one entry per chat", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const chat1 = "agent:main:aa:today-1";
    const chat2 = "agent:main:aa:today-2";
    const agentOnly = "agent:main:aa:today-agent-only";
    const t1 = "2026-12-10T09:00:00.000Z";
    const t2 = "2026-12-12T14:30:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: chat1,
          sessionId: "sid-today-1",
          title: "Older today chat",
          unreadAgentCount: 2,
          entries: [
            operatorTextEntry("e1", "First prompt", t1),
            assistantEntry("e2", "Answer one", "2026-12-10T09:01:00.000Z"),
          ],
        },
        {
          sessionKey: chat2,
          sessionId: "sid-today-2",
          title: "Newer today chat",
          unreadAgentCount: 1,
          entries: [
            operatorTextEntry("e1", "Second prompt", t2),
            assistantEntry("e2", "Answer two", "2026-12-12T14:31:00.000Z"),
          ],
        },
        {
          sessionKey: agentOnly,
          sessionId: "sid-today-agent",
          title: "Agent only chat",
          unreadAgentCount: 0,
          entries: [systemNoticeEntry("e1", "[system] Scheduled wakeup", AT), assistantEntry("e2", "Done.", AT)],
        },
      ],
      // Source Arc had a different owner id (plus a stray __owner__ row for chat1 with an older timestamp).
      participationRows: [
        { operator_id: "__owner__", session_key: chat1, last_at: "2026-12-09T00:00:00.000Z" },
        { operator_id: SOURCE_OWNER_ID, session_key: chat1, last_at: t1 },
        { operator_id: SOURCE_OWNER_ID, session_key: chat2, last_at: t2 },
      ],
    });

    const myChats = listMyChats(TARGET_OWNER_ID);
    expect(myChats.map((row) => row.sessionKey)).toEqual([chat2, chat1]);
    expect(getOperatorLastAt(TARGET_OWNER_ID, chat1)).toBe(t1);
    expect(getOperatorLastAt(TARGET_OWNER_ID, chat2)).toBe(t2);
    // No duplicate or dead source-id rows remain for any chat.
    expect(participationRowsFor(chat1)).toEqual([{ operator_id: TARGET_OWNER_ID, last_at: t1 }]);
    expect(participationRowsFor(chat2)).toEqual([{ operator_id: TARGET_OWNER_ID, last_at: t2 }]);
    expect(participationRowsFor(agentOnly)).toEqual([]);

    expect(
      listAllChats()
        .map((row) => row.sessionKey)
        .toSorted(),
    ).toEqual([agentOnly, chat1, chat2].toSorted());
    expect(unreadByKey()[chat1]).toEqual({ unread: true, unreadAgentCount: 2 });
    expect(unreadByKey()[chat2]).toEqual({ unread: true, unreadAgentCount: 1 });
  });

  it("full restore of a multi-person backup keeps another person's chats out of this person's My chats", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    bootFreshTarget(aliceId);

    const aliceChat = "agent:main:aa:multi-alice";
    const bobChat = "agent:main:aa:multi-bob";
    const sharedChat = "agent:main:aa:multi-shared";
    const tAlice = "2026-12-11T10:00:00.000Z";
    const tBob = "2026-12-12T10:00:00.000Z";
    const tSharedAlice = "2026-12-13T10:00:00.000Z";
    const tSharedBob = "2026-12-13T11:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: aliceChat,
          sessionId: "sid-multi-alice",
          title: "Alice only",
          unreadAgentCount: 1,
          entries: [operatorTextEntry("e1", "Alice wrote this", tAlice), assistantEntry("e2", "Ok Alice", tAlice)],
        },
        {
          sessionKey: bobChat,
          sessionId: "sid-multi-bob",
          title: "Bob only",
          unreadAgentCount: 2,
          entries: [operatorTextEntry("e1", "Bob wrote this", tBob), assistantEntry("e2", "Ok Bob", tBob)],
        },
        {
          sessionKey: sharedChat,
          sessionId: "sid-multi-shared",
          title: "Shared chat",
          unreadAgentCount: 1,
          entries: [
            operatorTextEntry("e1", "Alice here", tSharedAlice),
            operatorTextEntry("e2", "Bob here", tSharedBob),
            assistantEntry("e3", "Got both", tSharedBob),
          ],
        },
      ],
      participationRows: [
        { operator_id: aliceId, session_key: aliceChat, last_at: tAlice },
        { operator_id: bobId, session_key: bobChat, last_at: tBob },
        { operator_id: aliceId, session_key: sharedChat, last_at: tSharedAlice },
        { operator_id: bobId, session_key: sharedChat, last_at: tSharedBob },
      ],
    });

    // Alice never sees Bob-only chat in My chats, and no duplicate rows are added.
    expect(listMyChats(aliceId).map((row) => row.sessionKey)).toEqual([sharedChat, aliceChat]);
    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual([sharedChat, bobChat]);
    expect(participationRowsFor(bobChat)).toEqual([{ operator_id: bobId, last_at: tBob }]);
    expect(participationRowsFor(aliceChat)).toEqual([{ operator_id: aliceId, last_at: tAlice }]);
    expect(participationRowsFor(sharedChat)).toEqual([
      { operator_id: aliceId, last_at: tSharedAlice },
      { operator_id: bobId, last_at: tSharedBob },
    ]);
  });

  it("full restore of a multi-person backup onto an unrelated user id fails closed for My chats", async () => {
    const targetCarol = "user-target-carol";
    bootFreshTarget(targetCarol);

    const aliceChat = "agent:main:aa:multi-unknown-alice";
    const bobChat = "agent:main:aa:multi-unknown-bob";
    const tAlice = "2026-12-11T10:00:00.000Z";
    const tBob = "2026-12-12T10:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: aliceChat,
          sessionId: "sid-mu-alice",
          title: "Source Alice",
          unreadAgentCount: 1,
          entries: [operatorTextEntry("e1", "Alice prompt", tAlice), assistantEntry("e2", "Ok", tAlice)],
        },
        {
          sessionKey: bobChat,
          sessionId: "sid-mu-bob",
          title: "Source Bob",
          unreadAgentCount: 2,
          entries: [operatorTextEntry("e1", "Bob prompt", tBob), assistantEntry("e2", "Ok", tBob)],
        },
      ],
      participationRows: [
        { operator_id: "user-source-alice", session_key: aliceChat, last_at: tAlice },
        { operator_id: "user-source-bob", session_key: bobChat, last_at: tBob },
      ],
    });

    // Cannot tell which of two unknown source people is Carol, so neither person's chats are attributed to Carol.
    expect(listMyChats(targetCarol)).toEqual([]);
    expect(
      listAllChats()
        .map((row) => row.sessionKey)
        .toSorted(),
    ).toEqual([aliceChat, bobChat].toSorted());
    expect(unreadByKey()[aliceChat]).toEqual({ unread: true, unreadAgentCount: 1 });
    expect(unreadByKey()[bobChat]).toEqual({ unread: true, unreadAgentCount: 2 });
  });

  it("chosen chats with Keep what's here appear in My chats with real times, excluding non-operator chats", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const liveKey = "agent:main:aa:live-existing";
    const liveAt = "2026-12-20T12:00:00.000Z";
    importChats([
      {
        sessionKey: liveKey,
        sessionId: "sid-live",
        agentId: "main",
        title: "Live existing",
        unread: true,
        unreadAgentCount: 1,
        messageCount: 2,
        createdAt: liveAt,
        updatedAt: liveAt,
      },
    ]);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(TARGET_OWNER_ID, liveKey, liveAt, DEFAULT_PROJECT_ID);

    const opKey = "agent:main:aa:chosen-op";
    const voiceOpKey = "agent:main:voice:chosen-browser";
    const agentOnlyKey = "agent:main:aa:chosen-agent-only";
    const cronKey = "agent:main:cron:chosen-daily";
    const outsideKey = "agent:main:aa:chosen-outside";
    const phoneKey = "agent:main:voice:chosen-phone";
    const tOp = "2026-11-10T08:30:00.000Z";
    const tVoice = "2026-11-12T15:00:00.000Z";

    const rec = createImportRecord("operator");
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: liveKey,
          sessionId: "sid-live-backup",
          title: "Older backup copy of live chat",
          unreadAgentCount: 9,
          entries: [operatorTextEntry("e1", "Old message", "2026-11-01T00:00:00.000Z")],
        },
        {
          sessionKey: opKey,
          sessionId: "sid-chosen-op",
          title: "Operator chosen chat",
          unreadAgentCount: 2,
          entries: [
            operatorTextEntry("e1", "Earlier note", "2026-11-09T08:00:00.000Z"),
            operatorTextEntry("e2", "Latest operator message", tOp),
            assistantEntry("e3", "Reply to operator", "2026-11-10T08:31:00.000Z"),
          ],
        },
        {
          sessionKey: voiceOpKey,
          sessionId: "sid-chosen-voice-op",
          title: "Browser voice call",
          unreadAgentCount: 1,
          entries: [
            voiceCallStartedEntry("e1", "2026-11-12T14:59:00.000Z", {
              callId: "call-browser-1",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: SOURCE_OWNER_ID,
            }),
            voiceOperatorLineEntry("e2", "Spoken question", tVoice, "call-browser-1"),
            assistantEntry("e3", "Spoken reply", "2026-11-12T15:01:00.000Z"),
          ],
        },
        {
          sessionKey: agentOnlyKey,
          sessionId: "sid-chosen-agent",
          title: "Agent only",
          unreadAgentCount: 0,
          entries: [systemNoticeEntry("e1", "[system] Wake", AT), assistantEntry("e2", "Done", AT)],
        },
        {
          sessionKey: cronKey,
          sessionId: "sid-chosen-cron",
          title: "Scheduled task",
          unreadAgentCount: 0,
          entries: [operatorTextEntry("e1", "Run schedule", AT), assistantEntry("e2", "Ran", AT)],
        },
        {
          sessionKey: outsideKey,
          sessionId: "sid-chosen-outside",
          title: "Outside contact",
          unreadAgentCount: 0,
          entries: [outsideContactEntry("e1", "Hello from outside", AT), assistantEntry("e2", "Hi", AT)],
        },
        {
          sessionKey: phoneKey,
          sessionId: "sid-chosen-phone",
          title: "Phone call",
          unreadAgentCount: 0,
          entries: [
            voiceCallStartedEntry("e1", AT, { callId: "call-tel-1", transport: "telephony" }),
            voiceOperatorLineEntry("e2", "Caller line", AT, "call-tel-1"),
          ],
        },
      ],
    });

    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: {
        mode: "some",
        ids: [liveKey, opKey, voiceOpKey, agentOnlyKey, cronKey, outsideKey, phoneKey].map((key) => `chat:${key}`),
      },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");

    // My chats shows only chats the person wrote in, ordered by last-written time (not import time).
    expect(listMyChats(TARGET_OWNER_ID).map((row) => row.sessionKey)).toEqual([liveKey, voiceOpKey, opKey]);
    expect(getOperatorLastAt(TARGET_OWNER_ID, opKey)).toBe(tOp);
    expect(getOperatorLastAt(TARGET_OWNER_ID, voiceOpKey)).toBe(tVoice);
    expect(getOperatorLastAt(TARGET_OWNER_ID, liveKey)).toBe(liveAt);
    expect(participationRowsFor(voiceOpKey)).toEqual([{ operator_id: TARGET_OWNER_ID, last_at: tVoice }]);
    for (const excluded of [agentOnlyKey, cronKey, outsideKey, phoneKey]) {
      expect(participationRowsFor(excluded), excluded).toEqual([]);
    }

    // All shows every chat; unread marks are preserved (and live chat stays kept).
    expect(listAllChats().length).toBeGreaterThanOrEqual(6);
    expect(unreadByKey()[opKey]).toEqual({ unread: true, unreadAgentCount: 2 });
    expect(unreadByKey()[voiceOpKey]).toEqual({ unread: true, unreadAgentCount: 1 });
    expect(unreadByKey()[liveKey]).toEqual({ unread: true, unreadAgentCount: 1 });
  });

  it("chosen chats with Overwrite appear in My chats while keeping any newer existing entry", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const liveKey = "agent:main:aa:ow-live";
    const trashedKey = "agent:main:aa:ow-trashed";
    const liveAt = "2026-12-20T12:00:00.000Z";
    const trashedNewerAt = "2026-12-19T12:00:00.000Z";
    importChats([
      {
        sessionKey: liveKey,
        sessionId: "sid-ow-live",
        agentId: "main",
        title: "Live chat",
        unread: true,
        unreadAgentCount: 1,
        messageCount: 2,
        createdAt: liveAt,
        updatedAt: liveAt,
      },
      {
        sessionKey: trashedKey,
        sessionId: "sid-ow-trashed-old",
        agentId: "main",
        title: "Trashed chat",
        messageCount: 2,
        createdAt: trashedNewerAt,
        updatedAt: trashedNewerAt,
        deletedAt: trashedNewerAt,
      },
    ]);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(TARGET_OWNER_ID, liveKey, liveAt, DEFAULT_PROJECT_ID);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(TARGET_OWNER_ID, trashedKey, trashedNewerAt, DEFAULT_PROJECT_ID);

    const newKey = "agent:main:aa:ow-new";
    const tNew = "2026-11-18T11:00:00.000Z";
    const tTrashedOlder = "2026-11-05T10:00:00.000Z";

    const rec = createImportRecord("operator");
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: liveKey,
          sessionId: "sid-ow-live-backup",
          title: "Backup live",
          unreadAgentCount: 5,
          entries: [operatorTextEntry("e1", "Old live", "2026-11-01T00:00:00.000Z")],
        },
        {
          sessionKey: trashedKey,
          sessionId: "sid-ow-trashed-reimported",
          title: "Re-imported from Trash",
          unreadAgentCount: 2,
          entries: [operatorTextEntry("e1", "Older backup message", tTrashedOlder), assistantEntry("e2", "Ok", AT)],
        },
        {
          sessionKey: newKey,
          sessionId: "sid-ow-new",
          title: "New overwrite chat",
          unreadAgentCount: 3,
          entries: [operatorTextEntry("e1", "New overwrite prompt", tNew), assistantEntry("e2", "Done", AT)],
        },
      ],
    });

    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "overwrite",
      // Live chats refuse in-place overwrite until moved to Trash; re-importing a
      // trashed chat and importing a new chat under Overwrite must both populate My chats.
      selection: { mode: "some", ids: [trashedKey, newKey].map((key) => `chat:${key}`) },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");

    expect(listMyChats(TARGET_OWNER_ID).map((row) => row.sessionKey)).toEqual([liveKey, trashedKey, newKey]);
    expect(getOperatorLastAt(TARGET_OWNER_ID, newKey)).toBe(tNew);
    // An already-here newer entry stays newer.
    expect(getOperatorLastAt(TARGET_OWNER_ID, trashedKey)).toBe(trashedNewerAt);
    expect(getOperatorLastAt(TARGET_OWNER_ID, liveKey)).toBe(liveAt);
    expect(unreadByKey()[newKey]).toEqual({ unread: true, unreadAgentCount: 3 });
    expect(unreadByKey()[trashedKey]).toEqual({ unread: true, unreadAgentCount: 2 });
  });

  it("full restore of a pre-4.0.69 backup writes My chats before clear-non-operator-unread runs", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const opKey = "agent:main:aa:pre69-op";
    const voiceOpKey = "agent:main:voice:pre69-browser";
    const agentOnlyKey = "agent:main:aa:pre69-agent-only";
    const cronKey = "agent:main:cron:pre69-job";
    const outsideKey = "agent:main:email:pre69-ext";
    const tOp = "2026-10-15T09:00:00.000Z";
    const tVoice = "2026-10-20T16:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.49",
      participationRows: undefined,
      chats: [
        {
          sessionKey: opKey,
          sessionId: "sid-pre69-op",
          title: "Pre-4.0.69 operator chat",
          unreadAgentCount: 4,
          entries: [
            operatorTextEntry("e1", "Question from 4.0.49", tOp),
            assistantEntry("e2", "Answer from 4.0.49", "2026-10-15T09:02:00.000Z"),
          ],
        },
        {
          sessionKey: voiceOpKey,
          sessionId: "sid-pre69-voice",
          title: "Pre-4.0.69 browser voice",
          unreadAgentCount: 2,
          entries: [
            voiceCallStartedEntry("e1", "2026-10-20T15:59:00.000Z", {
              callId: "call-pre69-1",
              transport: "pipecat",
              startedByOrigin: "operator",
            }),
            voiceOperatorLineEntry("e2", "Voice question", tVoice, "call-pre69-1"),
            assistantEntry("e3", "Voice answer", "2026-10-20T16:01:00.000Z"),
          ],
        },
        {
          sessionKey: agentOnlyKey,
          sessionId: "sid-pre69-agent",
          title: "Pre-4.0.69 agent only",
          unreadAgentCount: 3,
          entries: [systemNoticeEntry("e1", "[system] Background check", AT), assistantEntry("e2", "Checked", AT)],
        },
        {
          sessionKey: cronKey,
          sessionId: "sid-pre69-cron",
          title: "Pre-4.0.69 cron",
          unreadAgentCount: 1,
          entries: [operatorTextEntry("e1", "Cron prompt", AT), assistantEntry("e2", "Cron done", AT)],
        },
        {
          sessionKey: outsideKey,
          sessionId: "sid-pre69-email",
          title: "Pre-4.0.69 email",
          unreadAgentCount: 1,
          entries: [outsideContactEntry("e1", "External email", AT), assistantEntry("e2", "Replied", AT)],
        },
      ],
    });

    // My chats shows only operator chats, ordered by last-written time.
    expect(listMyChats(TARGET_OWNER_ID).map((row) => row.sessionKey)).toEqual([voiceOpKey, opKey]);
    expect(getOperatorLastAt(TARGET_OWNER_ID, opKey)).toBe(tOp);
    expect(getOperatorLastAt(TARGET_OWNER_ID, voiceOpKey)).toBe(tVoice);
    for (const excluded of [agentOnlyKey, cronKey, outsideKey]) {
      expect(participationRowsFor(excluded), excluded).toEqual([]);
    }

    // Operator unread marks survive 2026-12-14-clear-non-operator-unread; stale non-operator unread marks are cleared.
    const unread = unreadByKey();
    expect(unread[opKey]).toEqual({ unread: true, unreadAgentCount: 4 });
    expect(unread[voiceOpKey]).toEqual({ unread: true, unreadAgentCount: 2 });
    expect(unread[agentOnlyKey]).toEqual({ unread: false, unreadAgentCount: 0 });
    expect(unread[cronKey]).toEqual({ unread: false, unreadAgentCount: 0 });
    expect(unread[outsideKey]).toEqual({ unread: false, unreadAgentCount: 0 });

    // Normal-start backfill marker stays untouched so subsequent starts do not fill again.
    expect(
      getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY),
    ).toEqual({ value: AT });
  });

  it("never remaps __owner__ rows to a known non-primary user, even when that user is the only named id in the backup", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const ownerChat = "agent:main:aa:owner-fallback-chat";
    const bobChat = "agent:main:aa:bob-named-chat";
    const missingChat = "agent:main:aa:mixed-missing-chat";
    const tOwner = "2026-12-10T09:00:00.000Z";
    const tBob = "2026-12-11T09:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: ownerChat,
          sessionId: "sid-of-owner",
          title: "Owner fallback chat",
          entries: [operatorTextEntry("e1", "Owner prompt", tOwner), assistantEntry("e2", "Ok", tOwner)],
        },
        {
          sessionKey: bobChat,
          sessionId: "sid-of-bob",
          title: "Bob chat",
          entries: [operatorTextEntry("e1", "Bob prompt", tBob), assistantEntry("e2", "Ok", tBob)],
        },
        {
          sessionKey: missingChat,
          sessionId: "sid-of-missing",
          title: "Missing from mixed dump",
          entries: [operatorTextEntry("e1", "Unattributed prompt", AT), assistantEntry("e2", "Ok", AT)],
        },
      ],
      participationRows: [
        { operator_id: OWNER_FALLBACK_OPERATOR_ID, session_key: ownerChat, last_at: tOwner },
        { operator_id: bobId, session_key: bobChat, last_at: tBob },
      ],
    });

    // __owner__ goes to primary owner Alice, never to co-admin Bob; Bob keeps only his own chat.
    expect(listMyChats(aliceId).map((row) => row.sessionKey)).toEqual([ownerChat]);
    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual([bobChat]);
    expect(participationRowsFor(ownerChat)).toEqual([{ operator_id: aliceId, last_at: tOwner }]);
    expect(participationRowsFor(bobChat)).toEqual([{ operator_id: bobId, last_at: tBob }]);
    // Because {__owner__, bob} is a multi-person backup, a chat missing from the table stays out.
    expect(participationRowsFor(missingChat)).toEqual([]);
  });

  it("keeps __owner__ rows as __owner__ rather than giving them to a known co-admin on a multi-admin Arc without a seed user", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin"), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(null);

    const ownerChat = "agent:main:aa:noseed-owner";
    const bobChat = "agent:main:aa:noseed-bob";
    const tOwner = "2026-12-10T09:00:00.000Z";
    const tBob = "2026-12-11T09:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: ownerChat,
          sessionId: "sid-ns-owner",
          title: "Owner chat",
          entries: [operatorTextEntry("e1", "Owner note", tOwner)],
        },
        {
          sessionKey: bobChat,
          sessionId: "sid-ns-bob",
          title: "Bob chat",
          entries: [operatorTextEntry("e1", "Bob note", tBob)],
        },
      ],
      participationRows: [
        { operator_id: OWNER_FALLBACK_OPERATOR_ID, session_key: ownerChat, last_at: tOwner },
        { operator_id: bobId, session_key: bobChat, last_at: tBob },
      ],
    });

    expect(participationRowsFor(ownerChat)).toEqual([{ operator_id: OWNER_FALLBACK_OPERATOR_ID, last_at: tOwner }]);
    expect(participationRowsFor(bobChat)).toEqual([{ operator_id: bobId, last_at: tBob }]);
  });

  it("reads the instance bundle with apply-instance's size limit and fails without silently writing transcript rows on error", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const bobChat = "agent:main:aa:size-limit-bob";
    const tBob = "2026-12-12T10:00:00.000Z";

    // Part A: simulate an instance bundle larger than 64 MiB (MAX_MANIFEST_BYTES) but within
    // apply-instance's 256 MiB limit; import-run must use the same limit so no transcript row leaks.
    const originalReadBuffer = Reflect.get(StagedArchive.prototype, "readBuffer") as (
      this: StagedArchive,
      name: string,
      maxBytes?: number,
    ) => Promise<Buffer>;
    const readSpy = vi.spyOn(StagedArchive.prototype, "readBuffer").mockImplementation(function (
      this: StagedArchive,
      name: string,
      maxBytes?: number,
    ) {
      if (name === INSTANCE_ARCHIVE_PATHS.primary && maxBytes !== undefined && maxBytes < 256 * 1024 * 1024) {
        return Promise.reject(new Error("archive entry exceeds 64 MiB limit"));
      }
      return originalReadBuffer.call(this, name, maxBytes);
    });

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: bobChat,
          sessionId: "sid-size-bob",
          title: "Bob only chat",
          entries: [operatorTextEntry("e1", "Bob wrote this", tBob), assistantEntry("e2", "Ok", tBob)],
        },
        {
          sessionKey: "agent:main:aa:size-limit-alice",
          sessionId: "sid-size-alice",
          title: "Alice chat",
          entries: [operatorTextEntry("e1", "Alice wrote this", AT)],
        },
      ],
      participationRows: [
        { operator_id: aliceId, session_key: "agent:main:aa:size-limit-alice", last_at: AT },
        { operator_id: bobId, session_key: bobChat, last_at: tBob },
      ],
    });
    readSpy.mockRestore();

    // Bob's chat must carry ONLY Bob's row, never a duplicate Alice row from a silent fallback.
    expect(participationRowsFor(bobChat)).toEqual([{ operator_id: bobId, last_at: tBob }]);

    // Part B: an unreadable instance bundle fails the apply immediately without writing any transcript rows.
    const rec = createImportRecord(aliceId);
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: true,
      chats: [
        {
          sessionKey: "agent:main:aa:corrupt-inst-chat",
          sessionId: "sid-corrupt-inst",
          title: "Should not be written",
          entries: [operatorTextEntry("e1", "Prompt", tBob)],
        },
      ],
      participationRows: [{ operator_id: bobId, session_key: "agent:main:aa:corrupt-inst-chat", last_at: tBob }],
    });
    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status).toBe("previewed");

    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "all", except: [] },
    };
    const plan = planImportV7(rec.id, resolution);
    const failSpy = vi.spyOn(StagedArchive.prototype, "readBuffer").mockImplementation(function (
      this: StagedArchive,
      name: string,
      maxBytes?: number,
    ) {
      if (name === INSTANCE_ARCHIVE_PATHS.primary) {
        return Promise.reject(new Error("corrupt instance bundle"));
      }
      return originalReadBuffer.call(this, name, maxBytes);
    });
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: aliceId },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    failSpy.mockRestore();

    expect(getImport(rec.id)?.status).toBe("failed");
    expect(participationRowsFor("agent:main:aa:corrupt-inst-chat")).toEqual([]);
  });

  it("fills a chat missing from the table from its transcript in a one-person backup, and leaves it out in a multi-person backup", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const dumpedChat = "agent:main:aa:partial-dumped";
    const missingOpChat = "agent:main:aa:partial-missing-op";
    const missingAgentChat = "agent:main:aa:partial-missing-agent";
    const tDump = "2026-12-10T10:00:00.000Z";
    const tTranscriptNewer = "2026-12-15T10:00:00.000Z";
    const tMissing = "2026-12-12T10:00:00.000Z";

    // Part A: one-person backup with a partial session_operator_last table.
    // dumpedChat's transcript has a newer timestamp than its dump row so the test proves
    // dumpedChat comes ONLY from the dump while missingOpChat comes from its transcript.
    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: dumpedChat,
          sessionId: "sid-part-dumped",
          title: "Present in table",
          unreadAgentCount: 1,
          entries: [
            operatorTextEntry("e1", "Newer transcript turn", tTranscriptNewer),
            assistantEntry("e2", "Ok", tDump),
          ],
        },
        {
          sessionKey: missingOpChat,
          sessionId: "sid-part-missing-op",
          title: "Missing from table",
          unreadAgentCount: 3,
          entries: [operatorTextEntry("e1", "Operator prompt", tMissing), assistantEntry("e2", "Reply", tMissing)],
        },
        {
          sessionKey: missingAgentChat,
          sessionId: "sid-part-missing-agent",
          title: "Agent only missing from table",
          unreadAgentCount: 1,
          entries: [systemNoticeEntry("e1", "[system] ping", AT), assistantEntry("e2", "pong", AT)],
        },
      ],
      participationRows: [{ operator_id: SOURCE_OWNER_ID, session_key: dumpedChat, last_at: tDump }],
    });

    expect(listMyChats(TARGET_OWNER_ID).map((row) => row.sessionKey)).toEqual([missingOpChat, dumpedChat]);
    expect(participationRowsFor(dumpedChat)).toEqual([{ operator_id: TARGET_OWNER_ID, last_at: tDump }]);
    expect(participationRowsFor(missingOpChat)).toEqual([{ operator_id: TARGET_OWNER_ID, last_at: tMissing }]);
    expect(participationRowsFor(missingAgentChat)).toEqual([]);
    expect(unreadByKey()[missingOpChat]).toEqual({ unread: true, unreadAgentCount: 3 });
    expect(unreadByKey()[dumpedChat]).toEqual({ unread: true, unreadAgentCount: 1 });

    // Part B: reset to fresh multi-person Arc and restore a multi-person backup with a chat missing from the table.
    closeOrchestrationDb();
    closePlayerOneDb();
    closeSessionsDb();
    const multiDir = join(tmp, "multi-partial");
    mkdirSync(join(multiDir, "state"), { recursive: true });
    mkdirSync(join(multiDir, "home"), { recursive: true });
    process.env.PLAYER_ONE_STATE_DIR = join(multiDir, "state");
    process.env.PLAYER_ONE_HOME = join(multiDir, "home");
    process.env.PLAYER_ONE_CONFIG_PATH = join(multiDir, "state", "1p.json");
    clearConfigCache();
    setSessionsDbPathForTests(join(multiDir, "state", "sessions.db"));
    setOrchestrationDbPathForTests(join(multiDir, "state", "jobs", "orchestration.db"));
    setPlayerOneDbPathForTests(join(multiDir, "state", "1p.db"));

    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const multiMissing = "agent:main:aa:multi-partial-missing";
    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: "agent:main:aa:multi-partial-alice",
          sessionId: "sid-mp-alice",
          title: "Alice",
          entries: [operatorTextEntry("e1", "Alice", AT)],
        },
        {
          sessionKey: "agent:main:aa:multi-partial-bob",
          sessionId: "sid-mp-bob",
          title: "Bob",
          entries: [operatorTextEntry("e1", "Bob", AT)],
        },
        {
          sessionKey: multiMissing,
          sessionId: "sid-mp-missing",
          title: "Missing in multi-person backup",
          entries: [operatorTextEntry("e1", "Who wrote this?", tMissing)],
        },
      ],
      participationRows: [
        { operator_id: aliceId, session_key: "agent:main:aa:multi-partial-alice", last_at: AT },
        { operator_id: bobId, session_key: "agent:main:aa:multi-partial-bob", last_at: AT },
      ],
    });

    expect(listMyChats(aliceId).map((row) => row.sessionKey)).toEqual(["agent:main:aa:multi-partial-alice"]);
    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual(["agent:main:aa:multi-partial-bob"]);
    expect(participationRowsFor(multiMissing)).toEqual([]);
  });

  it("normalizes timestamps before comparing or storing and drops unparseable times", async () => {
    bootFreshTarget(TARGET_OWNER_ID);

    const zVsMsChat = "agent:main:aa:ts-z-vs-ms";
    const offsetChat = "agent:main:aa:ts-offset";
    const badTsChat = "agent:main:aa:ts-invalid";

    // Full restore dump mixing "Z" (lexically > ".500Z" though 500 ms older), "+02:00" (1 h older), and an unreadable time.
    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      chats: [
        {
          sessionKey: zVsMsChat,
          sessionId: "sid-ts-z",
          title: "Z vs fractional ms",
          entries: [operatorTextEntry("e1", "Hi", "2026-12-01T10:00:00.500Z")],
        },
        {
          sessionKey: offsetChat,
          sessionId: "sid-ts-offset",
          title: "Timezone offset",
          entries: [operatorTextEntry("e1", "Hi", "2026-12-01T10:00:00.000Z")],
        },
        {
          sessionKey: badTsChat,
          sessionId: "sid-ts-bad",
          title: "Invalid timestamp",
          entries: [systemNoticeEntry("e1", "[system] note", AT)],
        },
      ],
      participationRows: [
        { operator_id: OWNER_FALLBACK_OPERATOR_ID, session_key: zVsMsChat, last_at: "2026-12-01T10:00:00Z" },
        { operator_id: SOURCE_OWNER_ID, session_key: zVsMsChat, last_at: "2026-12-01T10:00:00.500Z" },
        { operator_id: OWNER_FALLBACK_OPERATOR_ID, session_key: offsetChat, last_at: "2026-12-01T11:00:00+02:00" },
        { operator_id: SOURCE_OWNER_ID, session_key: offsetChat, last_at: "2026-12-01T10:00:00.000Z" },
        { operator_id: SOURCE_OWNER_ID, session_key: badTsChat, last_at: "not-a-valid-date" },
      ],
    });

    expect(participationRowsFor(zVsMsChat)).toEqual([
      { operator_id: TARGET_OWNER_ID, last_at: "2026-12-01T10:00:00.500Z" },
    ]);
    expect(participationRowsFor(offsetChat)).toEqual([
      { operator_id: TARGET_OWNER_ID, last_at: "2026-12-01T10:00:00.000Z" },
    ]);
    expect(participationRowsFor(badTsChat)).toEqual([]);

    // Selective import overwriting a trashed chat whose existing DB row carries unnormalized "Z" spelling.
    const trashedKey = "agent:main:aa:ts-trashed-existing";
    importChats([
      {
        sessionKey: trashedKey,
        sessionId: "sid-ts-trashed-old",
        agentId: "main",
        title: "Trashed with Z timestamp",
        messageCount: 1,
        createdAt: AT,
        updatedAt: AT,
        deletedAt: AT,
      },
    ]);
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(TARGET_OWNER_ID, trashedKey, "2026-12-01T10:00:00Z", DEFAULT_PROJECT_ID);

    const rec = createImportRecord(TARGET_OWNER_ID);
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: trashedKey,
          sessionId: "sid-ts-trashed-new",
          title: "Trashed re-imported with newer fractional ms",
          entries: [operatorTextEntry("e1", "Newer by 500ms", "2026-12-01T10:00:00.500Z")],
        },
      ],
    });
    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(rec.id, checks);
    await settledBackgroundWork(rec.id);
    const resolution: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "overwrite",
      selection: { mode: "some", ids: [`chat:${trashedKey}`] },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: TARGET_OWNER_ID },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");

    expect(getOperatorLastAt(TARGET_OWNER_ID, trashedKey)).toBe("2026-12-01T10:00:00.500Z");
  });

  it("attributes chosen chats on a multi-user Arc to the person who pressed Import (including unknown voice starters) and to the primary owner for an agent", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const bobText = "agent:main:aa:mu-chosen-bob-text";
    const bobUnknownVoice = "agent:main:voice:mu-chosen-unknown-voice";
    const knownAliceVoice = "agent:main:voice:mu-chosen-alice-voice";
    const agentText = "agent:main:aa:mu-chosen-agent-text";
    const agentUnknownVoice = "agent:main:voice:mu-chosen-agent-voice";
    const t1 = "2026-12-10T10:00:00.000Z";
    const t2 = "2026-12-11T10:00:00.000Z";
    const t3 = "2026-12-12T10:00:00.000Z";

    // Part A: co-admin Bob presses Import (real user id as actor).
    const recBob = createImportRecord(bobId);
    await stageSampleBackup(recBob.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: bobText,
          sessionId: "sid-mu-bob-text",
          title: "Text chosen by Bob",
          entries: [operatorTextEntry("e1", "Imported by Bob", t1), assistantEntry("e2", "Ok", t1)],
        },
        {
          sessionKey: bobUnknownVoice,
          sessionId: "sid-mu-bob-uvoice",
          title: "Unknown starter voice chosen by Bob",
          entries: [
            voiceCallStartedEntry("e1", t2, {
              callId: "call-u-1",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: "user-other-arc",
            }),
            voiceOperatorLineEntry("e2", "Spoken on other Arc", t2, "call-u-1"),
          ],
        },
        {
          sessionKey: knownAliceVoice,
          sessionId: "sid-mu-alice-kvoice",
          title: "Known Alice voice chosen by Bob",
          entries: [
            voiceCallStartedEntry("e1", t3, {
              callId: "call-a-1",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: aliceId,
            }),
            voiceOperatorLineEntry("e2", "Alice spoke", t3, "call-a-1"),
          ],
        },
      ],
    });
    const checks = { freshSources: freshWorld(), runtimeVersion: TARGET_RUNTIME, oldestMigrationRelease: null };
    startPreview(recBob.id, checks);
    await settledBackgroundWork(recBob.id);
    const resBob: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "some", ids: [bobText, bobUnknownVoice, knownAliceVoice].map((key) => `chat:${key}`) },
    };
    const planBob = planImportV7(recBob.id, resBob);
    await startApply(
      recBob.id,
      { resolution: resBob, planDigest: planBob.planDigest, actor: bobId },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(recBob.id);
    expect(getImport(recBob.id)?.status, getImport(recBob.id)?.error ?? "").toBe("applied");

    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual([bobUnknownVoice, bobText]);
    expect(listMyChats(aliceId).map((row) => row.sessionKey)).toEqual([knownAliceVoice]);
    expect(participationRowsFor(bobUnknownVoice)).toEqual([{ operator_id: bobId, last_at: t2 }]);
    expect(participationRowsFor(knownAliceVoice)).toEqual([{ operator_id: aliceId, last_at: t3 }]);

    // Part B: an agent imports chosen chats -> primary owner Alice gets text and unknown voice chats.
    const recAgent = createImportRecord("agent:main");
    await stageSampleBackup(recAgent.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: agentText,
          sessionId: "sid-mu-ag-text",
          title: "Text imported by agent",
          entries: [operatorTextEntry("e1", "Agent import text", t1)],
        },
        {
          sessionKey: agentUnknownVoice,
          sessionId: "sid-mu-ag-uvoice",
          title: "Unknown voice imported by agent",
          entries: [
            voiceCallStartedEntry("e1", t2, {
              callId: "call-ag-1",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: "user-other-arc",
            }),
            voiceOperatorLineEntry("e2", "Spoken line", t2, "call-ag-1"),
          ],
        },
      ],
    });
    startPreview(recAgent.id, checks);
    await settledBackgroundWork(recAgent.id);
    const resAgent: ImportResolutionV7 = {
      missingDeps: "skip",
      defaultCollision: "skip",
      selection: { mode: "some", ids: [agentText, agentUnknownVoice].map((key) => `chat:${key}`) },
    };
    const planAgent = planImportV7(recAgent.id, resAgent);
    await startApply(
      recAgent.id,
      { resolution: resAgent, planDigest: planAgent.planDigest, actor: "agent:main" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(recAgent.id);
    expect(getImport(recAgent.id)?.status, getImport(recAgent.id)?.error ?? "").toBe("applied");

    expect(participationRowsFor(agentText)).toEqual([{ operator_id: aliceId, last_at: t1 }]);
    expect(participationRowsFor(agentUnknownVoice)).toEqual([{ operator_id: aliceId, last_at: t2 }]);
    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual([bobUnknownVoice, bobText]);
  });

  it("leaves an unknown voice caller under nobody on a full restore onto a multi-user Arc while keeping a known caller", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const unknownVoice = "agent:main:voice:full-mu-unknown";
    const knownBobVoice = "agent:main:voice:full-mu-bob";
    const tUnknown = "2026-10-18T10:00:00.000Z";
    const tBob = "2026-10-19T10:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.49",
      participationRows: undefined,
      chats: [
        {
          sessionKey: unknownVoice,
          sessionId: "sid-full-mu-unknown",
          title: "Unknown voice caller on multi-user full restore",
          entries: [
            voiceCallStartedEntry("e1", tUnknown, {
              callId: "call-fmu-1",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: "user-unknown-foreign",
            }),
            voiceOperatorLineEntry("e2", "Foreign caller", tUnknown, "call-fmu-1"),
          ],
        },
        {
          sessionKey: knownBobVoice,
          sessionId: "sid-full-mu-bob",
          title: "Known Bob voice caller on multi-user full restore",
          entries: [
            voiceCallStartedEntry("e1", tBob, {
              callId: "call-fmu-2",
              transport: "pipecat",
              startedByOrigin: "operator",
              startedByOperatorId: bobId,
            }),
            voiceOperatorLineEntry("e2", "Bob caller", tBob, "call-fmu-2"),
          ],
        },
      ],
    });

    expect(participationRowsFor(unknownVoice)).toEqual([]);
    expect(participationRowsFor(knownBobVoice)).toEqual([{ operator_id: bobId, last_at: tBob }]);
    expect(listMyChats(aliceId)).toEqual([]);
    expect(listMyChats(bobId).map((row) => row.sessionKey)).toEqual([knownBobVoice]);
    expect(
      listAllChats()
        .map((row) => row.sessionKey)
        .toSorted(),
    ).toEqual([knownBobVoice, unknownVoice].toSorted());
  });

  it("puts all chats of a one-person full restore under this Arc's owner when a second admin runs it", async () => {
    const aliceId = "user-alice";
    const bobId = "user-bob";
    installAuthUsers([makeAuthUser(aliceId, "admin", { isSeedUser: true }), makeAuthUser(bobId, "admin")]);
    bootFreshTarget(aliceId);

    const dumpedChat = "agent:main:aa:coadmin-full-dumped";
    const missingChat = "agent:main:aa:coadmin-full-missing";
    const tDump = "2026-12-10T10:00:00.000Z";
    const tMissing = "2026-12-12T10:00:00.000Z";

    await runFullRestoreAndBootMigrations({
      sourceRuntimeVersion: "4.0.70",
      actor: bobId,
      chats: [
        {
          sessionKey: dumpedChat,
          sessionId: "sid-caf-dumped",
          title: "Chat present in dump",
          entries: [operatorTextEntry("e1", "Dumped prompt", tDump), assistantEntry("e2", "Ok", tDump)],
        },
        {
          sessionKey: missingChat,
          sessionId: "sid-caf-missing",
          title: "Chat missing from dump",
          entries: [operatorTextEntry("e1", "Missing prompt", tMissing), assistantEntry("e2", "Ok", tMissing)],
        },
      ],
      participationRows: [{ operator_id: SOURCE_OWNER_ID, session_key: dumpedChat, last_at: tDump }],
    });

    expect(listMyChats(aliceId).map((row) => row.sessionKey)).toEqual([missingChat, dumpedChat]);
    expect(listMyChats(bobId)).toEqual([]);
    expect(participationRowsFor(dumpedChat)).toEqual([{ operator_id: aliceId, last_at: tDump }]);
    expect(participationRowsFor(missingChat)).toEqual([{ operator_id: aliceId, last_at: tMissing }]);
  });
});
