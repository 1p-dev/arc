import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import {
  getChatCatalogDb,
  type CaptureChatTrashProofParams,
  type ChatTrashLineageStatus,
  type ChatTrashProofSnapshotV1,
} from "player-one/plugin-sdk/chat-catalog";
import {
  getCompactionReport,
  repairSessionReports,
  resetCompactionReportsStoreForTest,
  runSessionCompactionReportPruneSliceForTests,
  runSessionCompactionReportRepairSliceForTests,
  upsertCompactionReport,
  type CompactionReportRecord,
} from "../../runtime/src/gateway/compaction-reports-store.js";

vi.mock("player-one/plugin-sdk/system-entry", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
}));

// surface-presence is runtime-owned now and imports the writer directly, so the
// seam mock above no longer covers it. Without this the real writer loads, and
// with it the channel extensions, which this lane cannot resolve.
vi.mock("../../runtime/src/gateway/system-entry.js", () => ({
  appendSystemEntry: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
  // `session_index.setProject` reaches `changeSessionProjects`, which writes
  // its notice through the warmed sibling.
  appendSystemEntryWarm: vi.fn(() => ({ ok: true, messageId: "test-system-entry" })),
}));

const sessionStoreMocks = vi.hoisted(() => ({
  get: vi.fn(),
  list: vi.fn(() => []),
  mutate: vi.fn(async () => undefined),
  reconcileTitle: vi.fn(async () => ({ state: "unchanged", current: null })),
  refreshTitleCache: vi.fn(async () => true),
  /**
   * The partial-update path, with `updateSessionStoreEntry`'s semantics: an
   * absent entry answers null WITHOUT calling back, a null patch leaves the
   * entry as it was, and anything else merges and persists with
   * `allowLoadStateShrink: true` -- so a field patched to `undefined` is
   * dropped rather than merged back in (#650). A project change reaches it
   * through `clearSessionSkillStateForProjectChange`; without it in this
   * double the setProject RPCs threw instead of clearing.
   */
  update: vi.fn(async (
    storePath: string,
    sessionKey: string,
    apply: (entry: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
  ) => {
    const existing = sessionStoreMocks.get(storePath, sessionKey) as
      | Record<string, unknown>
      | undefined;
    if (!existing) return null;
    const patch = await apply(existing);
    if (!patch) return existing;
    const next: Record<string, unknown> = { ...existing, ...patch };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
    }
    return next;
  }),
}));

vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({}),
}));

vi.mock("../../runtime/src/config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveStorePath: (_store: string | undefined, options: { agentId: string }) => (
    `C:/test-state/agents/${options.agentId}/sessions/sessions.json`
  ),
  SessionStore: {
    get: sessionStoreMocks.get,
    list: sessionStoreMocks.list,
    mutate: sessionStoreMocks.mutate,
    update: sessionStoreMocks.update,
    reconcileTitle: sessionStoreMocks.reconcileTitle,
    refreshTitleCache: sessionStoreMocks.refreshTitleCache,
  },
}));

vi.mock("../../runtime/src/gateway/session-utils.js", () => ({
  // The hub reaches the subagent registry and, through it, the channel
  // extensions, which this lane cannot resolve. The trash handlers take their
  // authoritative session group from here; each case injects its own loader.
  loadSessionGroup: (sessionKey: string) => {
    if (typeof injectedGroupLoader !== "function") {
      throw new Error("authoritative_session_group_unavailable");
    }
    return injectedGroupLoader({ sessionKey });
  },
}));

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  trashChatCount,
  trashChatList,
  trashChatMoveTree,
  trashChatProjectCounts,
  trashChatPurgeTree,
  trashChatPurgeTreeResult,
  trashChatRestoreTree,
  setTrashProofCaptureForTests,
  type AuthoritativeChatTrashGroupMember,
} from "../../runtime/src/trash/chat-trash.js";
import {
  createProject,
  deleteSessionProjectIds,
  getSessionProjectId,
  setSessionProjectIds,
} from "player-one/plugin-sdk/projects";
import { sessionIndexHandlers } from "../../runtime/src/gateway/server-methods/session-index.js";
import { trashHandlers } from "../../runtime/src/gateway/server-methods/trash.js";

// The plugin used to register these through api.registerGatewayMethod; they are
// core handler maps now. This keeps every case's registration-shaped install,
// and routes the trash handlers' session-group loader through whatever the
// case injects as api.runtime.subagent.getSessionGroup (see the hub double).
let injectedGroupLoader: ((params: { sessionKey: string }) => unknown) | undefined;
function registerSessionIndexRpcs(api: {
  runtime?: { subagent?: { getSessionGroup?: (params: { sessionKey: string }) => unknown } };
  registerGatewayMethod(name: string, handler: any): void;
}): void {
  injectedGroupLoader = api.runtime?.subagent?.getSessionGroup;
  for (const [name, handler] of Object.entries({ ...sessionIndexHandlers, ...trashHandlers })) {
    api.registerGatewayMethod(name, handler);
  }
}
import { surfaceHandlers } from "../../runtime/src/gateway/server-methods/surface.js";
import {
  sessionIndexBulkUpsert,
  sessionIndexCount,
  sessionIndexList,
  sessionIndexMarkAllRead,
  sessionIndexMarkRead,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexReconcile,
  sessionIndexRepairSessionIds,
  sessionIndexRestore,
  sessionIndexSearch,
  sessionIndexSetArchived,
} from "../../runtime/src/chat-catalog/session-index.js";
import {
  attachSurface,
  detachSurface,
  getActiveSurfaces,
  hasDynamicSurface,
} from "../../runtime/src/sessions/surface-presence.js";

