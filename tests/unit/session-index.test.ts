import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

vi.mock("openclaw/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
}));

const sessionStoreMocks = vi.hoisted(() => ({
  list: vi.fn(() => []),
  mutate: vi.fn(async () => undefined),
}));

vi.mock("openclaw/plugin-sdk/config-runtime", () => ({
  SessionStore: {
    list: sessionStoreMocks.list,
    mutate: sessionStoreMocks.mutate,
  },
}));

import { closeDb, DEFAULT_PROJECT_ID, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  trashChatCount,
  trashChatList,
  trashChatMoveTree,
  trashChatProjectCounts,
  trashChatPurgeTree,
  trashChatRestoreTree,
} from "../../plugin/src/trash-index.js";
import {
  migrateLegacyDeletedChatsToTrash,
  migrateLegacyTrashChatHierarchy,
} from "../../plugin/src/chat-trash-migration.js";
import {
  createProject,
  deleteSessionProjectIds,
  getSessionProjectId,
  setSessionProjectIds,
} from "../../plugin/src/projects.js";
import { registerSessionIndexRpcs } from "../../plugin/src/rpc/session-index.js";
import { installSurfaceRpcs } from "../../plugin/src/rpc/surface.js";
import {
  sessionIndexCount,
  sessionIndexDelete,
  sessionIndexHardDelete,
  sessionIndexList,
  sessionIndexMarkRead,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexRepairSessionIds,
  sessionIndexRestore,
  sessionIndexTitlesByKeys,
} from "../../plugin/src/session-index.js";
import {
  attachSurface,
  detachSurface,
  getActiveSurfaces,
  hasDynamicSurface,
} from "../../plugin/src/surface-presence.js";

let tmpDir: string;

