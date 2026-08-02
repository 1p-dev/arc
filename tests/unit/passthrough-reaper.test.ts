import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { realpath, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
  type ChatTrashProofSnapshotV1,
} from "openclaw/plugin-sdk/chat-catalog";

import {
  reapPassthroughSessionsOnce,
  type PassthroughReaperDependencies,
} from "../../plugin/src/passthrough-reaper.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  getCompactionReport,
  upsertCompactionReport,
  type CompactionReportRecord,
} from "../../easyclaw/src/gateway/compaction-reports-store.js";

const NOW = Date.parse("2026-07-18T12:00:00.000Z");
const EXPIRED_AT = NOW - 73 * 60 * 60 * 1000;
const LIVE_AT = NOW - 2 * 60 * 60 * 1000;

const temporaryDirectories: string[] = [];
let chatCatalogOverrideActive = false;
let orchestrationDbOverrideActive = false;

afterEach(() => {
  vi.restoreAllMocks();
  if (orchestrationDbOverrideActive) {
    closeDb();
    setDbPathForTests(null);
    orchestrationDbOverrideActive = false;
    chatCatalogOverrideActive = false;
  }
  if (chatCatalogOverrideActive) {
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    chatCatalogOverrideActive = false;
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function createDirectoryTree(): string {
  const root = mkdtempSync(path.join(tmpdir(), "easy-passthrough-reaper-"));
  temporaryDirectories.push(root);
  const directory = path.join(root, "agents", "passthrough", "sessions");
  const marker = path.join(directory, ".keep");
  mkdirSync(directory, { recursive: true });
  writeFileSync(marker, "");
  return directory;
}

function transcript(filePath: string, sessionId: string): string {
  writeFileSync(
    filePath,
    `${JSON.stringify({ type: "session", id: sessionId, timestamp: "2026-07-01T00:00:00Z" })}\n`,
  );
  return filePath;
}

function proof(params: {
  key: string;
  currentId: string;
  generations?: Array<{
    sessionId: string;
    variants: Array<{ path: string; kind: "live" | "deleted" | "reset" }>;
  }>;
  agentId?: string;
  lineageStatus?: "complete" | "current_absent" | "ambiguous" | "probe_error";
}): ChatTrashProofSnapshotV1 {
  const generations = params.generations ?? [
    {
      sessionId: params.currentId,
      variants: [],
    },
  ];
  return {
    version: 1,
    capturedAt: new Date(NOW).toISOString(),
    sessionKey: params.key,
    agentId: params.agentId ?? "passthrough",
    currentSessionId: params.currentId,
    parent: null,
    generationIds: generations.map((generation) => generation.sessionId),
    generations: generations.map((generation) => ({
      sessionId: generation.sessionId,
      candidatePaths: generation.variants.map((variant) =>
        variant.path.replace(/\.(?:deleted|reset)\.\d+$/, ""),
      ),
      headerTimestamp: "2026-07-01T00:00:00Z",
      headerTimestampMs: Date.parse("2026-07-01T00:00:00Z"),
      variants: generation.variants.map((variant) => ({
        path: variant.path,
        kind: variant.kind,
        archiveTimestampMs: variant.kind === "live" ? null : NOW - 1_000,
        size: 1,
        mtimeMs: NOW - 1_000,
        header: {
          id: generation.sessionId,
          timestamp: "2026-07-01T00:00:00Z",
          timestampMs: Date.parse("2026-07-01T00:00:00Z"),
          parentSession: null,
        },
      })),
    })),
    lineageStatus: params.lineageStatus ?? "complete",
    missing: [],
    probeErrors: [],
    issues: [],
  };
}

function harness(params: {
  directory: string;
  storeRows?: Array<[string, Record<string, unknown>]>;
  catalogueRows?: Array<{
    sessionKey: string;
    sessionId: string;
    agentId: string;
    updatedAt: string;
  }>;
  proofByKey: Map<string, ChatTrashProofSnapshotV1>;
}) {
  const store = new Map(params.storeRows ?? []);
  const metadataDeletes: Array<[string, string]> = [];
  const historyDrops: string[][] = [];
  const log = { info: vi.fn(), warn: vi.fn() };
  const dependencies: PassthroughReaperDependencies = {
    now: () => NOW,
    resolvePassthroughStorePath: () => path.join(params.directory, "sessions.json"),
    scanStore: (_storePath, visit) => {
      for (const [sessionKey, entry] of store) visit(sessionKey, entry as never);
    },
    readStoreEntry: (_storePath, sessionKey) => store.get(sessionKey) as never,
    deleteStoreEntry: async (_storePath, sessionKey) => (store.delete(sessionKey) ? 1 : 0),
    restoreStoreEntryIfAbsent: async (_storePath, sessionKey, entry) => {
      if (!store.has(sessionKey)) store.set(sessionKey, entry);
      return store.has(sessionKey);
    },
    listExpiredCatalogueRows: () => params.catalogueRows ?? [],
    assertMetadataIdentity: () => {},
    deleteMetadataExact: (sessionKey, sessionId) => {
      metadataDeletes.push([sessionKey, sessionId]);
    },
    captureProof: ((captureParams: { sessionKey: string }) => {
      const snapshot = params.proofByKey.get(captureParams.sessionKey);
      if (!snapshot) throw new Error("missing_test_proof");
      return snapshot;
    }) as PassthroughReaperDependencies["captureProof"],
    verifyAbsence: ((snapshot: ChatTrashProofSnapshotV1) => {
      const remainingPaths = snapshot.generations
        .flatMap((generation) => generation.variants.map((variant) => variant.path))
        .filter(existsSync);
      return {
        ok: remainingPaths.length === 0,
        capturedGenerationsAbsent: remainingPaths.length === 0,
        completeHistoryAbsent:
          remainingPaths.length === 0 && snapshot.lineageStatus === "complete",
        lineageStatus: snapshot.lineageStatus,
        generationIds: snapshot.generationIds,
        remainingPaths,
        missing: [],
        probeErrors: [],
      };
    }) as PassthroughReaperDependencies["verifyAbsence"],
    dropHistoryIndexes: ((snapshot: ChatTrashProofSnapshotV1) => {
      historyDrops.push([...snapshot.generationIds]);
      return {
        ok: true,
        droppedSessionIds: snapshot.generationIds,
        failures: [],
      };
    }) as PassthroughReaperDependencies["dropHistoryIndexes"],
    unlink,
    realpath,
  };
  return { dependencies, historyDrops, log, metadataDeletes, store };
}

describe("passthrough permanent retention reaper", () => {
  it("removes live, deleted and reset variants, then drops every paging generation", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:expired";
    const currentId = "current-generation";
    const resetId = "reset-generation";
    const live = transcript(path.join(directory, `${currentId}.jsonl`), currentId);
    const deleted = transcript(path.join(directory, `${currentId}.jsonl.deleted.1000`), currentId);
    const reset = transcript(path.join(directory, `${resetId}.jsonl.reset.900`), resetId);
    const unrelated = transcript(path.join(directory, "unrelated-orphan.jsonl"), "unrelated-orphan");
    const snapshot = proof({
      key,
      currentId,
      generations: [
        {
          sessionId: currentId,
          variants: [
            { path: live, kind: "live" },
            { path: deleted, kind: "deleted" },
          ],
        },
        { sessionId: resetId, variants: [{ path: reset, kind: "reset" }] },
      ],
    });
    const state = harness({
      directory,
      storeRows: [
        [key, { sessionId: currentId, updatedAt: EXPIRED_AT, sessionFile: live }],
      ],
      proofByKey: new Map([[key, snapshot]]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect([live, deleted, reset].some(existsSync)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(state.historyDrops).toEqual([[currentId, resetId]]);
    expect(state.metadataDeletes).toEqual([[key, currentId]]);
  });

  it("keeps files and metadata when the authoritative store delete fails", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:delete-failure";
    const sessionId = "delete-failure-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
          }),
        ],
      ]),
    });
    state.dependencies.deleteStoreEntry = async () => {
      throw new Error("database busy");
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(existsSync(live)).toBe(true);
    expect(state.store.has(key)).toBe(true);
    expect(state.historyDrops).toEqual([]);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("does not touch files when post-delete store absence cannot be verified", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:verify-failure";
    const sessionId = "verify-failure-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const entry = { sessionId, updatedAt: EXPIRED_AT };
    const state = harness({
      directory,
      storeRows: [[key, entry]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
          }),
        ],
      ]),
    });
    state.dependencies.deleteStoreEntry = async () => 1;

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("restores a runtime retry marker when transcript removal is uncertain", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:retryable";
    const sessionId = "retryable-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
          }),
        ],
      ]),
    });
    state.dependencies.unlink = async () => {
      throw Object.assign(new Error("access denied"), { code: "EACCES" });
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(state.store.has(key)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("treats an authoritatively missing transcript as successful cleanup", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:already-absent";
    const sessionId = "already-absent-generation";
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" })],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.historyDrops).toEqual([[sessionId]]);
    expect(state.metadataDeletes).toEqual([[key, sessionId]]);
  });

  it("never crosses the passthrough key or Trash-parent namespace", async () => {
    const directory = createDirectoryTree();
    const malformedKey = "agent:main:not-passthrough";
    const passKey = "agent:passthrough:malformed-trash";
    const malformedFile = transcript(path.join(directory, "main-generation.jsonl"), "main-generation");
    const passFile = transcript(path.join(directory, "pass-generation.jsonl"), "pass-generation");
    const state = harness({
      directory,
      storeRows: [
        [malformedKey, { sessionId: "main-generation", updatedAt: EXPIRED_AT }],
        [passKey, { sessionId: "pass-generation", updatedAt: EXPIRED_AT }],
      ],
      proofByKey: new Map([
        [
          passKey,
          proof({
            key: passKey,
            currentId: "pass-generation",
            generations: [
              {
                sessionId: "pass-generation",
                variants: [{ path: passFile, kind: "live" }],
              },
            ],
          }),
        ],
      ]),
    });
    state.dependencies.assertMetadataIdentity = () => {
      throw new Error("passthrough_trash_parent_namespace_mismatch");
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 0, deferred: 1 });
    expect(state.store.has(malformedKey)).toBe(true);
    expect(state.store.has(passKey)).toBe(true);
    expect(existsSync(malformedFile)).toBe(true);
    expect(existsSync(passFile)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("rejects a transcript proof that resolves under another agent", async () => {
    const directory = createDirectoryTree();
    const mainDirectory = path.join(path.dirname(path.dirname(directory)), "main", "sessions");
    mkdirSync(mainDirectory, { recursive: true });
    const key = "agent:passthrough:cross-agent-file";
    const sessionId = "cross-agent-generation";
    const mainFile = transcript(path.join(mainDirectory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [
              { sessionId, variants: [{ path: mainFile, kind: "live" }] },
            ],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(state.store.has(key)).toBe(true);
    expect(existsSync(mainFile)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("blocks a malformed Trash parent outside the passthrough namespace", async () => {
    const directory = createDirectoryTree();
    const databasePath = path.join(
      path.dirname(path.dirname(path.dirname(directory))),
      "easy.db",
    );
    setChatCatalogDbPathForTests(databasePath);
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:cross-agent-parent";
    const sessionId = "cross-agent-parent-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({ key, currentId: sessionId });
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      key,
      sessionId,
      "passthrough",
      new Date(EXPIRED_AT).toISOString(),
      new Date(EXPIRED_AT).toISOString(),
    );
    db.prepare(
      `INSERT INTO trash_index
         (entityType, entityKey, parentKey, parentRelation, projectId, title,
          deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, ?, 'parentSessionKey', 'default', NULL, ?, 1, ?)`,
    ).run(
      key,
      "agent:main:parent",
      new Date(EXPIRED_AT).toISOString(),
      JSON.stringify(snapshot),
    );
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
          }),
        ],
      ]),
    });
    const { assertMetadataIdentity: _useDefaultGuard, ...overrides } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(state.store.has(key)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("seeds bounded report pruning before exact Trash and catalogue metadata deletion", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:report-cleanup";
    const sessionId = "report-cleanup-generation";
    const snapshot = proof({ key, currentId: sessionId, lineageStatus: "current_absent" });
    const report: CompactionReportRecord = {
      sessionKey: key,
      operationId: "report-cleanup-operation",
      reportEntryId: "report-cleanup-entry",
      compactionEntryId: "report-cleanup-compaction",
      coveredRange: {
        firstEntryId: "report-cleanup-first",
        lastEntryId: "report-cleanup-last",
        fromTs: 1_000,
        toTs: 2_000,
      },
      report: "Report retained for bounded background pruning.",
      createdAt: "2026-07-18T10:00:00.000Z",
    };
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    ).run(key, sessionId, updatedAt, updatedAt);
    db.prepare(
      `INSERT INTO trash_index
         (entityType, entityKey, projectId, title, deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, 'default', NULL, ?, 1, ?)`,
    ).run(key, updatedAt, JSON.stringify(snapshot));
    upsertCompactionReport(report);
    const cutoff = db
      .prepare("SELECT MAX(rowid) AS rowId FROM compaction_reports WHERE sessionKey = ?")
      .get(key) as { rowId: number };
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const {
      assertMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(
      db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key),
    ).toBeUndefined();
    expect(
      db
        .prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?")
        .get(key),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?").get(key),
    ).toEqual({ count: 1 });
    expect(
      db.prepare(
        `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
           FROM session_locator_state WHERE sessionKey = ?`,
      ).get(key),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: cutoff.rowId,
    });
    expect(getCompactionReport(key, report.operationId)).toBeNull();
  });

  it("retries an old catalogue-backed orphan but leaves newer orphan files alone", async () => {
    const directory = createDirectoryTree();
    const oldKey = "agent:passthrough:old-orphan";
    const newKey = "agent:passthrough:new-orphan";
    const oldFile = transcript(path.join(directory, "old-orphan.jsonl.deleted.100"), "old-id");
    const newFile = transcript(path.join(directory, "new-orphan.jsonl"), "new-id");
    const state = harness({
      directory,
      catalogueRows: [
        {
          sessionKey: oldKey,
          sessionId: "old-id",
          agentId: "passthrough",
          updatedAt: new Date(EXPIRED_AT).toISOString(),
        },
        {
          sessionKey: newKey,
          sessionId: "new-id",
          agentId: "passthrough",
          updatedAt: new Date(LIVE_AT).toISOString(),
        },
      ],
      proofByKey: new Map([
        [
          oldKey,
          proof({
            key: oldKey,
            currentId: "old-id",
            generations: [
              { sessionId: "old-id", variants: [{ path: oldFile, kind: "deleted" }] },
            ],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
    expect(state.metadataDeletes).toEqual([[oldKey, "old-id"]]);
  });
});