let tmpDir: string;
let authoritativeGroupMembers: AuthoritativeChatTrashGroupMember[] | null = null;
const locatorSurfacePriorityBridge = Symbol.for("player-one.session-locator.surface-priority");

function loadTestTrashGroup(rootKey: string) {
  const members = authoritativeGroupMembers;
  if (members) return { rootKey, activeKey: rootKey, members };
  const row = getChatCatalogDb().prepare(
    "SELECT sessionId, agentId FROM session_index WHERE sessionKey = ?",
  ).get(rootKey) as { sessionId: string; agentId: string } | undefined;
  return row
    ? {
        rootKey,
        activeKey: rootKey,
        members: [{
          key: rootKey,
          sessionId: row.sessionId,
          agentId: row.agentId,
          childKeys: [],
        }],
      }
    : null;
}

function moveIndexedChatToTrash(sessionKey: string): boolean {
  return trashChatMoveTree(
    sessionKey,
    [{ key: sessionKey }],
    loadTestTrashGroup,
  ).length > 0;
}

function testTrashProof(
  params: CaptureChatTrashProofParams,
  lineageStatus: ChatTrashLineageStatus = "complete",
): ChatTrashProofSnapshotV1 {
  const transcriptPath = nodePath.join(tmpDir, `${params.currentSessionId}.jsonl`);
  return {
    version: 1,
    capturedAt: "2026-07-18T00:00:00.000Z",
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    currentSessionId: params.currentSessionId,
    parent: params.parentKey && params.parentRelation
      ? { key: params.parentKey, relation: params.parentRelation }
      : null,
    generationIds: [params.currentSessionId],
    generations: [{
      sessionId: params.currentSessionId,
      candidatePaths: [transcriptPath],
      headerTimestamp: "2026-07-18T00:00:00.000Z",
      headerTimestampMs: Date.parse("2026-07-18T00:00:00.000Z"),
      variants: [{
        path: transcriptPath,
        kind: "live",
        archiveTimestampMs: null,
        size: 1,
        mtimeMs: Date.parse("2026-07-18T00:00:00.000Z"),
        header: {
          id: params.currentSessionId,
          timestamp: "2026-07-18T00:00:00.000Z",
          timestampMs: Date.parse("2026-07-18T00:00:00.000Z"),
          parentSession: null,
        },
      }],
    }],
    lineageStatus,
    missing: [],
    probeErrors: lineageStatus === "probe_error"
      ? [{ path: "sessions", operation: "readdir", code: "EACCES", message: "denied" }]
      : [],
    issues: [],
  };
}

beforeEach(() => {
  sessionStoreMocks.get.mockReset();
  sessionStoreMocks.list.mockReset().mockReturnValue([]);
  sessionStoreMocks.reconcileTitle.mockReset().mockResolvedValue({
    state: "unchanged",
    current: null,
  });
  sessionStoreMocks.refreshTitleCache.mockReset().mockResolvedValue(true);
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-index-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  resetCompactionReportsStoreForTest();
  sessionStoreMocks.get.mockImplementation((_storePath: string, sessionKey: string) => {
    const row = getChatCatalogDb().prepare(
      `SELECT chat.sessionId,
              json_extract(trash.snapshotJson, '$.parent.key') AS parentKey,
              json_extract(trash.snapshotJson, '$.parent.relation') AS parentRelation
         FROM session_index AS chat
    LEFT JOIN trash_index AS trash
           ON trash.entityType = 'chat' AND trash.entityKey = chat.sessionKey
        WHERE chat.sessionKey = ?`,
    ).get(sessionKey) as {
      sessionId: string;
      parentKey: string | null;
      parentRelation: "spawnedBy" | "parentSessionKey" | null;
    } | undefined;
    if (!row) return undefined;
    return {
      sessionId: row.sessionId,
      ...(row.parentKey && row.parentRelation === "spawnedBy" ? { spawnedBy: row.parentKey } : {}),
      ...(row.parentKey && row.parentRelation === "parentSessionKey"
        ? { parentSessionKey: row.parentKey }
        : {}),
    };
  });
  setTrashProofCaptureForTests((params) => testTrashProof(params));
  authoritativeGroupMembers = null;
});

afterEach(() => {
  delete (globalThis as unknown as Record<PropertyKey, unknown>)[locatorSurfacePriorityBridge];
  resetCompactionReportsStoreForTest();
  setTrashProofCaptureForTests(null);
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
  isArchived?: boolean;
  messageCount?: number;
  projectId?: string;
  updatedAt?: string;
  lastTextAt?: string;
  unread?: boolean;
  unreadAgentCount?: number;
}) {
  getChatCatalogDb().prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, projectId, title, isPinned, isArchived, messageCount, unread, unreadAgentCount, createdAt, updatedAt, lastTextAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.sessionKey,
    params.sessionId ?? `sid-${params.sessionKey.replace(/[^a-z0-9]+/gi, "-")}`,
    params.agentId ?? "main",
    params.projectId ?? DEFAULT_PROJECT_ID,
    params.title ?? null,
    params.isPinned ? 1 : 0,
    params.isArchived ? 1 : 0,
    params.messageCount ?? 1,
    params.unread ? 1 : 0,
    params.unreadAgentCount ?? (params.unread ? 1 : 0),
    "2026-05-01T00:00:00.000Z",
    params.updatedAt ?? "2026-05-01T00:00:00.000Z",
    params.lastTextAt ?? "2026-05-01T00:00:00.000Z",
  );
  if (params.projectId && params.projectId !== DEFAULT_PROJECT_ID) {
    setSessionProjectIds([params.sessionKey], params.projectId);
  }
}

