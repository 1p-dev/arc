import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { readSidebarChat } from "../sidebar/chat-row.js";
import {
  LAST_REPLY_FILL_DONE_META_KEY,
  runLastReplyFill,
  startLastReplyFill,
  stopLastReplyFill,
} from "../sidebar/last-reply-fill.js";
import { OPERATOR_BACKFILL_DONE_META_KEY } from "../sidebar/operator-participation-backfill.js";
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
import { planImportV7, settledBackgroundWork, startApply, startPreview } from "./import-background.js";
import { createImportRecord, importStagingDir, onPartUploaded } from "./import-staging.js";
import { flowArchiveSegment } from "./pack-flows.js";
import { getImport } from "./registry.js";
import { resolveRestoreRoots } from "./restore-roots.js";
import { ZipPartWriter } from "./zip-stream.js";

const TARGET_RUNTIME = "4.0.70";
const OPERATOR_ID = "op-sample-1";
const AT = "2026-12-01T10:00:00.000Z";
const REPLY_TS = Date.UTC(2026, 11, 1, 10, 5, 0);
const EARLIER_REPLY_TS = Date.UTC(2026, 11, 1, 10, 2, 0);
const REPLY_ISO = new Date(REPLY_TS).toISOString();
const EARLIER_REPLY_ISO = new Date(EARLIER_REPLY_TS).toISOString();

const quiet = { info: () => {}, warn: () => {} };

type TranscriptLine = {
  role: "user" | "assistant";
  text: string;
  timestamp?: number;
};

type SampleChat = {
  sessionKey: string;
  sessionId: string;
  title: string;
  messages: readonly TranscriptLine[];
  /** Optional operator participation row included in `session_operator_last` (4.0.69+ / ribbon full backups). */
  operatorLastAt?: string;
  /** Optional extra fields to inject into `bundle.catalogue` (e.g. to prove smuggled lastReply is ignored). */
  extraCatalogue?: Record<string, unknown>;
  /** Mark transcript as redacted (as a backup without secrets produces). */
  redacted?: boolean;
};

type SampleBackupOptions = {
  sourceRuntimeVersion: string;
  chats: readonly SampleChat[];
  withInstance?: boolean;
  /** Include `session_operator_last` row dump (present in 4.0.69+ / ribbon backups, absent in pre-4.0.69 backups). */
  includeParticipationDump?: boolean;
};

let tmp = "";
let savedEnv: Record<string, string | undefined> = {};

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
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

function buildTranscriptJsonl(sessionId: string, messages: readonly TranscriptLine[]): string {
  const header = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: AT,
    cwd: "/sample",
    playerOneSessionVersion: 1,
  };
  const lines = [
    header,
    ...messages.map((item, idx) => ({
      type: "message",
      id: `e${idx + 1}`,
      parentId: idx === 0 ? null : `e${idx}`,
      timestamp: new Date(item.timestamp ?? Date.UTC(2026, 11, 1, 10, idx + 1)).toISOString(),
      message: {
        role: item.role,
        ...(item.role === "assistant" ? { provider: "a-provider", model: "a-model" } : {}),
        content: [{ type: "text", text: item.text }],
        timestamp: item.timestamp ?? Date.UTC(2026, 11, 1, 10, idx + 1),
      },
    })),
  ];
  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

