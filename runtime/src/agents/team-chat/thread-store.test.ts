import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requireNodeSqlite } from "../../memory/sqlite.js";
import {
  __testing,
  acknowledgeTeamChatPost,
  closeTeamChatThreadStore,
  enqueueTeamChatPost,
  findPairTeamChatThread,
  getTeamChatPost,
  getTeamChatThread,
  listPendingTeamChatPosts,
  openTeamChatThread,
  recordTeamChatRun,
  setTeamChatDbPathForTests,
  withTeamChatThreadLock,
} from "./thread-store.js";

let tempDir = "";
let dbFile = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-thread-store-"));
  dbFile = path.join(tempDir, "team-chat.db");
  setTeamChatDbPathForTests(dbFile);
  __testing.resetQueues();
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function openPair() {
  return openTeamChatThread({
    requesterAgentId: "main",
    requesterSessionKey: "agent:main:main",
    targetAgentId: "researcher",
    createdBy: "agent:main:main",
    now: 100,
  });
}

function seedV3Store(): void {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(dbFile);
  db.exec(`
    CREATE TABLE team_chat_threads (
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
    CREATE TABLE team_chat_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
    CREATE TABLE team_chat_posts (
      post_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      target_session_key TEXT NOT NULL,
      descriptor_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
    INSERT INTO team_chat_settings (key, value_json) VALUES ('schema_version', '3');
  `);
  const insertThread = db.prepare(`
    INSERT INTO team_chat_threads (
      thread_id, kind, pair_key, state, turn_budget, turns_used,
      requester_agent_id, requester_session_key, target_agent_id, target_session_key,
      created_by, created_at, updated_at, paused_reason, last_run_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertThread.run(
    "thread-closed",
    "pair",
    "agent:main:main\u0000researcher",
    "closed",
    7,
    5,
    "main",
    "agent:main:main",
    "researcher",
    "agent:researcher:subagent:a2a-thread-closed",
    "agent:main:main",
    100,
    200,
    null,
    "run-closed",
  );
  insertThread.run(
    "thread-paused",
    "explicit",
    "agent:main:main\u0000session:agent:researcher:main",
    "paused",
    9,
    9,
    "main",
    "agent:main:main",
    "researcher",
    "agent:researcher:main",
    "agent:main:main",
    300,
    400,
    "turn_budget",
    "run-paused",
  );
  const descriptor = JSON.stringify({
    message: "Queued before upgrade",
    teamChat: {
      threadId: "thread-closed",
      fromAgentId: "main",
      fromSessionKey: "agent:main:main",
      toAgentId: "researcher",
      toSessionKey: "agent:researcher:subagent:a2a-thread-closed",
      deliveryMode: "next-turn",
      direction: "incoming",
    },
  });
  db.prepare(`
    INSERT INTO team_chat_posts (
      post_id, thread_id, target_session_key, descriptor_json, created_at, delivered_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    "post-before-upgrade",
    "thread-closed",
    "agent:researcher:subagent:a2a-thread-closed",
    descriptor,
    150,
    null,
  );
  db.close();
}

describe("team chat thread store", () => {
  it("reuses the stable pair thread and creates a dedicated target session", () => {
    const first = openPair();
    const second = openPair();
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.thread.threadId).toBe(first.thread.threadId);
    expect(first.thread.targetSessionKey).toBe(
      `agent:researcher:subagent:a2a-${first.thread.threadId}`,
    );
    expect(
      findPairTeamChatThread({
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
      }),
    ).toEqual(first.thread);
  });

  it("reuses an explicit target thread without colliding with the agent pair", () => {
    const params = {
      kind: "explicit" as const,
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:main",
      createdBy: "agent:main:main",
    };
    const first = openTeamChatThread(params);
    const second = openTeamChatThread(params);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.thread.threadId).toBe(first.thread.threadId);
    expect(second.thread.targetSessionKey).toBe("agent:researcher:main");
  });

  it("records runs", () => {
    const { thread } = openPair();
    expect(recordTeamChatRun(thread.threadId, "run-1", 200)).toMatchObject({ lastRunId: "run-1" });
  });

  it("migrates v3 lifecycle rows to reusable v4 linkage without touching identity or posts", () => {
    seedV3Store();

    const closed = getTeamChatThread("thread-closed");
    expect(closed).toEqual({
      threadId: "thread-closed",
      kind: "pair",
      // node:sqlite currently truncates returned TEXT values at an embedded NUL.
      pairKey: "agent:main:main",
      requesterAgentId: "main",
      requesterSessionKey: "agent:main:main",
      targetAgentId: "researcher",
      targetSessionKey: "agent:researcher:subagent:a2a-thread-closed",
      createdBy: "agent:main:main",
      createdAt: 100,
      updatedAt: 200,
      lastRunId: "run-closed",
    });
    expect(
      openTeamChatThread({
        requesterAgentId: "main",
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
        createdBy: "agent:main:main",
      }),
    ).toEqual({ thread: closed, created: false });
    expect(
      openTeamChatThread({
        kind: "explicit",
        requesterAgentId: "main",
        requesterSessionKey: "agent:main:main",
        targetAgentId: "researcher",
        targetSessionKey: "agent:researcher:main",
        createdBy: "agent:main:main",
      }),
    ).toMatchObject({ created: false, thread: { threadId: "thread-paused" } });

    closeTeamChatThreadStore();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbFile);
    try {
      const rows = db
        .prepare(`
          SELECT thread_id, state, turn_budget, turns_used, paused_reason,
                 target_session_key, created_at, updated_at, last_run_id
            FROM team_chat_threads
           ORDER BY thread_id
        `)
        .all();
      expect(rows).toEqual([
        {
          thread_id: "thread-closed",
          state: "open",
          turn_budget: 7,
          turns_used: 0,
          paused_reason: null,
          target_session_key: "agent:researcher:subagent:a2a-thread-closed",
          created_at: 100,
          updated_at: 200,
          last_run_id: "run-closed",
        },
        {
          thread_id: "thread-paused",
          state: "open",
          turn_budget: 9,
          turns_used: 0,
          paused_reason: null,
          target_session_key: "agent:researcher:main",
          created_at: 300,
          updated_at: 400,
          last_run_id: "run-paused",
        },
      ]);
      expect(
        db.prepare(`SELECT value_json FROM team_chat_settings WHERE key = 'schema_version'`).get(),
      ).toEqual({ value_json: "4" });
      expect(
        db
          .prepare(`
            SELECT post_id, thread_id, target_session_key, descriptor_json, created_at, delivered_at
              FROM team_chat_posts
          `)
          .get(),
      ).toEqual({
        post_id: "post-before-upgrade",
        thread_id: "thread-closed",
        target_session_key: "agent:researcher:subagent:a2a-thread-closed",
        descriptor_json: expect.stringContaining("Queued before upgrade"),
        created_at: 150,
        delivered_at: null,
      });
    } finally {
      db.close();
    }
  });

  it("writes inert lifecycle sentinels for new thread rows", () => {
    const { thread } = openPair();
    closeTeamChatThreadStore();
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(dbFile);
    try {
      expect(
        db
          .prepare(`
            SELECT state, turn_budget, turns_used, paused_reason
              FROM team_chat_threads
             WHERE thread_id = ?
          `)
          .get(thread.threadId),
      ).toEqual({ state: "open", turn_budget: 14, turns_used: 0, paused_reason: null });
    } finally {
      db.close();
    }
  });

  it("durably queues next-turn posts until acknowledged", () => {
    const { thread } = openPair();
    const post = enqueueTeamChatPost({
      threadId: thread.threadId,
      targetSessionKey: thread.targetSessionKey,
      postId: "post-1",
      now: 200,
      descriptor: {
        message: "A note for later",
        teamChat: {
          threadId: thread.threadId,
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "researcher",
          toSessionKey: thread.targetSessionKey,
          deliveryMode: "next-turn",
          direction: "incoming",
        },
      },
    });
    expect(post.postId).toBe("post-1");
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toMatchObject([
      { postId: "post-1", descriptor: { message: "A note for later" } },
    ]);
    closeTeamChatThreadStore();
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toHaveLength(1);
    expect(acknowledgeTeamChatPost("post-1")).toBe(true);
    expect(listPendingTeamChatPosts(thread.targetSessionKey)).toEqual([]);
    expect(getTeamChatPost("post-1")).toMatchObject({
      postId: "post-1",
      deliveredAt: expect.any(Number),
    });
    expect(
      enqueueTeamChatPost({
        threadId: thread.threadId,
        targetSessionKey: thread.targetSessionKey,
        postId: "post-1",
        now: 999,
        descriptor: {
          message: "A duplicate retry",
          teamChat: post.descriptor.teamChat,
        },
      }),
    ).toMatchObject({
      postId: "post-1",
      createdAt: 200,
      descriptor: { message: "A note for later" },
    });
  });

  it("serializes operations within one thread", async () => {
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withTeamChatThreadLock("thread-1", async () => {
      order.push("first-start");
      await firstGate;
      order.push("first-end");
    });
    const second = withTeamChatThreadLock("thread-1", async () => {
      order.push("second");
    });
    await Promise.resolve();
    expect(order).toEqual(["first-start"]);
    releaseFirst?.();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-start", "first-end", "second"]);
  });
});