function reportRecord(
  sessionKey: string,
  operationId: string,
  report = `Report for ${operationId}.`,
): CompactionReportRecord {
  return {
    sessionKey,
    operationId,
    compactionEntryId: `${operationId}-compaction-entry`,
    coveredRange: {
      firstEntryId: `${operationId}-first-entry`,
      lastEntryId: `${operationId}-last-entry`,
      // A record carries no reportEntryId since reports were re-sourced from
      // native compaction entries, and turn numbers normalise to null on read,
      // so a fixture compared with toEqual has to carry the same shape.
      firstTurnNo: null,
      lastTurnNo: null,
      fromTs: 1_000,
      toTs: 2_000,
    },
    report,
    createdAt: "2026-08-02T12:00:00.000Z",
  };
}

function writeReportTranscript(
  transcriptPath: string,
  sessionId: string,
  report: CompactionReportRecord,
): void {
  // The shape `parseCompactionReportEntry` accepts: a NATIVE compaction entry,
  // whose id is the compaction entry id, whose summary is the report body and
  // whose details carry the operation id and the covered range. The fixture used
  // to write the retired custom entry, naming a `reportEntryId` and a
  // `COMPACTION_REPORT_CUSTOM_TYPE` that the record and the store had both lost.
  const reportEntry = {
    type: "compaction",
    id: report.compactionEntryId,
    timestamp: report.createdAt,
    summary: report.report,
    details: {
      operationId: report.operationId,
      coveredRange: report.coveredRange,
    },
  };
  nodeFs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-08-02T11:00:00.000Z",
      cwd: tmpDir,
    })}\n${JSON.stringify(reportEntry)}\n`,
    "utf8",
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

describe("session title derivation", () => {
  it("does not derive a title from a wrapped worker-task payload", () => {
    const sessionKey = "agent:bay:subagent:job-job-1-run-1";
    sessionIndexOnStart({ sessionKey, sessionId: "worker-session", agentId: "bay" });

    sessionIndexOnMessage({
      sessionKey,
      role: "user",
      agentId: "bay",
      text: '[Team Chat Message]: [[oc:worker-task-init]] {"taskId":"task-1","jobId":"job-1"}\n\nIMPORTANT FIRST STEPS',
    });

    expect(sessionIndexList({ agentId: "bay" })).toMatchObject([
      {
        sessionKey,
        title: null,
        firstText: null,
        lastText: null,
        messageCount: 1,
      },
    ]);
  });

  it("removes the Team Chat wrapper and colon from ordinary message titles", () => {
    const sessionKey = "agent:bay:subagent:a2a-thread-1";
    sessionIndexOnStart({ sessionKey, sessionId: "team-session", agentId: "bay" });

    const titleCandidate = sessionIndexOnMessage({
      sessionKey,
      role: "user",
      agentId: "bay",
      text: "[Team Chat Message]: Review the customer evidence",
    });

    // The message hook answers the title beside the lineage it stamps on the
    // index event (1732ea2c4).
    expect(titleCandidate).toEqual({ titleCandidate: "Review the customer evidence", leadKey: null, rootKey: null });

    expect(sessionIndexList({ agentId: "bay" })).toMatchObject([
      {
        sessionKey,
        title: null,
      },
    ]);
  });
});

describe("session title cache rebuild", () => {
  it("refills a wiped cache row exactly from sessions.list authority", () => {
    const sessionKey = "agent:main:aa:rebuild-title";

    const result = sessionIndexBulkUpsert([
      {
        sessionKey,
        sessionId: "rebuild-session",
        agentId: "main",
        title: "1234",
        titleSource: "user",
        updatedAt: "2026-08-02T10:00:00.000Z",
      },
    ]);

    expect(result).toEqual({ processed: 1, created: 1, updated: 0 });
    expect(sessionIndexList({ agentId: "main" })).toMatchObject([
      { sessionKey, title: "1234", titleSource: "user" },
    ]);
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

  it("marks a whole scope read, counting first without writing", () => {
    insertRow({ sessionKey: "agent:main:aa:scope-a", unread: true, unreadAgentCount: 2 });
    insertRow({ sessionKey: "agent:main:aa:scope-b", unread: true });
    insertRow({ sessionKey: "agent:other:aa:scope-c", agentId: "other", unread: true });
    insertRow({ sessionKey: "agent:main:aa:scope-archived", unread: true, isArchived: true });
    insertRow({ sessionKey: "agent:main:aa:scope-read" });

    // A dry run reports the number the confirmation shows and changes nothing.
    expect(sessionIndexMarkAllRead({ dryRun: true }).count).toBe(3);
    expect(sessionIndexCount({ unread: true })).toBe(4);

    // Narrowing to one agent leaves every other agent's threads unread.
    expect(sessionIndexMarkAllRead({ agentId: "main" }).count).toBe(2);
    expect(sessionIndexCount({ unread: true })).toBe(2);
    expect(
      sessionIndexList({ agentId: "other" }).find((row) => row.sessionKey === "agent:other:aa:scope-c")?.unread,
    ).toBe(true);

    // Archived threads stay untouched, so the count matches what is on screen.
    expect(
      sessionIndexList({ agentId: "main", isArchived: true })
        .find((row) => row.sessionKey === "agent:main:aa:scope-archived")?.unread,
    ).toBe(true);

    // Nothing left in scope is a no-op rather than an error.
    expect(sessionIndexMarkAllRead({ agentId: "main" }).count).toBe(0);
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

  it("filters archived chats in the existing indexed query and keeps count aligned", () => {
    const visibleKey = "agent:main:aa:visible";
    const archivedKey = "agent:main:aa:archived";
    insertRow({ sessionKey: visibleKey });
    insertRow({ sessionKey: archivedKey });

    sessionIndexSetArchived(archivedKey, true);

    expect(sessionIndexList({ isArchived: false }).map((row) => row.sessionKey)).toEqual([
      visibleKey,
    ]);
    expect(sessionIndexList({ isArchived: true })).toMatchObject([
      { sessionKey: archivedKey, isArchived: true },
    ]);
    expect(sessionIndexCount({ isArchived: false })).toBe(1);
    expect(sessionIndexCount({ isArchived: true })).toBe(1);

    sessionIndexSetArchived(archivedKey, false);
    expect(sessionIndexCount({ isArchived: false })).toBe(2);
  });

  it("keeps assistant output read while a dynamic webchat viewer is attached", () => {
    const sessionKey = "agent:main:aa:watched";
    const instanceId = "viewer-1";
    const priorityBridge = vi.fn();
    const root = globalThis as unknown as Record<PropertyKey, unknown>;
    root[locatorSurfacePriorityBridge] = priorityBridge;
    sessionIndexOnStart({ sessionKey, sessionId: "watched-session", agentId: "main" });

    // The key-derived webchat baseline describes the session's origin. It must
    // not be mistaken for a viewer who currently has the thread open.
    expect(getActiveSurfaces(sessionKey).map((surface) => surface.surface)).toContain("webchat");
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(false);

    attachSurface(sessionKey, { surface: "webchat", instanceId });
    expect(priorityBridge).toHaveBeenCalledWith(sessionKey);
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
    for (const [name, handler] of Object.entries(surfaceHandlers)) {
      methods.set(name, handler as (request: any) => Promise<void>);
    }

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("surface.presence")!({
      params: { sessionKey, surface: "webchat", instanceId: "viewer-open", event: "attach" },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
      context: { logGateway: { warn: vi.fn() } },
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
      payload: { error: "session_key_required", message: "sessionKey is required." },
    });
    expect(await call({ sessionKey: "agent:main:aa:rpc", projectId: " " })).toEqual({
      ok: false,
      payload: { error: "project_id_required", message: "projectId is required." },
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

  it("moves an exact deduplicated chat selection in one request", async () => {
    const firstKey = "agent:main:aa:rpc-batch-one";
    const secondKey = "agent:main:aa:rpc-batch-two";
    insertRow({ sessionKey: firstKey, title: "Batch one" });
    insertRow({ sessionKey: secondKey, title: "Batch two" });
    const project = createProject({ name: "Batch destination" });
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("session_index.setProjects")!({
      params: {
        sessionKeys: [firstKey, ` ${secondKey} `, firstKey],
        projectId: project.id,
      },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        changed: 2,
        sessionKeys: [firstKey, secondKey],
      },
    });
    expect(sessionIndexList({ projectId: project.id }).map((row) => row.sessionKey).sort())
      .toEqual([firstKey, secondKey].sort());
  });
});

describe("session archive RPCs", () => {
  it("hides and restores one indexed chat without removing it from search", async () => {
    const sessionKey = "agent:main:aa:rpc-archive";
    insertRow({ sessionKey, title: "Archive searchable" });
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);
    const call = async (method: "session_index.archive" | "session_index.unarchive") => {
      let response: { ok: boolean; payload: any } | undefined;
      await methods.get(method)!({
        params: { sessionKey },
        respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
      });
      return response;
    };

    expect(await call("session_index.archive")).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexList({ isArchived: false })).toEqual([]);
    expect(sessionIndexSearch("Archive searchable")).toMatchObject([
      { sessionKey, isArchived: true },
    ]);

    expect(await call("session_index.unarchive")).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(sessionIndexList({ isArchived: false })).toMatchObject([
      { sessionKey, isArchived: false },
    ]);
  });

  it("hides an exact deduplicated chat selection in one request", async () => {
    const firstKey = "agent:main:aa:rpc-archive-one";
    const secondKey = "agent:main:aa:rpc-archive-two";
    insertRow({ sessionKey: firstKey, title: "Archive one" });
    insertRow({ sessionKey: secondKey, title: "Archive two" });
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("session_index.archiveMany")!({
      params: { sessionKeys: [firstKey, ` ${secondKey} `, firstKey] },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    expect(response).toEqual({
      ok: true,
      payload: { ok: true, sessionKeys: [firstKey, secondKey] },
    });
    expect(sessionIndexList({ isArchived: false })).toEqual([]);
    expect(sessionIndexList({ isArchived: true }).map((row) => row.sessionKey).sort())
      .toEqual([firstKey, secondKey].sort());
  });
});

describe("verified Trash moves", () => {
  it("moves an exact indexed chat into the typed Trash index", () => {
    insertRow({ sessionKey: "agent:main:aa:real-chat", sessionId: "sid-1" });

    expect(moveIndexedChatToTrash("agent:main:aa:real-chat")).toBe(true);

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
    expect(moveIndexedChatToTrash("agent:main:aa:real-ch")).toBe(false);

    // The real row is untouched.
    const visible = sessionIndexList({ agentId: "main", includeDeleted: false });
    expect(visible.map((r) => r.sessionKey)).toContain("agent:main:aa:real-chat");
  });

  it("lists trashed rows separately, restores them, and purges them permanently", () => {
    const sessionKey = "agent:main:aa:trash-chat";
    insertRow({ sessionKey, sessionId: "sid-trash" });

    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
    expect(sessionIndexList({ agentId: "main" }).map((row) => row.sessionKey)).not.toContain(sessionKey);
    expect(sessionIndexList({ agentId: "main", onlyDeleted: true }).map((row) => row.sessionKey)).toEqual([sessionKey]);
    expect(sessionIndexCount({ agentId: "main", onlyDeleted: true })).toBe(1);

    expect(sessionIndexRestore(sessionKey)).toBe(true);
    expect(sessionIndexRestore(sessionKey)).toBe(false);
    expect(sessionIndexList({ agentId: "main" }).map((row) => row.sessionKey)).toContain(sessionKey);
    expect(sessionIndexList({ agentId: "main", onlyDeleted: true })).toEqual([]);

    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
    sessionStoreMocks.get.mockReturnValue(undefined);
    expect(trashChatPurgeTree(sessionKey)).toEqual([sessionKey]);
    expect(trashChatPurgeTree(sessionKey)).toEqual([]);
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
    moveIndexedChatToTrash("agent:main:aa:default-trash");
    moveIndexedChatToTrash("agent:main:aa:project-trash");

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
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-root",
        agentId: "main",
        childKeys: [childKey],
        role: "root",
        depth: 0,
      },
      {
        key: childKey,
        sessionId: "sid-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [leafKey],
        role: "child",
        depth: 1,
      },
      {
        key: leafKey,
        sessionId: "sid-leaf",
        agentId: "worker",
        parentKey: childKey,
        parentRelation: "spawnedBy",
        childKeys: [],
        role: "child",
        depth: 2,
      },
    ];

    const moved = trashChatMoveTree(rootKey, [
      { key: rootKey, sessionId: "sid-root" },
      { key: childKey, sessionId: "sid-child", parentKey: rootKey, parentRelation: "spawnedBy" },
      { key: leafKey, sessionId: "sid-leaf", parentKey: childKey, parentRelation: "spawnedBy" },
    ], loadTestTrashGroup);
    expect(moved).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionKey: rootKey, parentKey: null }),
      expect.objectContaining({ sessionKey: childKey, parentKey: rootKey, parentRelation: "spawnedBy" }),
      expect.objectContaining({ sessionKey: leafKey, parentKey: childKey, parentRelation: "spawnedBy" }),
    ]));
    expect(sessionIndexList()).toEqual([]);

    deleteSessionProjectIds(treeKeys);
    sessionStoreMocks.get.mockClear();
    expect(new Set(trashChatRestoreTree(rootKey))).toEqual(new Set([rootKey, childKey, leafKey]));
    expect(sessionStoreMocks.get.mock.calls).toEqual(expect.arrayContaining([
      ["C:/test-state/agents/main/sessions/sessions.json", rootKey],
      ["C:/test-state/agents/worker/sessions/sessions.json", childKey],
      ["C:/test-state/agents/worker/sessions/sessions.json", leafKey],
    ]));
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
    ], loadTestTrashGroup);
    const nudge = getDb().prepare(
      "INSERT INTO session_nudge_state (sessionKey, count, lastNudgeAt) VALUES (?, ?, ?)",
    );
    nudge.run(rootKey, 1, "2026-07-18T00:00:00.000Z");
    nudge.run(childKey, 2, "2026-07-18T00:00:00.000Z");
    sessionStoreMocks.get.mockReturnValue(undefined);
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

  it("refuses to move a chat tree when an authoritative child is omitted", () => {
    const rootKey = "agent:main:aa:incomplete-tree-root";
    const childKey = "agent:worker:subagent:incomplete-tree-child";
    insertRow({ sessionKey: rootKey, sessionId: "sid-incomplete-root" });
    insertRow({ sessionKey: childKey, sessionId: "sid-incomplete-child", agentId: "worker" });
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-incomplete-root",
        agentId: "main",
        childKeys: [childKey],
        role: "root",
        depth: 0,
      },
      {
        key: childKey,
        sessionId: "sid-incomplete-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [],
        role: "child",
        depth: 1,
      },
    ];

    expect(() => trashChatMoveTree(rootKey, [
      { key: rootKey, sessionId: "sid-incomplete-root" },
    ], loadTestTrashGroup)).toThrow(
      `trash_chat_tree_incomplete:before_prepare:missing=${childKey}:extra=none`,
    );
    expect(trashChatCount()).toBe(0);
  });

  it("revalidates the authoritative child tree inside the trash.move RPC", async () => {
    const rootKey = "agent:main:aa:rpc-tree-root";
    const childKey = "agent:worker:subagent:rpc-tree-child";
    insertRow({ sessionKey: rootKey, sessionId: "sid-rpc-tree-root" });
    insertRow({ sessionKey: childKey, sessionId: "sid-rpc-tree-child", agentId: "worker" });
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-rpc-tree-root",
        agentId: "main",
        childKeys: [childKey],
      },
      {
        key: childKey,
        sessionId: "sid-rpc-tree-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [],
      },
    ];

    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      runtime: {
        subagent: {
          getSessionGroup: ({ sessionKey }: { sessionKey: string }) => (
            loadTestTrashGroup(sessionKey)
          ),
        },
      },
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("trash.move")!({
      params: {
        type: "chat",
        key: rootKey,
        items: [{ key: rootKey, sessionId: "sid-rpc-tree-root" }],
      },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: false,
      payload: { error: "trash_chat_tree_incomplete" },
    });
    expect(trashChatCount()).toBe(0);

    await methods.get("trash.move")!({
      params: {
        type: "chat",
        key: rootKey,
        items: [
          { key: rootKey, sessionId: "sid-rpc-tree-root" },
          {
            key: childKey,
            sessionId: "sid-rpc-tree-child",
            agentId: "worker",
            parentKey: rootKey,
            parentRelation: "spawnedBy",
          },
        ],
      },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toMatchObject({
      ok: true,
      payload: {
        moved: true,
        sessionKeys: expect.arrayContaining([rootKey, childKey]),
      },
    });
    expect(trashChatCount()).toBe(2);
  });

  it("refuses the final Trash purge when a child appears after the recorded tree check", async () => {
    const rootKey = "agent:main:aa:purge-race-root";
    const childKey = "agent:worker:subagent:purge-race-child";
    const lateGrandchildKey = "agent:worker:subagent:purge-race-late-grandchild";
    insertRow({ sessionKey: rootKey, sessionId: "sid-purge-race-root" });
    insertRow({ sessionKey: childKey, sessionId: "sid-purge-race-child", agentId: "worker" });
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-purge-race-root",
        agentId: "main",
        childKeys: [childKey],
      },
      {
        key: childKey,
        sessionId: "sid-purge-race-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [],
      },
    ];
    trashChatMoveTree(rootKey, [
      { key: rootKey, sessionId: "sid-purge-race-root" },
      {
        key: childKey,
        sessionId: "sid-purge-race-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
      },
    ], loadTestTrashGroup);
    sessionStoreMocks.get.mockReturnValue(undefined);

    let childProbeCount = 0;
    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      runtime: {
        subagent: {
          getSessionGroup: ({ sessionKey }: { sessionKey: string }) => {
            if (sessionKey !== childKey) return null;
            childProbeCount += 1;
            const childKeys = childProbeCount === 1 ? [] : [lateGrandchildKey];
            return {
              rootKey: childKey,
              activeKey: childKey,
              members: [
                {
                  key: childKey,
                  agentId: "worker",
                  childKeys,
                },
                ...(childKeys.length > 0
                  ? [{
                      key: lateGrandchildKey,
                      sessionId: "sid-purge-race-late-grandchild",
                      agentId: "worker",
                      parentKey: childKey,
                      parentRelation: "spawnedBy" as const,
                      childKeys: [],
                    }]
                  : []),
              ],
            };
          },
        },
      },
      registerGatewayMethod(name: string, handler: (request: any) => Promise<void>) {
        methods.set(name, handler);
      },
    } as any);

    let response: { ok: boolean; payload: any } | undefined;
    await methods.get("trash.purge")!({
      params: {
        type: "chat",
        key: rootKey,
        verifiedSessionKeys: [rootKey, childKey],
      },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });

    expect(response).toMatchObject({
      ok: false,
      payload: { error: "trash_chat_purge_live_children_remaining" },
    });
    expect(childProbeCount).toBe(2);
    expect(trashChatCount()).toBe(2);
  });

  it("keeps strict purge guarded and force-purges only the stale generation", () => {
    const sessionKey = "agent:main:aa:runtime-purge-guard";
    insertRow({ sessionKey, sessionId: "sid-runtime-purge-guard" });
    trashChatMoveTree(
      sessionKey,
      [{ key: sessionKey, sessionId: "sid-runtime-purge-guard" }],
      loadTestTrashGroup,
    );

    sessionStoreMocks.get.mockReturnValue({ sessionId: "sid-runtime-purge-guard" });
    expect(() => trashChatPurgeTree(sessionKey)).toThrow(
      `trash_chat_purge_runtime_same_generation_remaining:${sessionKey}`,
    );

    sessionStoreMocks.get.mockReturnValue({ sessionId: "sid-newer-generation" });
    expect(() => trashChatPurgeTree(sessionKey)).toThrow(
      `trash_chat_purge_runtime_newer_generation_conflict:${sessionKey}`,
    );

    sessionStoreMocks.get.mockImplementation(() => {
      throw new Error("store unavailable");
    });
    expect(() => trashChatPurgeTree(sessionKey)).toThrow(
      `trash_chat_purge_runtime_probe_failed:${sessionKey}`,
    );
    expect(trashChatCount()).toBe(1);

    sessionStoreMocks.get.mockReturnValue({ sessionId: "sid-newer-generation" });
    expect(trashChatPurgeTreeResult(
      sessionKey,
      undefined,
      undefined,
      { forceTrashGeneration: true },
    )).toEqual({
      purgedKeys: [sessionKey],
      deletedIndexKeys: [],
      preservedIndexKeys: [sessionKey],
    });
    expect(sessionIndexList({ limit: 10 })).toEqual([
      expect.objectContaining({
        sessionKey,
        sessionId: "sid-newer-generation",
      }),
    ]);
    expect(trashChatCount()).toBe(0);
  });

  it("seeds bounded report pruning before proof and catalogue removal", () => {
    const sessionKey = "agent:main:aa:purged-report-cleanup";
    const sessionId = "sid-purged-report-cleanup";
    insertRow({ sessionKey, sessionId });
    getChatCatalogDb()
      .prepare("INSERT INTO session_turn_state (sessionKey, nextTurnNo, updatedAt) VALUES (?, 4, ?)")
      .run(sessionKey, "2026-08-02T12:00:00.000Z");
    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
    // A chat in the Trash can still be restored, so its turn numbering stays.
    expect(
      getChatCatalogDb()
        .prepare("SELECT nextTurnNo FROM session_turn_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ nextTurnNo: 4 });
    for (let index = 0; index <= 200; index += 1) {
      upsertCompactionReport(reportRecord(sessionKey, `purged-report-${index}`));
    }
    sessionStoreMocks.get.mockReturnValue(undefined);

    expect(trashChatPurgeTreeResult(sessionKey)).toEqual({
      purgedKeys: [sessionKey],
      deletedIndexKeys: [sessionKey],
      preservedIndexKeys: [],
    });
    expect(trashChatCount()).toBe(0);
    expect(
      getChatCatalogDb()
        .prepare("SELECT 1 FROM session_index WHERE sessionKey = ?")
        .get(sessionKey),
    ).toBeUndefined();
    expect(
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ count: 201 });
    expect(
      getChatCatalogDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(sessionKey),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: expect.any(Number),
    });
    expect(getCompactionReport(sessionKey, "purged-report-200")).toBeNull();

    // The collector reclaims everything the seed covered in one bounded pass.
    // The chat is gone for good, so its locator row and its turn-number latch
    // go with the reports: every deleted chat used to leave both behind (#784).
    expect(runSessionCompactionReportPruneSliceForTests()).toMatchObject({
      status: "pruned",
      sessionKey,
      pruned: 201,
    });
    expect(
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ count: 0 });
    expect(
      getChatCatalogDb()
        .prepare("SELECT 1 FROM session_locator_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toBeUndefined();
    expect(
      getChatCatalogDb()
        .prepare("SELECT 1 FROM session_turn_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toBeUndefined();
  });

  it("keeps a preserved newer generation hidden until its authoritative report rebuild", () => {
    const sessionKey = "agent:main:aa:preserved-report-rebuild";
    const purgedSessionId = "sid-preserved-old";
    const currentSessionId = "sid-preserved-current";
    insertRow({ sessionKey, sessionId: purgedSessionId });
    getChatCatalogDb()
      .prepare("INSERT INTO session_turn_state (sessionKey, nextTurnNo, updatedAt) VALUES (?, 7, ?)")
      .run(sessionKey, "2026-08-02T12:00:00.000Z");
    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
    const oldReport = reportRecord(sessionKey, "preserved-old-report");
    const currentReport = reportRecord(sessionKey, "preserved-current-report");
    upsertCompactionReport(oldReport);
    upsertCompactionReport(currentReport);
    sessionStoreMocks.get.mockReturnValue({
      sessionId: currentSessionId,
      updatedAt: Date.parse("2026-08-02T13:00:00.000Z"),
    });

    expect(
      trashChatPurgeTreeResult(sessionKey, undefined, undefined, {
        forceTrashGeneration: true,
      }),
    ).toEqual({
      purgedKeys: [sessionKey],
      deletedIndexKeys: [],
      preservedIndexKeys: [sessionKey],
    });
    expect(
      getChatCatalogDb()
        .prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ sessionId: currentSessionId });
    expect(
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ count: 2 });
    expect(getCompactionReport(sessionKey, oldReport.operationId)).toBeNull();
    expect(getCompactionReport(sessionKey, currentReport.operationId)).toBeNull();
    expect(
      getChatCatalogDb()
        .prepare("SELECT reportPruneSessionId FROM session_locator_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ reportPruneSessionId: purgedSessionId });

    // A report row records no generation of its own -- it is keyed by
    // (sessionKey, operationId) alone -- so the seed cannot single out the
    // purged generation's rows. It fences everything that existed at purge
    // time instead, and the surviving generation gets its reports back from
    // the authoritative rebuild rather than by being spared the delete.
    expect(runSessionCompactionReportPruneSliceForTests()).toMatchObject({
      status: "pruned",
      sessionKey,
      pruned: 2,
    });
    expect(
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ count: 0 });
    expect(
      getChatCatalogDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(sessionKey),
    ).toEqual({ reportState: "unindexed", reportPruneSessionId: null });
    // The surviving generation keeps its turn numbering.
    expect(
      getChatCatalogDb()
        .prepare("SELECT nextTurnNo FROM session_turn_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ nextTurnNo: 7 });

    // Releasing the session is the point: 'unindexed' is what the repair sweep
    // accepts, so the surviving generation can be re-derived from its
    // transcript. That rebuild reads the chat-history offsets index, which this
    // suite does not stand up, so it is covered in compaction-reports-store's
    // own tests rather than asserted here.
    const transcriptPath = nodePath.join(tmpDir, `${currentSessionId}.jsonl`);
    writeReportTranscript(transcriptPath, currentSessionId, currentReport);
    repairSessionReports(sessionKey, transcriptPath);
    expect(getCompactionReport(sessionKey, oldReport.operationId)).toBeNull();
    expect(
      getChatCatalogDb()
        .prepare("SELECT reportPruneSessionId FROM session_locator_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ reportPruneSessionId: null });
  });

  it("seeds report pruning before an agent-scoped hard delete removes the catalogue row", () => {
    const sessionKey = "agent:main:aa:hard-delete-report-cleanup";
    const sessionId = "sid-hard-delete-report-cleanup";
    const report = reportRecord(sessionKey, "hard-delete-report");
    insertRow({ sessionKey, sessionId });
    upsertCompactionReport(report);

    expect(trashChatPurgeTreeResult(sessionKey, "main")).toEqual({
      purgedKeys: [sessionKey],
      deletedIndexKeys: [sessionKey],
      preservedIndexKeys: [],
    });
    expect(
      getChatCatalogDb()
        .prepare("SELECT 1 FROM session_index WHERE sessionKey = ?")
        .get(sessionKey),
    ).toBeUndefined();
    expect(
      getChatCatalogDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(sessionKey),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: expect.any(Number),
    });
    expect(getCompactionReport(sessionKey, report.operationId)).toBeNull();
  });

  it("refuses an agent-scoped purge when any Trash descendant belongs to another agent", () => {
    const rootKey = "agent:passthrough:scoped-root";
    const childKey = "agent:worker:subagent:scoped-child";
    insertRow({ sessionKey: rootKey, sessionId: "sid-scoped-root", agentId: "passthrough" });
    insertRow({ sessionKey: childKey, sessionId: "sid-scoped-child", agentId: "worker" });
    authoritativeGroupMembers = [
      {
        key: rootKey,
        sessionId: "sid-scoped-root",
        agentId: "passthrough",
        childKeys: [childKey],
        role: "root",
        depth: 0,
      },
      {
        key: childKey,
        sessionId: "sid-scoped-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
        childKeys: [],
        role: "child",
        depth: 1,
      },
    ];
    trashChatMoveTree(rootKey, [
      { key: rootKey, sessionId: "sid-scoped-root", agentId: "passthrough" },
      {
        key: childKey,
        sessionId: "sid-scoped-child",
        agentId: "worker",
        parentKey: rootKey,
        parentRelation: "spawnedBy",
      },
    ], loadTestTrashGroup);

    expect(trashChatPurgeTree(rootKey, "passthrough")).toEqual([]);
    expect(trashChatCount()).toBe(2);
  });

  it("exposes restore but rejects the unsafe legacy index-only purge RPC", async () => {
    const sessionKey = "agent:main:aa:rpc-trash-chat";
    insertRow({ sessionKey, sessionId: "sid-rpc-trash" });
    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);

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
    expect(sessionStoreMocks.refreshTitleCache).toHaveBeenCalledWith(
      "C:/test-state/agents/main/sessions/sessions.json",
      sessionKey,
    );

    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
    sessionStoreMocks.refreshTitleCache.mockClear();
    await methods.get("trash.restore")!({
      params: { type: "chat", key: sessionKey },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({
      ok: true,
      payload: { ok: true, restored: true, sessionKeys: [sessionKey] },
    });
    expect(sessionStoreMocks.refreshTitleCache).toHaveBeenCalledWith(
      "C:/test-state/agents/main/sessions/sessions.json",
      sessionKey,
    );

    expect(moveIndexedChatToTrash(sessionKey)).toBe(true);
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
    moveIndexedChatToTrash(sessionKey);

    const methods = new Map<string, (request: any) => Promise<void>>();
    registerSessionIndexRpcs({
      runtime: {
        subagent: {
          getSessionGroup: ({ sessionKey: key }: { sessionKey: string }) => (
            loadTestTrashGroup(key)
          ),
        },
      },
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
      payload: {
        error: "trash_purge_verification_incomplete",
        message: "Not every linked chat was verified as deleted, so the Trash entry was kept.",
      },
    });
    expect(trashChatCount()).toBe(1);

    sessionStoreMocks.get.mockReturnValue(undefined);
    await methods.get("trash.purge")!({
      params: { type: "chat", key: sessionKey, verifiedSessionKeys: [sessionKey] },
      respond: (ok: boolean, payload: any) => { response = { ok, payload }; },
    });
    expect(response).toEqual({
      ok: true,
      payload: {
        ok: true,
        purged: true,
        sessionKeys: [sessionKey],
        deletedIndexKeys: [sessionKey],
        preservedIndexKeys: [],
      },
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
      moveIndexedChatToTrash(sessionKey);
      getChatCatalogDb().prepare(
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

describe("sessionIndexReconcile", () => {
  it("removes stale metadata only when the transcript is authoritatively absent", () => {
    const sessionKey = "agent:main:aa:stale-absent";
    const sessionId = "sid-stale-absent";
    const report = reportRecord(sessionKey, "stale-absent-report");
    insertRow({ sessionKey, sessionId });
    upsertCompactionReport(report);
    const cutoff = getChatCatalogDb()
      .prepare("SELECT MAX(rowid) AS rowId FROM compaction_reports WHERE sessionKey = ?")
      .get(sessionKey) as { rowId: number };
    setTrashProofCaptureForTests((params) => testTrashProof(params, "current_absent"));
    sessionStoreMocks.get.mockReturnValue(undefined);

    expect(sessionIndexReconcile("main", new Set())).toBe(1);
    expect(sessionIndexList({ includeDeleted: true })).toEqual([]);
    expect(trashChatCount()).toBe(0);
    expect(
      getChatCatalogDb()
        .prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?")
        .get(sessionKey),
    ).toEqual({ count: 1 });
    expect(
      getChatCatalogDb()
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
             FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(sessionKey),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: cutoff.rowId,
    });
    expect(getCompactionReport(sessionKey, report.operationId)).toBeNull();
  });

  it("keeps catalogue metadata when a runtime row returns during stale cleanup", () => {
    const sessionKey = "agent:main:aa:stale-race";
    const report = reportRecord(sessionKey, "stale-race-report");
    insertRow({ sessionKey, sessionId: "sid-stale-race" });
    upsertCompactionReport(report);
    setTrashProofCaptureForTests((params) => testTrashProof(params, "current_absent"));
    sessionStoreMocks.get
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(undefined)
      .mockReturnValue({ sessionId: "sid-stale-race" });

    expect(sessionIndexReconcile("main", new Set())).toBe(0);
    expect(sessionIndexList({ includeDeleted: true })).toEqual([
      expect.objectContaining({ sessionKey, sessionId: "sid-stale-race" }),
    ]);
    expect(getCompactionReport(sessionKey, report.operationId)).toEqual(report);
    expect(
      getChatCatalogDb()
        .prepare("SELECT 1 FROM session_locator_state WHERE sessionKey = ?")
        .get(sessionKey),
    ).toBeUndefined();
  });

  it("keeps recoverable transcripts and probe failures out of Trash", () => {
    const recoverableKey = "agent:main:aa:recoverable-orphan";
    const uncertainKey = "agent:main:aa:probe-error";
    insertRow({ sessionKey: recoverableKey, sessionId: "sid-recoverable" });
    insertRow({ sessionKey: uncertainKey, sessionId: "sid-uncertain" });
    setTrashProofCaptureForTests((params) => testTrashProof(
      params,
      params.sessionKey === uncertainKey ? "probe_error" : "complete",
    ));

    expect(sessionIndexReconcile("main", new Set())).toBe(0);
    expect(new Set(sessionIndexList({ includeDeleted: true }).map((row) => row.sessionKey)))
      .toEqual(new Set([recoverableKey, uncertainKey]));
    expect(trashChatCount()).toBe(0);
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