async function stageSampleBackup(importId: string, opts: SampleBackupOptions): Promise<void> {
  const files: Array<[string, string]> = [];
  const entities: Array<Record<string, unknown>> = [];

  for (const chat of opts.chats) {
    const segment = flowArchiveSegment(chat.sessionKey);
    const transcriptArchivePath = `chats/${segment}/transcript.jsonl`;
    const transcriptJsonl = buildTranscriptJsonl(chat.sessionId, chat.messages);
    const lastMsg = chat.messages.at(-1);
    const chatPath = `chats/${segment}/chat.json`;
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
        messageCount: chat.messages.length,
        lastText: lastMsg?.text ?? null,
        lastTextAt: AT,
        createdAt: AT,
        updatedAt: AT,
        ...chat.extraCatalogue,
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
        entryLines: chat.messages.length,
        bytes: Buffer.byteLength(transcriptJsonl),
        redacted: chat.redacted ?? false,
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
    if (opts.includeParticipationDump !== false) {
      const participationRows = opts.chats
        .filter((chat) => chat.operatorLastAt)
        .map((chat) => ({
          operator_id: OPERATOR_ID,
          session_key: chat.sessionKey,
          last_at: chat.operatorLastAt!,
          project_id: DEFAULT_PROJECT_ID,
          agent_id: "main",
        }));
      const dumpJsonl =
        participationRows.map((row) => JSON.stringify(row)).join("\n") + (participationRows.length ? "\n" : "");
      const archivePath = "instance/rows/1p.db/session_operator_last.jsonl";
      files.push([archivePath, dumpJsonl]);
      rows.push({
        censusKey: "table:1p.db:session_operator_last",
        database: "1p.db",
        table: "session_operator_last",
        archivePath,
        columns: ["operator_id", "session_key", "last_at", "project_id", "agent_id"],
        rowCount: participationRows.length,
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
    exportId: "expLastReply1",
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

  const writer = new ZipPartWriter({ outDir: importStagingDir(importId), exportId: "expLastReply1" });
  for (const [name, data] of files) {
    await writer.append(name, data);
  }
  await writer.append("manifest.json", JSON.stringify(manifest));
  const [part] = await writer.close();
  await onPartUploaded(importId, part.path, part.filename);
}

/** Boot a fresh empty Arc where one-time background sweeps have already finished on 0 chats. */
async function bootFreshTargetWithCompletedFill(): Promise<void> {
  writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH!, JSON.stringify({ agents: { list: [{ id: "main" }] } }));
  const db = getPlayerOneDb();
  db.prepare(
    `INSERT INTO player_one_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(OPERATOR_BACKFILL_DONE_META_KEY, AT);
  expect(await runLastReplyFill({ batchSize: 10, yieldMs: 0 })).toEqual({ status: "done", scanned: 0, filled: 0 });
  expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined();
}

function metaValue(key: string): string | undefined {
  return (
    getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined
  )?.value;
}

function listAllReplies(): Map<string, string | null> {
  const { sessions } = listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    includePinned: true,
    limit: 50,
  });
  return new Map(sessions.map((row) => [row.sessionKey, row.lastReply]));
}

function listMyChatsReplies(): Map<string, string | null> {
  const { sessions } = listSidebarChats({
    projectId: DEFAULT_PROJECT_ID,
    folder: null,
    participatedByOperatorId: OPERATOR_ID,
    includePinned: true,
    limit: 50,
  });
  return new Map(sessions.map((row) => [row.sessionKey, row.lastReply]));
}

async function runFullRestore(opts: SampleBackupOptions) {
  const rec = createImportRecord("operator");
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
    { resolution, planDigest: plan.planDigest, actor: "operator" },
    { requestRestart: vi.fn(async () => "restarting" as const), checks },
  );
  await settledBackgroundWork(rec.id);
  expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("awaiting_restart");

  // Simulate process restart before boot-restore and gateway startup run.
  stopLastReplyFill();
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
  const outcome = await applyPendingRestore({
    roots,
    runtimeVersion: TARGET_RUNTIME,
    oldestMigrationRelease: async () => "0.3.177",
    mergeConfig: async () => {},
    clearMarkers: async () => [],
    log: quiet,
  });
  expect(outcome?.ok).toBe(true);

  // Mirror gateway startup after boot-restore finishes.
  startLastReplyFill();
  return outcome;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "backup-last-replies-"));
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
});

afterEach(() => {
  stopLastReplyFill();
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

describe("last replies after restore and chosen-chat import", () => {
  it("shows real last replies after a full restore of a backup made with the ribbon, never restoring deleted or redacted words", async () => {
    await bootFreshTargetWithCompletedFill();

    const normalKey = "agent:main:aa:ribbon-normal";
    const deletedOneKey = "agent:main:aa:ribbon-deleted-one";
    const deletedAllKey = "agent:main:aa:ribbon-deleted-all";
    const redactedKey = "agent:main:aa:ribbon-redacted";

    await runFullRestore({
      sourceRuntimeVersion: "4.0.70",
      includeParticipationDump: true,
      chats: [
        {
          sessionKey: normalKey,
          sessionId: "sid-ribbon-normal",
          title: "Ribbon chat",
          operatorLastAt: "2026-12-01T10:10:00.000Z",
          messages: [
            { role: "user", text: "What is the plan?" },
            { role: "assistant", text: "Ship the ribbon list today.", timestamp: REPLY_TS },
          ],
        },
        {
          sessionKey: deletedOneKey,
          sessionId: "sid-ribbon-deleted-one",
          title: "Deleted latest reply",
          operatorLastAt: "2026-12-01T10:09:00.000Z",
          messages: [
            { role: "user", text: "First question" },
            { role: "assistant", text: "Earlier safe reply.", timestamp: EARLIER_REPLY_TS },
            { role: "user", text: "Follow-up whose reply was deleted" },
          ],
        },
        {
          sessionKey: deletedAllKey,
          sessionId: "sid-ribbon-deleted-all",
          title: "All replies deleted",
          operatorLastAt: "2026-12-01T10:08:00.000Z",
          messages: [{ role: "user", text: "Prompt whose only reply was deleted" }],
        },
        {
          sessionKey: redactedKey,
          sessionId: "sid-ribbon-redacted",
          title: "Redacted reply",
          operatorLastAt: "2026-12-01T10:07:00.000Z",
          redacted: true,
          extraCatalogue: {
            lastReply: "Unredacted secret phrase that must never survive",
            lastReplyAt: REPLY_ISO,
          },
          messages: [
            { role: "user", text: "Check the token" },
            { role: "assistant", text: "Using [REDACTED:DEMO_KEY] for requests.", timestamp: REPLY_TS },
          ],
        },
      ],
    });

    const myChats = listMyChatsReplies();
    expect(myChats.get(normalKey)).toBe("Ship the ribbon list today.");
    expect(myChats.get(deletedOneKey)).toBe("Earlier safe reply.");
    expect(myChats.get(deletedAllKey)).toBeNull();
    expect(myChats.get(redactedKey)).toBe("Using [REDACTED:DEMO_KEY] for requests.");

    expect(readSidebarChat({ sessionKey: normalKey, participatedByOperatorId: OPERATOR_ID })).toMatchObject({
      lastReply: "Ship the ribbon list today.",
      lastReplyAt: REPLY_ISO,
    });
    expect(readSidebarChat({ sessionKey: deletedOneKey, participatedByOperatorId: OPERATOR_ID })).toMatchObject({
      lastReply: "Earlier safe reply.",
      lastReplyAt: EARLIER_REPLY_ISO,
    });
    expect(readSidebarChat({ sessionKey: deletedAllKey, participatedByOperatorId: OPERATOR_ID })).toMatchObject({
      lastReply: null,
      lastReplyAt: null,
    });
    expect(readSidebarChat({ sessionKey: redactedKey, participatedByOperatorId: OPERATOR_ID })).toMatchObject({
      lastReply: "Using [REDACTED:DEMO_KEY] for requests.",
      lastReplyAt: REPLY_ISO,
    });
    // The fill marker stays stamped so a normal start does not re-scan every transcript.
    expect(metaValue(LAST_REPLY_FILL_DONE_META_KEY)).toBeDefined();
  });

  it("shows real last replies after a full restore of an older pre-ribbon 4.0.69 backup", async () => {
    await bootFreshTargetWithCompletedFill();

    const key4069 = "agent:main:aa:older-4069";
    await runFullRestore({
      sourceRuntimeVersion: "4.0.69",
      includeParticipationDump: true,
      chats: [
        {
          sessionKey: key4069,
          sessionId: "sid-older-4069",
          title: "Older 4.0.69 chat",
          operatorLastAt: "2026-12-01T10:10:00.000Z",
          messages: [
            { role: "user", text: "Status check" },
            { role: "assistant", text: "All checks green on 4.0.69.", timestamp: REPLY_TS },
          ],
        },
      ],
    });

    expect(listMyChatsReplies().get(key4069)).toBe("All checks green on 4.0.69.");
    expect(readSidebarChat({ sessionKey: key4069, participatedByOperatorId: OPERATOR_ID })).toMatchObject({
      lastReply: "All checks green on 4.0.69.",
      lastReplyAt: REPLY_ISO,
    });
  });

  it("populates lastReply on a pre-4.0.69 backup without touching sidebar_operator_backfill_v1, ready for My chats once participation is backfilled", async () => {
    await bootFreshTargetWithCompletedFill();

    const key4049 = "agent:main:aa:older-4049";
    await runFullRestore({
      sourceRuntimeVersion: "4.0.49",
      includeParticipationDump: false,
      chats: [
        {
          sessionKey: key4049,
          sessionId: "sid-older-4049",
          title: "Pre-4.0.69 chat",
          messages: [
            { role: "user", text: "Hello from 4.0.49" },
            { role: "assistant", text: "Reply from before participation tracking.", timestamp: REPLY_TS },
          ],
        },
      ],
    });

    // `sidebar_operator_backfill_v1` is left alone on purpose: until something
    // populates `session_operator_last`, My chats does not list the pre-4.0.69 chat, while
    // All chats and direct row reads already hold its real last reply.
    expect(metaValue(OPERATOR_BACKFILL_DONE_META_KEY)).toBe(AT);
    expect(listMyChatsReplies().has(key4049)).toBe(false);
    expect(listAllReplies().get(key4049)).toBe("Reply from before participation tracking.");
    expect(readSidebarChat({ sessionKey: key4049 })).toMatchObject({
      lastReply: "Reply from before participation tracking.",
      lastReplyAt: REPLY_ISO,
    });

    // Once `session_operator_last` is populated, My chats shows the real last reply immediately.
    getPlayerOneDb()
      .prepare(
        `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
         VALUES (?, ?, ?, ?, 'main')`,
      )
      .run(OPERATOR_ID, key4049, AT, DEFAULT_PROJECT_ID);
    expect(listMyChatsReplies().get(key4049)).toBe("Reply from before participation tracking.");
  });

  it("shows real last replies immediately after importing chosen chats into a running Arc, clearing any stale trashed reply", async () => {
    await bootFreshTargetWithCompletedFill();

    // Seed an existing live chat and a trashed chat with stale lastReply words on the running Arc.
    const liveKey = "agent:main:aa:live-existing";
    const trashedKey = "agent:main:aa:trashed-replaced";
    importChats([
      {
        sessionKey: liveKey,
        sessionId: "sid-live",
        agentId: "main",
        title: "Existing live chat",
        messageCount: 2,
        createdAt: AT,
        updatedAt: AT,
      },
      {
        sessionKey: trashedKey,
        sessionId: "sid-same-as-trashed",
        agentId: "main",
        title: "Trashed chat",
        messageCount: 2,
        createdAt: AT,
        updatedAt: AT,
        deletedAt: AT,
      },
    ]);
    getPlayerOneDb()
      .prepare("UPDATE session_index SET lastReply = ?, lastReplyAt = ? WHERE sessionKey = ?")
      .run("Existing live reply.", REPLY_ISO, liveKey);
    getPlayerOneDb()
      .prepare("UPDATE session_index SET lastReply = ?, lastReplyAt = ? WHERE sessionKey = ?")
      .run("Stale deleted words from Trash.", REPLY_ISO, trashedKey);

    const chosenKey = "agent:main:aa:chosen-import";
    const rec = createImportRecord("operator");
    await stageSampleBackup(rec.id, {
      sourceRuntimeVersion: "4.0.70",
      withInstance: false,
      chats: [
        {
          sessionKey: chosenKey,
          sessionId: "sid-chosen-1",
          title: "Chosen imported chat",
          messages: [
            { role: "user", text: "Import just this conversation" },
            { role: "assistant", text: "Ready right after selective import.", timestamp: REPLY_TS },
          ],
        },
        {
          sessionKey: trashedKey,
          sessionId: "sid-same-as-trashed",
          title: "Re-imported without replies",
          messages: [{ role: "user", text: "Only user prompt left" }],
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
      selection: { mode: "some", ids: [`chat:${chosenKey}`, `chat:${trashedKey}`] },
    };
    const plan = planImportV7(rec.id, resolution);
    await startApply(
      rec.id,
      { resolution, planDigest: plan.planDigest, actor: "operator" },
      { requestRestart: vi.fn(async () => "restarting" as const), checks },
    );
    await settledBackgroundWork(rec.id);
    expect(getImport(rec.id)?.status, getImport(rec.id)?.error ?? "").toBe("applied");

    // No restart and no visit: the running Arc's chat list immediately reflects the imported transcripts.
    const allReplies = listAllReplies();
    expect(allReplies.get(chosenKey)).toBe("Ready right after selective import.");
    expect(allReplies.get(trashedKey)).toBeNull();
    expect(allReplies.get(liveKey)).toBe("Existing live reply.");

    expect(readSidebarChat({ sessionKey: chosenKey })).toMatchObject({
      lastReply: "Ready right after selective import.",
      lastReplyAt: REPLY_ISO,
    });
    expect(readSidebarChat({ sessionKey: trashedKey })).toMatchObject({
      lastReply: null,
      lastReplyAt: null,
    });
  });
});