beforeEach(() => {
  sessionStoreMocks.list.mockReset().mockReturnValue([]);
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-index-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

function insertRow(params: {
  sessionKey: string;
  sessionId?: string;
  agentId?: string;
  title?: string;
  isPinned?: boolean;
  messageCount?: number;
  projectId?: string;
  updatedAt?: string;
  lastTextAt?: string;
  unread?: boolean;
  unreadAgentCount?: number;
}) {
  getDb().prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, projectId, title, isPinned, messageCount, unread, unreadAgentCount, createdAt, updatedAt, lastTextAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.sessionKey,
    params.sessionId ?? "",
    params.agentId ?? "main",
    params.projectId ?? DEFAULT_PROJECT_ID,
    params.title ?? null,
    params.isPinned ? 1 : 0,
    params.messageCount ?? 1,
    params.unread ? 1 : 0,
    params.unreadAgentCount ?? (params.unread ? 1 : 0),
    "2026-05-01T00:00:00.000Z",
    params.updatedAt ?? "2026-05-01T00:00:00.000Z",
    params.lastTextAt ?? "2026-05-01T00:00:00.000Z",
  );
}

describe("sessionIndexList", () => {
  it("defaults legacy inserts to Default Project and keeps project filtering aligned with count", () => {
    const project = createProject({ name: "Session scope" });
    insertRow({ sessionKey: "agent:main:aa:default" });
    insertRow({ sessionKey: "agent:main:aa:scoped", projectId: project.id });
    insertRow({ sessionKey: "agent:other:aa:scoped", agentId: "other", projectId: project.id });

    expect(sessionIndexList({ projectId: DEFAULT_PROJECT_ID }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:default",
    ]);
    const scoped = { projectId: project.id, agentId: "main" };
    expect(sessionIndexList(scoped).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:scoped",
    ]);
    expect(sessionIndexCount(scoped)).toBe(1);
  });

  it("filters exact session keys before pagination and keeps count aligned", () => {
    const project = createProject({ name: "Active runs" });
    insertRow({
      sessionKey: "agent:main:aa:new-unrelated",
      projectId: project.id,
      updatedAt: "2026-05-03T00:00:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:aa:requested",
      projectId: project.id,
      updatedAt: "2026-05-01T00:00:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:aa:other-project",
      updatedAt: "2026-05-04T00:00:00.000Z",
    });

    const filters = {
      projectId: project.id,
      sessionKeys: ["agent:main:aa:requested", "agent:main:aa:other-project"],
    };
    expect(sessionIndexList({ ...filters, limit: 1 }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:requested",
    ]);
    expect(sessionIndexCount(filters)).toBe(1);
  });

  it("treats an explicit empty session-key filter as matching no rows", () => {
    insertRow({ sessionKey: "agent:main:aa:one" });

    expect(sessionIndexList({ sessionKeys: [] })).toEqual([]);
    expect(sessionIndexCount({ sessionKeys: [] })).toBe(0);
  });

  it("filters hidden agents and key fragments before applying the limit", () => {
    insertRow({
      sessionKey: "agent:passthrough:openai:1",
      agentId: "passthrough",
      updatedAt: "2026-05-29T11:42:00.000Z",
      lastTextAt: "2026-05-29T11:42:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:flowdown:run:trigger:1",
      updatedAt: "2026-05-29T11:41:00.000Z",
      lastTextAt: "2026-05-29T11:41:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:aa:old-real-chat",
      sessionId: "real-session",
      title: "Old real chat",
      updatedAt: "2026-05-20T10:00:00.000Z",
      lastTextAt: "2026-05-20T10:00:00.000Z",
    });

    const rows = sessionIndexList({
      limit: 1,
      orderBy: "lastTextAt",
      order: "desc",
      minMessages: 1,
      excludeAgentIds: ["passthrough"],
      excludeSessionKeyContains: [":flowdown:", ":cron:", ":subagent:"],
    });

    expect(rows.map((r) => r.sessionKey)).toEqual(["agent:main:aa:old-real-chat"]);
  });

  it("includes pair and job-worker rows without letting ordinary subagents consume the limit", () => {
    insertRow({
      sessionKey: "agent:main:subagent:ordinary-child",
      updatedAt: "2026-05-29T11:44:00.000Z",
      lastTextAt: "2026-05-29T11:44:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:subagent:a2a-thread-1",
      updatedAt: "2026-05-29T11:43:00.000Z",
      lastTextAt: "2026-05-29T11:43:00.000Z",
    });
    insertRow({
      sessionKey: "agent:main:subagent:job-job-1-run-1",
      updatedAt: "2026-05-29T11:42:00.000Z",
      lastTextAt: "2026-05-29T11:42:00.000Z",
    });

    const filters = {
      agentId: "main",
      excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:"],
      allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-"],
    };
    const rows = sessionIndexList({
      ...filters,
      limit: 2,
      orderBy: "lastTextAt",
      order: "desc",
    });

    expect(rows.map((row) => row.sessionKey)).toEqual([
      "agent:main:subagent:a2a-thread-1",
      "agent:main:subagent:job-job-1-run-1",
    ]);
    expect(sessionIndexCount(filters)).toBe(2);
  });

  it("creates owner-scoped index rows for pair and registry-backed job sessions", () => {
    const pairKey = "agent:general:subagent:a2a-thread-2";
    const workerKey = "agent:general:subagent:job-job-2-run-2";
    for (const [sessionKey, sessionId] of [
      [pairKey, "pair-session"],
      [workerKey, "worker-session"],
    ] as const) {
      sessionIndexOnStart({ sessionKey, sessionId, agentId: "general" });
      sessionIndexOnMessage({
        sessionKey,
        text: "Agent-owned chat message",
        role: "user",
        agentId: "general",
      });
    }

    const rows = sessionIndexList({
      agentId: "general",
      minMessages: 1,
      excludeSessionKeyContains: [":subagent:"],
      allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-"],
    });

    expect(rows.map((row) => row.sessionKey).sort()).toEqual([pairKey, workerKey].sort());
    expect(rows.every((row) => row.agentId === "general")).toBe(true);
  });
});

describe("sessionIndexTitlesByKeys", () => {
  it("returns only non-empty saved titles for the requested exact keys", () => {
    const titledKey = "agent:main:aa:titled";
    const untitledKey = "agent:main:aa:untitled";
    insertRow({ sessionKey: titledKey, title: "Saved project title" });
    insertRow({ sessionKey: untitledKey });
    insertRow({ sessionKey: "agent:main:aa:not-requested", title: "Do not return" });

    expect(
      sessionIndexTitlesByKeys([` ${titledKey} `, titledKey, untitledKey, "missing"]),
    ).toEqual({
      [titledKey]: "Saved project title",
    });
  });
});

