import crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../../config/paths.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { queueEnqueued, queueFinished, queueStarted } from "../../infra/queue-metrics.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeTeamChatMessageDescriptor, type TeamChatMessageDescriptor } from "../../sessions/team-chat.js";

/** Queue-metrics series (infra/queue-metrics.ts): every team-chat thread lock together. */
export const TEAM_CHAT_THREAD_SERIES = "team-chat-thread";

const log = createSubsystemLogger("team-chat-threads");
const SCHEMA_VERSION = 4;
const LEGACY_TURN_BUDGET_SENTINEL = 14;

export type TeamChatThreadKind = "pair" | "explicit";

export type TeamChatThread = {
  threadId: string;
  kind: TeamChatThreadKind;
  pairKey?: string;
  requesterAgentId: string;
  requesterSessionKey: string;
  targetAgentId: string;
  targetSessionKey: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  lastRunId?: string;
};

export type PendingTeamChatPost = {
  postId: string;
  threadId: string;
  targetSessionKey: string;
  descriptor: TeamChatMessageDescriptor;
  createdAt: number;
  deliveredAt?: number;
};

type ThreadRow = {
  thread_id: string;
  kind: TeamChatThreadKind;
  pair_key: string | null;
  requester_agent_id: string;
  requester_session_key: string;
  target_agent_id: string;
  target_session_key: string;
  created_by: string;
  created_at: number;
  updated_at: number;
  last_run_id: string | null;
};

type StoreState = {
  db: DatabaseSync;
  statements: Map<string, ReturnType<DatabaseSync["prepare"]>>;
};

let state: StoreState | null = null;
let openFailed = false;
let dbPathOverride: string | null = null;

const threadQueues = new Map<string, Promise<void>>();

function trimRequired(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} is required`);
  }
  return trimmed;
}

function buildPairKey(requesterSessionKey: string, targetAgentId: string): string {
  return `${requesterSessionKey}\u0000${targetAgentId}`;
}

function buildExplicitKey(requesterSessionKey: string, targetSessionKey: string): string {
  return `${requesterSessionKey}\u0000session:${targetSessionKey}`;
}

function defaultTargetSessionKey(targetAgentId: string, threadId: string): string {
  return `agent:${targetAgentId}:subagent:a2a-${threadId}`;
}

function rowToThread(row: ThreadRow): TeamChatThread {
  return {
    threadId: row.thread_id,
    kind: row.kind,
    pairKey: row.pair_key ?? undefined,
    requesterAgentId: row.requester_agent_id,
    requesterSessionKey: row.requester_session_key,
    targetAgentId: row.target_agent_id,
    targetSessionKey: row.target_session_key,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunId: row.last_run_id ?? undefined,
  };
}

function migrate(db: DatabaseSync): void {
  // Lifecycle columns remain physically present so released v3 databases do
  // not require a table rebuild. They are inert compatibility sentinels in v4.
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_chat_threads (
      thread_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('pair', 'explicit')),
      pair_key TEXT UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('open', 'paused', 'closed')),
      turn_budget INTEGER NOT NULL,
      turns_used INTEGER NOT NULL DEFAULT 0,
      requester_agent_id TEXT NOT NULL,
      requester_session_key TEXT NOT NULL,
      target_agent_id TEXT NOT NULL,
      target_session_key TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      paused_reason TEXT,
      last_run_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_team_chat_threads_requester
      ON team_chat_threads(requester_session_key, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_team_chat_threads_target
      ON team_chat_threads(target_session_key, updated_at DESC);
    CREATE TABLE IF NOT EXISTS team_chat_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS team_chat_posts (
      post_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      target_session_key TEXT NOT NULL,
      descriptor_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_team_chat_posts_target
      ON team_chat_posts(target_session_key, created_at ASC);
    CREATE TABLE IF NOT EXISTS trusted_questions (
      reply_id TEXT PRIMARY KEY,
      asker_session_key TEXT NOT NULL,
      contact_session_key TEXT NOT NULL,
      asked_at INTEGER NOT NULL,
      answered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_trusted_questions_open
      ON trusted_questions(contact_session_key, answered_at, asked_at DESC);
  `);
  const postColumns = db.prepare("PRAGMA table_info(team_chat_posts)").all() as Array<{
    name?: string;
  }>;
  if (!postColumns.some((column) => column.name === "delivered_at")) {
    db.exec("ALTER TABLE team_chat_posts ADD COLUMN delivered_at INTEGER");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_team_chat_posts_pending
      ON team_chat_posts(target_session_key, delivered_at, created_at ASC)
  `);
  const versionRow = db.prepare(`SELECT value_json FROM team_chat_settings WHERE key = 'schema_version'`).get() as
    | { value_json: string }
    | undefined;
  const currentVersion = versionRow ? Number(JSON.parse(versionRow.value_json)) : 0;
  if (currentVersion < 4) {
    db.exec(`
      UPDATE team_chat_threads
         SET state = 'open', turns_used = 0, paused_reason = NULL
       WHERE state <> 'open' OR turns_used <> 0 OR paused_reason IS NOT NULL
    `);
  }
  if (currentVersion < SCHEMA_VERSION) {
    db.prepare(
      `INSERT INTO team_chat_settings (key, value_json) VALUES ('schema_version', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(JSON.stringify(SCHEMA_VERSION));
  }
}

