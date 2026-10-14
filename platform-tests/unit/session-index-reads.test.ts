/**
 * Characterisation of the session-index writers and readers no other suite
 * drives: fork seeding, pin and archive upserts, project reassignment on a
 * deleted project, model and prompt-size setters, the engagement stamp, the
 * batch count lookup, the dashboard stats and the two windowed usage readers
 * (plugin-migration chunk 09). Real 1p.db, no doubles.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { getChatCatalogDb } from "player-one/plugin-sdk/chat-catalog";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createProject, DEFAULT_PROJECT_ID } from "player-one/plugin-sdk/projects";
import {
  sessionIndexCountsByKeys,
  sessionIndexGet,
  sessionIndexGetLastExternalUserAt,
  sessionIndexGetUsage,
  sessionIndexOnFork,
  sessionIndexReassignProject,
  sessionIndexSetArchivedMany,
  sessionIndexSetLastTurnPromptTokens,
  sessionIndexSetModel,
  sessionIndexSetPinned,
  sessionIndexSetProjectIds,
  sessionIndexStats,
  sessionIndexUsage,
  sessionIndexUsageWindows,
} from "../../runtime/src/chat-catalog/session-index.js";

let tmpDir: string;

function insertRow(params: {
  sessionKey: string;
  agentId?: string;
  model?: string;
  modelProvider?: string;
  inputTokens?: number;
  outputTokens?: number;
  messageCount?: number;
  isPinned?: boolean;
  createdAt?: string;
  updatedAt?: string;
  lastTextAt?: string | null;
  deletedAt?: string | null;
  lastExternalUserAt?: string | null;
}) {
  const ts = params.updatedAt ?? "2026-05-01T00:00:00.000Z";
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, projectId, model, modelProvider, inputTokens, outputTokens,
          totalTokens, messageCount, isPinned, createdAt, updatedAt, lastTextAt, deletedAt, lastExternalUserAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.sessionKey,
      `sid-${params.sessionKey.replace(/[^a-z0-9]+/gi, "-")}`,
      params.agentId ?? "main",
      DEFAULT_PROJECT_ID,
      params.model ?? null,
      params.modelProvider ?? null,
      params.inputTokens ?? 0,
      params.outputTokens ?? 0,
      (params.inputTokens ?? 0) + (params.outputTokens ?? 0),
      params.messageCount ?? 1,
      params.isPinned ? 1 : 0,
      params.createdAt ?? ts,
      ts,
      params.lastTextAt === undefined ? ts : params.lastTextAt,
      params.deletedAt ?? null,
      params.lastExternalUserAt ?? null,
    );
}

function column<T>(sessionKey: string, name: string): T {
  const row = getChatCatalogDb()
    .prepare(`SELECT ${name} AS value FROM session_index WHERE sessionKey = ?`)
    .get(sessionKey) as { value: T } | undefined;
  return row?.value as T;
}

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "session-index-reads-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

describe("sessionIndexOnFork", () => {
  it("seeds the copied message count and activity once, keeping newer values on a retry", () => {
    const sessionKey = "agent:main:aa:fork";
    insertRow({ sessionKey, messageCount: 0, lastTextAt: null, updatedAt: "2026-01-01T00:00:00.000Z" });

    sessionIndexOnFork({ sessionKey, messageCount: 12.7 });
    const seeded = sessionIndexGet(sessionKey)!;
    expect(seeded.messageCount).toBe(12);
    expect(seeded.lastTextAt).not.toBeNull();
    expect(seeded.updatedAt > "2026-01-01T00:00:00.000Z").toBe(true);

    sessionIndexOnFork({ sessionKey, messageCount: 3 });
    const retried = sessionIndexGet(sessionKey)!;
    expect(retried.messageCount).toBe(12);
    expect(retried.lastTextAt).toBe(seeded.lastTextAt);

    sessionIndexOnFork({ sessionKey, messageCount: Number.NaN });
    expect(sessionIndexGet(sessionKey)!.messageCount).toBe(12);
    sessionIndexOnFork({ sessionKey: "", messageCount: 5 });
  });
});

describe("pin and archive upserts", () => {
  it("setPinned creates the row with its agent and stores the label", () => {
    const sessionKey = "agent:bay:aa:pinned";
    sessionIndexSetPinned(sessionKey, true, "Sticky");
    expect(sessionIndexGet(sessionKey)).toMatchObject({
      agentId: "bay",
      isPinned: true,
      pinLabel: "Sticky",
      deletedAt: null,
    });
    sessionIndexSetPinned(sessionKey, false);
    expect(sessionIndexGet(sessionKey)).toMatchObject({ isPinned: false, pinLabel: null });
  });

  it("setArchivedMany dedupes and trims keys, upserts absent rows and refuses an empty set", () => {
    insertRow({ sessionKey: "agent:main:aa:present" });
    expect(
      sessionIndexSetArchivedMany([" agent:main:aa:present ", "agent:main:aa:present", "agent:x:aa:absent", ""], true),
    ).toEqual(["agent:main:aa:present", "agent:x:aa:absent"]);
    expect(sessionIndexGet("agent:main:aa:present")?.isArchived).toBe(true);
    expect(sessionIndexGet("agent:x:aa:absent")).toMatchObject({ agentId: "x", isArchived: true });
    expect(sessionIndexSetArchivedMany(["agent:main:aa:present"], false)).toEqual(["agent:main:aa:present"]);
    expect(sessionIndexGet("agent:main:aa:present")?.isArchived).toBe(false);
    expect(() => sessionIndexSetArchivedMany(["  "], true)).toThrow("session_keys_required");
  });
});

describe("sessionIndexReassignProject", () => {
  it("moves the deleted project's chats and trash rows back to the default project", () => {
    const project = createProject({ name: "Doomed" });
    insertRow({ sessionKey: "agent:main:aa:in-project" });
    insertRow({ sessionKey: "agent:main:aa:elsewhere" });
    sessionIndexSetProjectIds(["agent:main:aa:in-project"], project.id);
    getChatCatalogDb()
      .prepare(
        `INSERT INTO trash_index (entityType, entityKey, parentKey, parentRelation, projectId, title, deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', 'agent:main:aa:trashed', NULL, NULL, ?, NULL, '2026-05-01T00:00:00.000Z', 1, '{}')`,
      )
      .run(project.id);

    expect(sessionIndexReassignProject(project.id)).toBe(1);
    expect(sessionIndexGet("agent:main:aa:in-project")?.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(sessionIndexGet("agent:main:aa:elsewhere")?.projectId).toBe(DEFAULT_PROJECT_ID);
    expect(
      getChatCatalogDb().prepare("SELECT projectId FROM trash_index WHERE entityKey = 'agent:main:aa:trashed'").get(),
    ).toEqual({ projectId: DEFAULT_PROJECT_ID });
    expect(sessionIndexReassignProject(DEFAULT_PROJECT_ID)).toBe(0);
    expect(sessionIndexReassignProject("  ")).toBe(0);
  });
});

describe("model and prompt-size setters", () => {
  it("setModel writes the model and bumps updatedAt", () => {
    const sessionKey = "agent:main:aa:model";
    insertRow({ sessionKey, updatedAt: "2026-01-01T00:00:00.000Z" });
    sessionIndexSetModel(sessionKey, "claude-opus-4-8");
    const row = sessionIndexGet(sessionKey)!;
    expect(row.model).toBe("claude-opus-4-8");
    expect(row.updatedAt > "2026-01-01T00:00:00.000Z").toBe(true);
  });

  it("setLastTurnPromptTokens replaces the prompt size, marks the compaction source and rejects bad input", () => {
    const sessionKey = "agent:main:aa:prompt";
    insertRow({ sessionKey, inputTokens: 900 });
    sessionIndexSetLastTurnPromptTokens(sessionKey, 123.9);
    expect(sessionIndexGetUsage(sessionKey)).toMatchObject({
      lastTurnPromptTokens: 123,
      inputTokens: 900,
      contextProjectionSource: "compaction",
    });
    sessionIndexSetLastTurnPromptTokens(sessionKey, 0);
    expect(sessionIndexGetUsage(sessionKey)?.lastTurnPromptTokens).toBe(0);
    sessionIndexSetLastTurnPromptTokens(sessionKey, 77);
    sessionIndexSetLastTurnPromptTokens(sessionKey, -1);
    sessionIndexSetLastTurnPromptTokens(sessionKey, Number.NaN);
    sessionIndexSetLastTurnPromptTokens("", 5);
    expect(sessionIndexGetUsage(sessionKey)?.lastTurnPromptTokens).toBe(77);
  });
});

describe("sessionIndexGetLastExternalUserAt", () => {
  it("returns the stamp only when it parses as a date", () => {
    insertRow({ sessionKey: "agent:main:aa:engaged", lastExternalUserAt: "2026-06-01T10:00:00.000Z" });
    insertRow({ sessionKey: "agent:main:aa:garbage", lastExternalUserAt: "not a date" });
    insertRow({ sessionKey: "agent:main:aa:blank", lastExternalUserAt: "  " });
    expect(sessionIndexGetLastExternalUserAt("agent:main:aa:engaged")).toBe("2026-06-01T10:00:00.000Z");
    expect(sessionIndexGetLastExternalUserAt("agent:main:aa:garbage")).toBeNull();
    expect(sessionIndexGetLastExternalUserAt("agent:main:aa:blank")).toBeNull();
    expect(sessionIndexGetLastExternalUserAt("agent:main:aa:missing")).toBeNull();
    expect(sessionIndexGetLastExternalUserAt("")).toBeNull();
  });
});

describe("sessionIndexCountsByKeys", () => {
  it("answers only for keys with a row and tolerates blanks and duplicates", () => {
    insertRow({ sessionKey: "agent:main:aa:c1", messageCount: 4 });
    insertRow({ sessionKey: "agent:main:aa:c2", messageCount: 0 });
    expect(sessionIndexCountsByKeys([" agent:main:aa:c1 ", "agent:main:aa:c1", "agent:main:aa:c2", "nope", ""])).toEqual({
      "agent:main:aa:c1": 4,
      "agent:main:aa:c2": 0,
    });
    expect(sessionIndexCountsByKeys([])).toEqual({});
  });
});

describe("sessionIndexStats", () => {
  it("counts the active population, its tokens, pins and per-agent split", () => {
    insertRow({ sessionKey: "agent:main:aa:a", inputTokens: 100, outputTokens: 10, isPinned: true, createdAt: "2026-01-01T00:00:00.000Z" });
    insertRow({ sessionKey: "agent:main:aa:b", inputTokens: 50, outputTokens: 5, updatedAt: "2026-07-01T00:00:00.000Z" });
    insertRow({ sessionKey: "agent:bay:aa:c", agentId: "bay", inputTokens: 1, outputTokens: 1 });
    insertRow({ sessionKey: "agent:main:aa:gone", inputTokens: 999, isPinned: true, deletedAt: "2026-06-01T00:00:00.000Z" });

    expect(sessionIndexStats()).toEqual({
      total: 4,
      active: 3,
      deleted: 1,
      pinned: 1,
      totalInputTokens: 151,
      totalOutputTokens: 16,
      totalTokens: 167,
      byAgent: { main: 2, bay: 1 },
      oldestAt: "2026-01-01T00:00:00.000Z",
      newestAt: "2026-07-01T00:00:00.000Z",
    });
  });

  it("is all zeros and nulls on an empty catalogue", () => {
    expect(sessionIndexStats()).toEqual({
      total: 0,
      active: 0,
      deleted: 0,
      pinned: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      byAgent: {},
      oldestAt: null,
      newestAt: null,
    });
  });
});

describe("windowed usage", () => {
  it("sessionIndexUsage sums the window and groups by model, largest first, unknown model labelled", () => {
    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 10 * 3600_000).toISOString();
    insertRow({ sessionKey: "agent:main:aa:w1", model: "opus", inputTokens: 100, outputTokens: 10, updatedAt: recent });
    insertRow({ sessionKey: "agent:main:aa:w2", model: "opus", inputTokens: 20, outputTokens: 2, updatedAt: recent });
    insertRow({ sessionKey: "agent:main:aa:w3", inputTokens: 500, outputTokens: 50, updatedAt: recent });
    insertRow({ sessionKey: "agent:main:aa:w4", model: "haiku", inputTokens: 1000, outputTokens: 100, updatedAt: old });
    insertRow({ sessionKey: "agent:main:aa:w5", model: "quiet", inputTokens: 0, outputTokens: 0, updatedAt: recent });

    const usage = sessionIndexUsage(5);
    expect(usage.windowHours).toBe(5);
    expect(Date.parse(usage.since)).toBeGreaterThan(Date.now() - 5 * 3600_000 - 60_000);
    expect(usage.total).toEqual({ inputTokens: 620, outputTokens: 62, totalTokens: 682 });
    expect(usage.byModel).toEqual([
      { model: "unknown", inputTokens: 500, outputTokens: 50, totalTokens: 550, sessionCount: 1 },
      { model: "opus", inputTokens: 120, outputTokens: 12, totalTokens: 132, sessionCount: 2 },
    ]);
    expect(sessionIndexUsage(24).total.totalTokens).toBe(1782);
  });

  it("sessionIndexUsageWindows answers one row per window and filters the provider by substring", () => {
    const recent = new Date().toISOString();
    const old = new Date(Date.now() - 30 * 3600_000).toISOString();
    insertRow({ sessionKey: "agent:main:aa:p1", modelProvider: "Anthropic", inputTokens: 10, outputTokens: 1, updatedAt: recent });
    insertRow({ sessionKey: "agent:main:aa:p2", modelProvider: "cloud-ollama", inputTokens: 20, outputTokens: 2, updatedAt: recent });
    insertRow({ sessionKey: "agent:main:aa:p3", modelProvider: "ollama", inputTokens: 40, outputTokens: 4, updatedAt: old });

    expect(sessionIndexUsageWindows([1, 48, 0, -5])).toEqual([
      { hours: 1, totalTokens: 33, sessionCount: 2 },
      { hours: 48, totalTokens: 77, sessionCount: 3 },
    ]);
    expect(sessionIndexUsageWindows([48], "OLLAMA")).toEqual([{ hours: 48, totalTokens: 66, sessionCount: 2 }]);
    expect(sessionIndexUsageWindows([48], " anthropic ")).toEqual([{ hours: 48, totalTokens: 11, sessionCount: 1 }]);
    expect(sessionIndexUsageWindows([])).toEqual([]);
  });
});