describe("session unread state", () => {
  it("counts newly unread assistant items without counting later user messages", () => {
    const legacyKey = "agent:main:aa:legacy";
    const replyKey = "agent:main:aa:reply";
    insertRow({ sessionKey: legacyKey });
    sessionIndexOnStart({ sessionKey: replyKey, sessionId: "reply-session", agentId: "main" });

    expect(sessionIndexList().find((row) => row.sessionKey === legacyKey)).toMatchObject({
      unread: false,
      unreadAgentCount: 0,
    });

    sessionIndexOnMessage({
      sessionKey: replyKey,
      text: "The answer arrived",
      role: "assistant",
      unread: true,
    });
    expect(sessionIndexList({ unread: true, micro: true })).toMatchObject([
      { sessionKey: replyKey, unread: true, unreadAgentCount: 1 },
    ]);

    sessionIndexOnMessage({
      sessionKey: replyKey,
      text: "One more useful answer",
      role: "assistant",
      unread: true,
    });

    // Later user content does not erase an unread assistant reply. Only an
    // explicit read action or a watched assistant write changes the state.
    sessionIndexOnMessage({ sessionKey: replyKey, text: "Follow-up", role: "user" });
    expect(sessionIndexList({ unread: true })).toMatchObject([
      { sessionKey: replyKey, unread: true, unreadAgentCount: 2 },
    ]);
    expect(sessionIndexCount({ unread: true })).toBe(1);
  });

  it("does not count internal or synthetic assistant bookkeeping", () => {
    const sessionKey = "agent:main:aa:bookkeeping";
    sessionIndexOnStart({ sessionKey, sessionId: "bookkeeping-session", agentId: "main" });

    sessionIndexOnMessage({
      sessionKey,
      text: "Internal notice",
      role: "assistant",
      internal: true,
      unread: true,
    });
    sessionIndexOnMessage({
      sessionKey,
      text: "[[oc:task-event]] hidden runtime event",
      role: "assistant",
      unread: true,
    });

    expect(sessionIndexList({ agentId: "main" })).toMatchObject([
      { sessionKey, unread: false, unreadAgentCount: 0 },
    ]);
  });

  it("marks a thread read with an idempotent point update and preserves ordering", () => {
    const sessionKey = "agent:main:aa:read";
    const updatedAt = "2026-05-12T10:00:00.000Z";
    insertRow({ sessionKey, unread: true, unreadAgentCount: 3, updatedAt });

    expect(sessionIndexMarkRead(sessionKey)).toBe(true);
    expect(sessionIndexMarkRead(sessionKey)).toBe(false);
    const row = sessionIndexList({ agentId: "main" }).find((item) => item.sessionKey === sessionKey);
    expect(row?.unread).toBe(false);
    expect(row?.unreadAgentCount).toBe(0);
    expect(row?.updatedAt).toBe(updatedAt);
    expect(sessionIndexCount({ unread: true })).toBe(0);
  });

  it("filters unread recents without hiding pinned threads", () => {
    insertRow({ sessionKey: "agent:main:aa:recent-unread", unread: true });
    insertRow({ sessionKey: "agent:main:aa:pinned-unread", unread: true, isPinned: true });

    expect(sessionIndexList({ unread: true, isPinned: false }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:recent-unread",
    ]);
    expect(sessionIndexList({ isPinned: true }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:pinned-unread",
    ]);
  });

  it("keeps assistant output read while a dynamic webchat viewer is attached", () => {
    const sessionKey = "agent:main:aa:watched";
    const instanceId = "viewer-1";
    sessionIndexOnStart({ sessionKey, sessionId: "watched-session", agentId: "main" });

    // The key-derived webchat baseline describes the session's origin. It must
    // not be mistaken for a viewer who currently has the thread open.
    expect(getActiveSurfaces(sessionKey).map((surface) => surface.surface)).toContain("webchat");
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(false);

    attachSurface(sessionKey, { surface: "webchat", instanceId });
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(true);
    sessionIndexOnMessage({
      sessionKey,
      text: "Visible while open",
      role: "assistant",
      unread: !hasDynamicSurface(sessionKey, "webchat"),
    });
    expect(sessionIndexList({ unread: true })).toEqual([]);
    expect(sessionIndexList({ agentId: "main" })).toMatchObject([
      { sessionKey, unread: false, unreadAgentCount: 0 },
    ]);

    detachSurface(sessionKey, "webchat", instanceId);
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(false);
  });

  it("marks an unread thread read when webchat presence first attaches", async () => {
    const sessionKey = "agent:main:aa:open";
    insertRow({ sessionKey, unread: true, unreadAgentCount: 4 });
    const methods = new Map<string, (request: any) => Promise<void>>();
    installSurfaceRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
      logger: { warn: vi.fn() },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("surface.presence")!({
      params: { sessionKey, surface: "webchat", instanceId: "viewer-open", event: "attach" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    expect(response).toMatchObject({ ok: true, payload: { ok: true } });
    expect(sessionIndexList({ unread: true })).toEqual([]);
    expect(sessionIndexList({ agentId: "main" })).toMatchObject([
      { sessionKey, unread: false, unreadAgentCount: 0 },
    ]);
    detachSurface(sessionKey, "webchat", "viewer-open");
  });
});

describe("session_index.setProject RPC", () => {
  it("stamps new rows and returns stable validation errors", async () => {
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);
    const call = async (params: Record<string, unknown>) => {
      let response: { ok: boolean; payload: any } | undefined;
      await methods.get("session_index.setProject")!({
        params,
        respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
      });
      return response!;
    };
    const project = createProject({ name: "RPC scope" });

    expect(await call({ sessionKey: " ", projectId: project.id })).toEqual({
      ok: false,
      payload: { error: "session_key_required" },
    });
    expect(await call({ sessionKey: "agent:main:aa:rpc", projectId: " " })).toEqual({
      ok: false,
      payload: { error: "project_id_required" },
    });
    expect(await call({ sessionKey: "agent:main:aa:rpc", projectId: "missing" })).toMatchObject({
      ok: false,
      payload: { error: "project_not_found" },
    });
    expect(await call({ sessionKey: "agent:main:aa:rpc", projectId: project.id })).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexList({ projectId: project.id }).map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:rpc",
    ]);

    let initialResponse: { ok: boolean; payload: any } | undefined;
    await methods.get("session_index.assignInitial")!({
      params: { sessionKey: "agent:main:aa:initial-rpc", projectId: project.id },
      respond: (ok: boolean, payload: any) => { initialResponse = { ok, payload }; },
    });
    expect(initialResponse).toMatchObject({
      ok: true,
      payload: {
        ok: true,
        assignment: {
          sessionKey: "agent:main:aa:initial-rpc",
          projectId: project.id,
          changed: true,
        },
      },
    });
  });
});