function threadDbPath(): string {
  if (dbPathOverride) {
    return dbPathOverride;
  }
  if (process.env.VITEST || process.env.PLAYER_ONE_TEST_FAST === "1") {
    return ":memory:";
  }
  return path.join(resolveStateDir(), "team-chat.db");
}

function open(): StoreState | null {
  if (state) {
    return state;
  }
  if (openFailed) {
    return null;
  }
  try {
    const file = threadDbPath();
    if (file !== ":memory:") {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const db = new (requireNodeSqlite().DatabaseSync)(file);
    db.exec("PRAGMA journal_mode = WAL;");
    migrate(db);
    state = { db, statements: new Map() };
    return state;
  } catch (error) {
    openFailed = true;
    log.warn(`team chat thread store unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function requireStore(): StoreState {
  const store = open();
  if (!store) {
    throw new Error("team chat thread store unavailable");
  }
  return store;
}

/** The store's connection, for the modules beside this one that keep a table in it; undefined when it will not open. */
export function teamChatStoreDb(): DatabaseSync | undefined {
  return open()?.db;
}

function stmt(store: StoreState, sql: string): ReturnType<DatabaseSync["prepare"]> {
  let prepared = store.statements.get(sql);
  if (!prepared) {
    prepared = store.db.prepare(sql);
    store.statements.set(sql, prepared);
  }
  return prepared;
}

const SELECT_THREAD = `SELECT thread_id, kind, pair_key,
  requester_agent_id, requester_session_key, target_agent_id, target_session_key,
  created_by, created_at, updated_at, last_run_id
  FROM team_chat_threads`;

function readThread(store: StoreState, threadId: string): TeamChatThread | undefined {
  const row = stmt(store, `${SELECT_THREAD} WHERE thread_id = ?`).get(threadId) as ThreadRow | undefined;
  return row ? rowToThread(row) : undefined;
}

export function setTeamChatDbPathForTests(file: string | null): void {
  closeTeamChatThreadStore();
  dbPathOverride = file;
  openFailed = false;
}

export function closeTeamChatThreadStore(): void {
  try {
    state?.db.close();
  } catch {
    // Already closed.
  }
  state = null;
}

export function resetTeamChatThreadStoreFailure(): void {
  openFailed = false;
}

export function getTeamChatThread(threadId: string): TeamChatThread | undefined {
  const store = open();
  if (!store) {
    return undefined;
  }
  return readThread(store, threadId.trim());
}

/**
 * Whether a team chat delivers to this session, which is what makes a helper
 * chat somebody's teammate. A store that will not open answers no.
 */
export function isTeamChatTarget(sessionKey: string): boolean {
  const store = open();
  const key = sessionKey.trim();
  if (!store || !key) {
    return false;
  }
  return (
    stmt(store, "SELECT 1 AS hit FROM team_chat_threads WHERE target_session_key = ? LIMIT 1").get(key) !== undefined
  );
}

/**
 * Whether `fromSessionKey` has itself opened a team chat thread to `toSessionKey`: it wrote to it. A thread is only
 * opened by a send that passed the sender's own project check, so the receiver answering it reaches nobody the sender
 * had not already reached (`answersSender`, `runtime-thread.ts`, which asks that check again at each answer). A store
 * that will not open answers no.
 */
export function hasTeamChatThreadFrom(fromSessionKey: string, toSessionKey: string): boolean {
  const store = open();
  const from = fromSessionKey.trim();
  const to = toSessionKey.trim();
  if (!store || !from || !to) {
    return false;
  }
  return (
    stmt(
      store,
      "SELECT 1 AS hit FROM team_chat_threads WHERE requester_session_key = ? AND target_session_key = ? LIMIT 1",
    ).get(from, to) !== undefined
  );
}

/**
 * Whether `openerSessionKey` itself opened a team-chat thread to `targetSessionKey`
 * (checked against `requester_session_key`, `target_session_key`, and `created_by` in
 * the runtime's own thread store). Used to derive the allowed outside relay target for
 * a reply without trusting anything the outside turn supplies.
 */
export function hasTeamChatThreadOpenedBy(openerSessionKey: string, targetSessionKey: string): boolean {
  const store = open();
  const opener = openerSessionKey.trim();
  const target = targetSessionKey.trim();
  if (!store || !opener || !target) {
    return false;
  }
  return (
    stmt(
      store,
      "SELECT 1 AS hit FROM team_chat_threads WHERE requester_session_key = ? AND target_session_key = ? AND created_by = ? LIMIT 1",
    ).get(opener, target, opener) !== undefined
  );
}

export function findPairTeamChatThread(params: {
  requesterSessionKey: string;
  targetAgentId: string;
}): TeamChatThread | undefined {
  const store = open();
  if (!store) {
    return undefined;
  }
  const pairKey = buildPairKey(params.requesterSessionKey.trim(), params.targetAgentId.trim());
  const row = stmt(store, `${SELECT_THREAD} WHERE pair_key = ?`).get(pairKey) as ThreadRow | undefined;
  return row ? rowToThread(row) : undefined;
}

export function openTeamChatThread(params: {
  kind?: TeamChatThreadKind;
  requesterAgentId: string;
  requesterSessionKey: string;
  targetAgentId: string;
  targetSessionKey?: string;
  createdBy: string;
  now?: number;
}): { thread: TeamChatThread; created: boolean } {
  const store = requireStore();
  const kind = params.kind ?? "pair";
  const requesterAgentId = trimRequired(params.requesterAgentId, "requesterAgentId");
  const requesterSessionKey = trimRequired(params.requesterSessionKey, "requesterSessionKey");
  const targetAgentId = trimRequired(params.targetAgentId, "targetAgentId");
  const createdBy = trimRequired(params.createdBy, "createdBy");
  const explicitTargetSessionKey = params.targetSessionKey?.trim();
  if (kind === "explicit" && !explicitTargetSessionKey) {
    throw new Error("targetSessionKey is required for an explicit team chat thread");
  }
  const pairKey =
    kind === "pair"
      ? buildPairKey(requesterSessionKey, targetAgentId)
      : buildExplicitKey(requesterSessionKey, explicitTargetSessionKey as string);
  if (pairKey) {
    const existing = stmt(store, `${SELECT_THREAD} WHERE pair_key = ?`).get(pairKey) as ThreadRow | undefined;
    if (existing) {
      return { thread: rowToThread(existing), created: false };
    }
  }

  const threadId = crypto.randomUUID();
  const targetSessionKey = explicitTargetSessionKey || defaultTargetSessionKey(targetAgentId, threadId);
  const now = params.now ?? Date.now();
  store.db
    .prepare(
      `INSERT INTO team_chat_threads (
        thread_id, kind, pair_key, state, turn_budget, turns_used,
        requester_agent_id, requester_session_key, target_agent_id, target_session_key,
        created_by, created_at, updated_at
      ) VALUES (?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      threadId,
      kind,
      pairKey ?? null,
      LEGACY_TURN_BUDGET_SENTINEL,
      requesterAgentId,
      requesterSessionKey,
      targetAgentId,
      targetSessionKey,
      createdBy,
      now,
      now,
    );
  const thread = readThread(store, threadId);
  if (!thread) {
    throw new Error("team chat thread insert did not persist");
  }
  return { thread, created: true };
}

export function recordTeamChatRun(threadId: string, runId: string, now = Date.now()): TeamChatThread | undefined {
  const store = requireStore();
  store.db
    .prepare(`UPDATE team_chat_threads SET last_run_id = ?, updated_at = ? WHERE thread_id = ?`)
    .run(runId.trim(), now, threadId);
  return readThread(store, threadId);
}

export function enqueueTeamChatPost(params: {
  threadId: string;
  targetSessionKey: string;
  descriptor: TeamChatMessageDescriptor;
  postId?: string;
  now?: number;
}): PendingTeamChatPost {
  const store = requireStore();
  const postId = params.postId?.trim() || crypto.randomUUID();
  const threadId = trimRequired(params.threadId, "threadId");
  const targetSessionKey = trimRequired(params.targetSessionKey, "targetSessionKey");
  const descriptor = normalizeTeamChatMessageDescriptor(params.descriptor);
  if (!descriptor) {
    throw new Error("invalid team chat post descriptor");
  }
  const createdAt = params.now ?? Date.now();
  stmt(
    store,
    `INSERT INTO team_chat_posts (
      post_id, thread_id, target_session_key, descriptor_json, created_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(post_id) DO NOTHING`,
  ).run(postId, threadId, targetSessionKey, JSON.stringify(descriptor), createdAt);
  return getTeamChatPost(postId) ?? { postId, threadId, targetSessionKey, descriptor, createdAt };
}

export function getTeamChatPost(postId: string): PendingTeamChatPost | undefined {
  const store = open();
  if (!store) {
    return undefined;
  }
  const row = stmt(
    store,
    `SELECT post_id, thread_id, target_session_key, descriptor_json, created_at, delivered_at
       FROM team_chat_posts
      WHERE post_id = ?`,
  ).get(postId.trim()) as
    | {
        post_id: string;
        thread_id: string;
        target_session_key: string;
        descriptor_json: string;
        created_at: number;
        delivered_at: number | null;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  try {
    const descriptor = normalizeTeamChatMessageDescriptor(JSON.parse(row.descriptor_json));
    if (!descriptor) {
      return undefined;
    }
    return {
      postId: row.post_id,
      threadId: row.thread_id,
      targetSessionKey: row.target_session_key,
      descriptor,
      createdAt: row.created_at,
      deliveredAt: row.delivered_at ?? undefined,
    };
  } catch {
    return undefined;
  }
}

export function listPendingTeamChatPosts(targetSessionKey: string): PendingTeamChatPost[] {
  const store = open();
  if (!store) {
    return [];
  }
  const rows = stmt(
    store,
    `SELECT post_id, thread_id, target_session_key, descriptor_json, created_at, delivered_at
       FROM team_chat_posts
      WHERE target_session_key = ?
        AND delivered_at IS NULL
      ORDER BY created_at ASC`,
  ).all(targetSessionKey.trim()) as Array<{
    post_id: string;
    thread_id: string;
    target_session_key: string;
    descriptor_json: string;
    created_at: number;
    delivered_at: number | null;
  }>;
  const posts: PendingTeamChatPost[] = [];
  for (const row of rows) {
    try {
      const descriptor = normalizeTeamChatMessageDescriptor(JSON.parse(row.descriptor_json));
      if (!descriptor) {
        continue;
      }
      posts.push({
        postId: row.post_id,
        threadId: row.thread_id,
        targetSessionKey: row.target_session_key,
        descriptor,
        createdAt: row.created_at,
        deliveredAt: row.delivered_at ?? undefined,
      });
    } catch {
      continue;
    }
  }
  return posts;
}

export function acknowledgeTeamChatPost(postId: string): boolean {
  const store = requireStore();
  const result = stmt(
    store,
    `UPDATE team_chat_posts
        SET delivered_at = ?
      WHERE post_id = ? AND delivered_at IS NULL`,
  ).run(Date.now(), postId.trim());
  return result.changes > 0;
}

export async function withTeamChatThreadLock<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
  const previous = threadQueues.get(threadId) ?? Promise.resolve();
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  threadQueues.set(threadId, tail);
  // Counters only (infra/queue-metrics.ts): a send's wait behind the earlier
  // sends on its thread, and how long it then holds the thread.
  const enqueuedAt = Date.now();
  queueEnqueued(TEAM_CHAT_THREAD_SERIES);
  await previous;
  const startedAt = Date.now();
  queueStarted(TEAM_CHAT_THREAD_SERIES, startedAt - enqueuedAt);
  try {
    return await operation();
  } finally {
    queueFinished(TEAM_CHAT_THREAD_SERIES, Date.now() - startedAt);
    release?.();
    if (threadQueues.get(threadId) === tail) {
      threadQueues.delete(threadId);
    }
  }
}

export const __testing = {
  resetQueues() {
    threadQueues.clear();
  },
};