describe("session_index.titles RPC", () => {
  it("returns saved titles in one exact-key batch", async () => {
    const sessionKey = "agent:main:aa:rpc-title";
    insertRow({ sessionKey, title: "Saved RPC title" });
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("session_index.titles")!({
      params: { sessionKeys: [sessionKey, "missing"] },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    expect(response).toEqual({
      ok: true,
      payload: { titles: { [sessionKey]: "Saved RPC title" } },
    });
  });
});

describe("sessionIndexDelete", () => {
  it("returns true when a row matches and moves it into the small Trash index", () => {
    insertRow({ sessionKey: "agent:main:aa:real-chat", sessionId: "sid-1" });

    expect(sessionIndexDelete("agent:main:aa:real-chat")).toBe(true);

    // The row is now hidden from the default (non-deleted) listing.
    const visible = sessionIndexList({ agentId: "main", includeDeleted: false });
    expect(visible.map((r) => r.sessionKey)).not.toContain("agent:main:aa:real-chat");
    expect(trashChatList()).toEqual([
      expect.objectContaining({
        sessionKey: "agent:main:aa:real-chat",
        sessionId: "sid-1",
        agentId: "main",
        projectId: DEFAULT_PROJECT_ID,
      }),
    ]);
  });

  it("returns false for a key that matches nothing (e.g. a truncated key)", () => {
    insertRow({ sessionKey: "agent:main:aa:real-chat", sessionId: "sid-1" });

    // A truncated/wrong key matches no row -- the bug was this reading as "ok".
    expect(sessionIndexDelete("agent:main:aa:real-ch")).toBe(false);

    // The real row is untouched.
    const visible = sessionIndexList({ agentId: "main", includeDeleted: false });
    expect(visible.map((r) => r.sessionKey)).toContain("agent:main:aa:real-chat");
  });

  it("lists trashed rows separately, restores them, and purges them permanently", () => {
    const sessionKey = "agent:main:aa:trash-chat";
    insertRow({ sessionKey, sessionId: "sid-trash" });

    expect(sessionIndexDelete(sessionKey)).toBe(true);
    expect(sessionIndexList({ agentId: "main" }).map((row) => row.sessionKey)).not.toContain(sessionKey);
    expect(sessionIndexList({ agentId: "main", onlyDeleted: true }).map((row) => row.sessionKey)).toEqual([sessionKey]);
    expect(sessionIndexCount({ agentId: "main", onlyDeleted: true })).toBe(1);

    expect(sessionIndexRestore(sessionKey)).toBe(true);
    expect(sessionIndexRestore(sessionKey)).toBe(false);
    expect(sessionIndexList({ agentId: "main" }).map((row) => row.sessionKey)).toContain(sessionKey);
    expect(sessionIndexList({ agentId: "main", onlyDeleted: true })).toEqual([]);

    expect(sessionIndexDelete(sessionKey)).toBe(true);
    expect(sessionIndexHardDelete(sessionKey)).toBe(true);
    expect(sessionIndexHardDelete(sessionKey)).toBe(false);
    expect(sessionIndexList({ agentId: "main", includeDeleted: true })).toEqual([]);
  });

  it("filters and groups global Trash records by their original project", () => {
    const project = createProject({ name: "Trash project" });
    insertRow({ sessionKey: "agent:main:aa:default-trash", title: "Default trash" });
    insertRow({
      sessionKey: "agent:main:aa:project-trash",
      title: "Project trash",
      projectId: project.id,
    });
    sessionIndexDelete("agent:main:aa:default-trash");
    sessionIndexDelete("agent:main:aa:project-trash");

    expect(trashChatCount()).toBe(2);
    expect(trashChatCount({ projectId: project.id })).toBe(1);
    expect(trashChatList({ projectId: project.id }).map((row) => row.title)).toEqual([
      "Project trash",
    ]);
    expect(trashChatProjectCounts()).toEqual(expect.arrayContaining([
      { projectId: DEFAULT_PROJECT_ID, count: 1 },
      { projectId: project.id, count: 1 },
    ]));
  });

  it("records parent links and restores or purges the complete chat subtree", () => {
    const rootKey = "agent:main:aa:tree-root";
    const childKey = "agent:worker:subagent:tree-child";
    const leafKey = "agent:worker:subagent:tree-child:subagent:leaf";
    const project = createProject({ name: "Tree project" });
    const treeKeys = [rootKey, childKey, leafKey];
    insertRow({ sessionKey: rootKey, sessionId: "sid-root", title: "Root", projectId: project.id });
    insertRow({ sessionKey: childKey, sessionId: "sid-child", agentId: "worker", title: "Child", projectId: project.id });
    insertRow({ sessionKey: leafKey, sessionId: "sid-leaf", agentId: "worker", title: "Leaf", projectId: project.id });
    setSessionProjectIds(treeKeys, project.id);

    const moved = trashChatMoveTree(rootKey, [
      { key: rootKey, sessionId: "sid-root" },
      { key: childKey, sessionId: "sid-child", parentKey: rootKey, parentRelation: "spawnedBy" },
      { key: leafKey, sessionId: "sid-leaf", parentKey: childKey, parentRelation: "spawnedBy" },
    ]);
    expect(moved).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionKey: rootKey, parentKey: null }),
      expect.objectContaining({ sessionKey: childKey, parentKey: rootKey, parentRelation: "spawnedBy" }),
      expect.objectContaining({ sessionKey: leafKey, parentKey: childKey, parentRelation: "spawnedBy" }),
    ]));
    expect(sessionIndexList()).toEqual([]);

    deleteSessionProjectIds(treeKeys);
    expect(new Set(trashChatRestoreTree(rootKey))).toEqual(new Set([rootKey, childKey, leafKey]));
    expect(treeKeys.map((key) => getSessionProjectId(key))).toEqual([
      project.id,
      project.id,
      project.id,
    ]);
    expect(sessionIndexList().map((row) => row.sessionKey)).toEqual(expect.arrayContaining([
      rootKey,
      childKey,
      leafKey,
    ]));

    trashChatMoveTree(rootKey, [
      { key: rootKey },
      { key: childKey, parentKey: rootKey, parentRelation: "spawnedBy" },
      { key: leafKey, parentKey: childKey, parentRelation: "spawnedBy" },
    ]);
    const nudge = getDb().prepare(
      "INSERT INTO session_nudge_state (sessionKey, count, lastNudgeAt) VALUES (?, ?, ?)",
    );
    nudge.run(rootKey, 1, "2026-07-18T00:00:00.000Z");
    nudge.run(childKey, 2, "2026-07-18T00:00:00.000Z");
    expect(new Set(trashChatPurgeTree(rootKey))).toEqual(new Set([rootKey, childKey, leafKey]));
    expect(sessionIndexList({ includeDeleted: true })).toEqual([]);
    expect(trashChatCount()).toBe(0);
    expect(
      getDb().prepare("SELECT COUNT(*) AS count FROM session_nudge_state").get(),
    ).toEqual({ count: 0 });
    expect(treeKeys.map((key) => getSessionProjectId(key))).toEqual([
      DEFAULT_PROJECT_ID,
      DEFAULT_PROJECT_ID,
      DEFAULT_PROJECT_ID,
    ]);
  });

  it("backfills former deletedAt tombstones once when the database opens", () => {
    const sessionKey = "agent:main:aa:legacy-tombstone";
    insertRow({ sessionKey, sessionId: "legacy-session", title: "Legacy" });
    getDb().prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?")
      .run("2026-07-01T00:00:00.000Z", sessionKey);
    getDb().prepare("DELETE FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").run(sessionKey);
    getDb().prepare("DELETE FROM meta WHERE key = ?").run("trash_index_chat_backfill_v1");

    closeDb();
    expect(trashChatList()).toEqual([
      expect.objectContaining({
        sessionKey,
        sessionId: "legacy-session",
        deletedAt: "2026-07-01T00:00:00.000Z",
      }),
    ]);
    expect(getDb().prepare("SELECT value FROM meta WHERE key = ?")
      .get("trash_index_chat_backfill_v1")).toBeTruthy();
  });

  it("migrates an interrupted legacy delete when only its deleted archive proves the move", () => {
    const sessionKey = "agent:main:aa:legacy-archive";
    const sessionId = "legacy-archive-session";
    insertRow({ sessionKey, sessionId, title: "Interrupted delete" });
    const sessionsDir = nodePath.join(tmpDir, "state", "agents", "main", "sessions");
    nodeFs.mkdirSync(sessionsDir, { recursive: true });
    nodeFs.writeFileSync(
      nodePath.join(sessionsDir, `${sessionId}.jsonl.deleted.20260718T120000.000Z`),
      '{"type":"session"}\n',
      "utf-8",
    );

    const first = migrateLegacyDeletedChatsToTrash(nodePath.join(tmpDir, "state"));
    const second = migrateLegacyDeletedChatsToTrash(nodePath.join(tmpDir, "state"));

    expect(first).toMatchObject({ alreadyCompleted: false, scanned: 1, migrated: 1, total: 1 });
    expect(second).toMatchObject({ alreadyCompleted: true, scanned: 0, migrated: 0, total: 1 });
    expect(trashChatList()).toEqual([
      expect.objectContaining({ sessionKey, sessionId, title: "Interrupted delete" }),
    ]);
    expect(sessionIndexList()).toEqual([]);
  });

  it("migrates linked descendants and records their parent relationship", () => {
    const stateDir = nodePath.join(tmpDir, "state");
    nodeFs.mkdirSync(nodePath.join(stateDir, "agents", "main"), { recursive: true });
    const rootKey = "agent:main:aa:legacy-tree-root";
    const childKey = "agent:worker:subagent:legacy-tree-child";
    insertRow({ sessionKey: rootKey, sessionId: "legacy-root" });
    insertRow({ sessionKey: childKey, sessionId: "legacy-child", agentId: "worker" });
    sessionIndexDelete(rootKey);
    sessionStoreMocks.list.mockReturnValue([
      {
        sessionKey: rootKey,
        entry: { sessionId: "legacy-root", childSessionKeys: [childKey] },
      },
      {
        sessionKey: childKey,
        entry: { sessionId: "legacy-child", spawnedBy: rootKey },
      },
    ]);

    const first = migrateLegacyTrashChatHierarchy(stateDir);
    const second = migrateLegacyTrashChatHierarchy(stateDir);

    expect(first).toMatchObject({ alreadyCompleted: false, linked: 1 });
    expect(second).toEqual({ alreadyCompleted: true, linked: 0, sessionKeys: [] });
    expect(trashChatList()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionKey: rootKey, parentKey: null }),
      expect.objectContaining({
        sessionKey: childKey,
        parentKey: rootKey,
        parentRelation: "spawnedBy",
      }),
    ]));
    expect(sessionIndexList()).toEqual([]);
  });

  it("exposes restore but rejects the unsafe legacy index-only purge RPC", async () => {
    const sessionKey = "agent:main:aa:rpc-trash-chat";
    insertRow({ sessionKey, sessionId: "sid-rpc-trash" });
    expect(sessionIndexDelete(sessionKey)).toBe(true);

    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("session_index.restore")!({
      params: { sessionKey },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({ ok: true, payload: { ok: true, restored: true } });

    expect(sessionIndexDelete(sessionKey)).toBe(true);
    await methods.get("session_index.purge")!({
      params: { sessionKey },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: false,
      payload: { error: "verified_trash_purge_required" },
    });
    expect(sessionIndexList({ includeDeleted: true })).toHaveLength(1);
  });

  it("exposes global Trash list and count RPCs", async () => {
    const sessionKey = "agent:main:aa:rpc-trash-list";
    insertRow({ sessionKey, sessionId: "sid-rpc-list", title: "RPC trash" });
    sessionIndexDelete(sessionKey);

    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("trash.count")!({
      params: { type: "chat" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({ ok: true, payload: { count: 1 } });

    await methods.get("trash.list")!({
      params: { type: "chat" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response?.ok).toBe(true);
    expect(response?.payload).toMatchObject({
      total: 1,
      items: [expect.objectContaining({ type: "chat", key: sessionKey, sessionKey, title: "RPC trash" })],
      projectCounts: [{ projectId: DEFAULT_PROJECT_ID, count: 1 }],
    });

    await methods.get("trash.purge")!({
      params: { type: "chat", key: sessionKey, verifiedSessionKeys: [] },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: false,
      payload: { message: "trash_purge_verification_incomplete" },
    });
    expect(trashChatCount()).toBe(1);

    await methods.get("trash.purge")!({
      params: { type: "chat", key: sessionKey, verifiedSessionKeys: [sessionKey] },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({
      ok: true,
      payload: { ok: true, purged: true, sessionKeys: [sessionKey] },
    });
    expect(trashChatCount()).toBe(0);
  });

  it("pages Trash with limit and skip while retaining offset compatibility", async () => {
    const sessionKeys = [
      "agent:main:aa:rpc-trash-page-a",
      "agent:main:aa:rpc-trash-page-b",
      "agent:main:aa:rpc-trash-page-c",
    ];
    for (const [index, sessionKey] of sessionKeys.entries()) {
      insertRow({ sessionKey, sessionId: `sid-rpc-page-${index}` });
      sessionIndexDelete(sessionKey);
      getDb().prepare(
        "UPDATE trash_index SET deletedAt = ? WHERE entityType = 'chat' AND entityKey = ?",
      ).run(`2026-07-1${9 - index}T12:00:00.000Z`, sessionKey);
    }

    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("trash.list")!({
      params: { type: "chat", limit: 1, skip: 1 },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: true,
      payload: {
        total: 3,
        items: [expect.objectContaining({ sessionKey: sessionKeys[1] })],
      },
    });

    await methods.get("trash.list")!({
      params: { type: "chat", limit: 1, offset: 2 },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: true,
      payload: {
        total: 3,
        items: [expect.objectContaining({ sessionKey: sessionKeys[2] })],
      },
    });
  });
});

describe("sessionIndexRepairSessionIds", () => {
  it("repairs only sessionId and preserves recency timestamps", () => {
    insertRow({
      sessionKey: "agent:main:aa:old-real-chat",
      sessionId: "",
      title: "Old real chat",
      updatedAt: "2026-05-12T10:00:00.000Z",
      lastTextAt: "2026-05-12T09:59:00.000Z",
    });

    const result = sessionIndexRepairSessionIds([
      {
        sessionKey: "agent:main:aa:old-real-chat",
        sessionId: "restored-session-id",
        agentId: "main",
      },
    ]);
    const row = sessionIndexList({ agentId: "main", limit: 1 })[0];

    expect(result).toEqual({ processed: 1, updated: 1, missing: 0 });
    expect(row?.sessionId).toBe("restored-session-id");
    expect(row?.updatedAt).toBe("2026-05-12T10:00:00.000Z");
    expect(row?.lastTextAt).toBe("2026-05-12T09:59:00.000Z");
  });
});
