import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeSync,
  writeFileSync,
} from "node:fs";
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
  type ChatTrashProofSnapshotV1,
} from "easy/plugin-sdk/chat-catalog";

import {
  reapPassthroughSessionsOnce,
  type PassthroughReaperDependencies,
} from "../../runtime/src/sessions/passthrough-reaper.js";
import { captureChatTrashProof } from "../../runtime/src/gateway/chat-trash-proof.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/easy-db/orchestration-store.js";
import {
  upsertCompactionReport,
  type CompactionReportRecord,
} from "../../runtime/src/gateway/compaction-reports-store.js";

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
  utimesSync(filePath, EXPIRED_AT / 1_000, EXPIRED_AT / 1_000);
  return filePath;
}

function proof(params: {
  key: string;
  currentId: string;
  generations?: Array<{
    sessionId: string;
    variants: Array<{
      path: string;
      kind: "live" | "deleted" | "reset";
      mtimeMs?: number;
    }>;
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
        ...(existsSync(variant.path)
          ? {
              size: statSync(variant.path).size,
              mtimeMs: variant.mtimeMs ?? statSync(variant.path).mtimeMs,
            }
          : { size: 1, mtimeMs: variant.mtimeMs ?? EXPIRED_AT }),
        path: variant.path,
        kind: variant.kind,
        archiveTimestampMs: variant.kind === "live" ? null : NOW - 1_000,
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
  corruptStoreRows?: Array<[string, { updatedAt: number; identity: string }]>;
  catalogueRows?: Array<{
    sessionKey: string;
    sessionId: string;
    agentId: string;
    updatedAt: string;
    deletedAt?: string | null;
  }>;
  proofByKey: Map<string, ChatTrashProofSnapshotV1>;
  proofByGeneration?: Map<string, ChatTrashProofSnapshotV1>;
}) {
  const store = new Map(params.storeRows ?? []);
  const corruptStore = new Map(params.corruptStoreRows ?? []);
  const metadataDeletes: Array<[string, string]> = [];
  const metadataExpectations: Array<unknown> = [];
  const historyDrops: string[][] = [];
  const deletedMetadata = new Set<string>();
  const log = { info: vi.fn(), warn: vi.fn() };
  const dependencies: PassthroughReaperDependencies = {
    now: () => NOW,
    resolvePassthroughStorePath: () => path.join(params.directory, "sessions.json"),
    listStoreRows: (_storePath, offset, limit) => {
      const raw = [
        ...[...store].map(([sessionKey, entry]) => ({
          kind: "entry" as const,
          sessionKey,
          updatedAt:
            typeof entry.updatedAt === "number"
              ? entry.updatedAt
              : Date.parse(String(entry.updatedAt)),
          entry,
        })),
        ...[...corruptStore].map(([sessionKey, corrupt]) => ({
          kind: "corrupt" as const,
          sessionKey,
          updatedAt: corrupt.updatedAt,
          corrupt,
        })),
      ]
        .sort(
          (left, right) =>
            left.updatedAt - right.updatedAt || left.sessionKey.localeCompare(right.sessionKey),
        )
        .slice(offset, offset + limit);
      return {
        rows: raw
          .filter((row) => row.kind === "entry")
          .map((row) => ({ sessionKey: row.sessionKey, entry: row.entry as never })),
        corruptRows: raw
          .filter((row) => row.kind === "corrupt")
          .map((row) => ({ sessionKey: row.sessionKey, ...row.corrupt })),
        scanned: raw.length,
      };
    },
    readStoreEntry: (_storePath, sessionKey) => {
      const entry = store.get(sessionKey);
      if (entry) return { state: "found", entry: entry as never };
      const corrupt = corruptStore.get(sessionKey);
      if (corrupt) return { state: "corrupt", ...corrupt };
      return { state: "missing" };
    },
    deleteStoreEntry: async (_storePath, sessionKey, expectation) => {
      const current = store.get(sessionKey);
      if (!current) return "missing";
      if (
        current.sessionId !== expectation.sessionId ||
        current.updatedAt !== expectation.updatedAt ||
        (typeof current.sessionFile === "string" ? current.sessionFile : null) !==
          expectation.sessionFile
      ) {
        return "conflict";
      }
      store.delete(sessionKey);
      return "deleted";
    },
    deleteCorruptStoreEntry: async (_storePath, sessionKey, expectation) => {
      const current = corruptStore.get(sessionKey);
      if (!current) return "missing";
      if (
        current.updatedAt !== expectation.updatedAt ||
        current.identity !== expectation.identity
      ) {
        return "conflict";
      }
      corruptStore.delete(sessionKey);
      return "deleted";
    },
    restoreStoreEntryIfAbsent: async (_storePath, sessionKey, entry) => {
      if (!store.has(sessionKey)) store.set(sessionKey, entry);
      return store.has(sessionKey);
    },
    listExpiredCatalogueRows: (_cutoffIso, offset, limit) =>
      (params.catalogueRows ?? [])
        .filter((row) => !deletedMetadata.has(row.sessionKey))
        .slice(offset, offset + limit),
    captureMetadataIdentity: (sessionKey) => {
      if (deletedMetadata.has(sessionKey)) {
        return { catalogue: null, trash: null, childCount: 0 };
      }
      const entry = store.get(sessionKey);
      const row = params.catalogueRows?.find((candidate) => candidate.sessionKey === sessionKey);
      const sessionId =
        row?.sessionId ?? (typeof entry?.sessionId === "string" ? entry.sessionId : "");
      return {
        catalogue: {
          sessionId,
          agentId: row?.agentId ?? "passthrough",
          updatedAt: row?.updatedAt ?? new Date(EXPIRED_AT).toISOString(),
          deletedAt: row?.deletedAt ?? null,
        },
        trash: null,
        childCount: 0,
      };
    },
    deleteMetadataExact: (sessionKey, expectation) => {
      metadataDeletes.push([sessionKey, expectation.catalogue?.sessionId ?? ""]);
      metadataExpectations.push(expectation);
      deletedMetadata.add(sessionKey);
      return { catalogueDeleted: expectation.catalogue !== null, trashDeleted: false };
    },
    captureProof: ((captureParams: { sessionKey: string; currentSessionId: string }) => {
      const snapshot =
        params.proofByGeneration?.get(
          `${captureParams.sessionKey}\u0000${captureParams.currentSessionId}`,
        ) ?? params.proofByKey.get(captureParams.sessionKey);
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
        completeHistoryAbsent: remainingPaths.length === 0 && snapshot.lineageStatus === "complete",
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
    rename,
    lstat,
    realpath,
    listDirectory: readdir,
    readTextFile: (filePath) => readFile(filePath, "utf8"),
    writeTextFile: (filePath, content) => writeFile(filePath, content, "utf8"),
  };
  return {
    corruptStore,
    dependencies,
    historyDrops,
    log,
    metadataDeletes,
    metadataExpectations,
    store,
  };
}

describe("passthrough permanent retention reaper", () => {
  it("accepts a proven blank catalogue identity for exact retention deletion", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    const databasePath = path.join(root, "easy.db");
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(databasePath);
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:blank-catalogue";
    const sessionId = "blank-catalogue-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(
      db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(key),
    ).toBeUndefined();
    expect(state.metadataDeletes).toEqual([]);
  });

  it("retires stale blank references while preserving an unproven transcript", async () => {
    const directory = createDirectoryTree();
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "easy.db");
    setChatCatalogDbPathForTests(databasePath);
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:blank-unproven";
    const sessionId = "blank-unproven-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
      lineageStatus: "ambiguous",
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(
      db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(key),
    ).toBeUndefined();
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("preserves a competing catalogue generation bound while proof is captured", async () => {
    const directory = createDirectoryTree();
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "easy.db");
    setChatCatalogDbPathForTests(databasePath);
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:blank-raced";
    const sessionId = "blank-raced-generation";
    const competingSessionId = "competing-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    state.dependencies.captureProof = ((captureParams: { sessionKey: string }) => {
      db.prepare("UPDATE session_index SET sessionId = ? WHERE sessionKey = ?").run(
        competingSessionId,
        captureParams.sessionKey,
      );
      return snapshot;
    }) as PassthroughReaperDependencies["captureProof"];
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(key)).toEqual(
      { sessionId: competingSessionId },
    );
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("removes the session's turn-number latch with it (#784)", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:openai:latch";
    const other = "agent:passthrough:openai:other-latch";
    const sessionId = "latch-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const latch = db.prepare(
      "INSERT INTO session_turn_state (sessionKey, nextTurnNo, updatedAt) VALUES (?, 4, ?)",
    );
    latch.run(key, updatedAt);
    latch.run(other, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(
      db.prepare("SELECT 1 FROM session_turn_state WHERE sessionKey = ?").get(key),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT nextTurnNo FROM session_turn_state WHERE sessionKey = ?").get(other),
    ).toEqual({ nextTurnNo: 4 });
  });

  it("removes a blank catalogue row when transcript absence is proven", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:blank-current-absent";
    const sessionId = "blank-current-absent-generation";
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" })],
      ]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
    expect(state.store.has(key)).toBe(false);
  });

  it("removes a stale nonblank catalogue mismatch as an obsolete projection", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:nonblank-mismatch";
    const runtimeSessionId = "runtime-generation";
    const catalogueSessionId = "obsolete-catalogue-generation";
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    ).run(key, catalogueSessionId, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId: runtimeSessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: runtimeSessionId,
            lineageStatus: "current_absent",
          }),
        ],
      ]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
  });

  it("preserves an old runtime row when its passthrough catalogue was refreshed", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:fresh-catalogue";
    const sessionId = "fresh-catalogue-generation";
    const updatedAt = new Date(LIVE_AT).toISOString();
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, 'passthrough', ?, ?)`,
      )
      .run(key, sessionId, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" })],
      ]),
    });
    const { captureMetadataIdentity: _useDefaultIdentityGuard, ...overrides } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 0, deferred: 0 });
    expect(state.store.has(key)).toBe(true);
    expect(
      getChatCatalogDb().prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key),
    ).toBeDefined();
  });

  it("removes a blank runtime marker without touching its unbound file", async () => {
    const directory = createDirectoryTree();
    const unboundFile = transcript(path.join(directory, "unbound.jsonl"), "unknown-generation");
    const key = "agent:passthrough:blank-runtime";
    const state = harness({
      directory,
      storeRows: [[key, { sessionId: "", updatedAt: EXPIRED_AT, sessionFile: unboundFile }]],
      proofByKey: new Map(),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(unboundFile)).toBe(true);
  });

  it("preserves a recently modified passthrough transcript and every reference", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:fresh-transcript";
    const sessionId = "fresh-transcript-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [
              { sessionId, variants: [{ path: live, kind: "live", mtimeMs: LIVE_AT }] },
            ],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 0, deferred: 0 });
    expect(state.store.has(key)).toBe(true);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("preserves every reference when a mismatched catalogue generation has a fresh transcript", async () => {
    const directory = createDirectoryTree();
    const runtimeId = "mismatch-runtime-generation";
    const catalogueId = "mismatch-catalogue-generation";
    const key = "agent:passthrough:mismatch-fresh-catalogue-file";
    const runtimeFile = transcript(path.join(directory, `${runtimeId}.jsonl`), runtimeId);
    const catalogueFile = transcript(path.join(directory, `${catalogueId}.jsonl`), catalogueId);
    const runtimeProof = proof({
      key,
      currentId: runtimeId,
      generations: [{ sessionId: runtimeId, variants: [{ path: runtimeFile, kind: "live" }] }],
    });
    const catalogueProof = proof({
      key,
      currentId: catalogueId,
      generations: [
        {
          sessionId: catalogueId,
          variants: [{ path: catalogueFile, kind: "live", mtimeMs: LIVE_AT }],
        },
      ],
    });
    const state = harness({
      directory,
      storeRows: [[key, { sessionId: runtimeId, updatedAt: EXPIRED_AT, sessionFile: runtimeFile }]],
      catalogueRows: [
        {
          sessionKey: key,
          sessionId: catalogueId,
          agentId: "passthrough",
          updatedAt: new Date(EXPIRED_AT).toISOString(),
        },
      ],
      proofByKey: new Map([[key, runtimeProof]]),
      proofByGeneration: new Map([
        [`${key}\u0000${runtimeId}`, runtimeProof],
        [`${key}\u0000${catalogueId}`, catalogueProof],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 0 });
    expect(state.store.has(key)).toBe(true);
    expect(existsSync(runtimeFile)).toBe(true);
    expect(existsSync(catalogueFile)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("preserves a catalogue-only file when ownership changes before capture", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:catalogue-owner-race";
    const sessionId = "catalogue-owner-race-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
    });
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    ).run(key, sessionId, updatedAt, updatedAt);
    const state = harness({ directory, proofByKey: new Map([[key, snapshot]]) });
    state.dependencies.listExpiredCatalogueRows = function* () {
      db.prepare("UPDATE session_index SET agentId = 'main' WHERE sessionKey = ?").run(key);
      yield { sessionKey: key, sessionId, agentId: "passthrough", updatedAt };
    };
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 0, deferred: 0 });
    expect(existsSync(live)).toBe(true);
    expect(db.prepare("SELECT agentId FROM session_index WHERE sessionKey = ?").get(key)).toEqual({
      agentId: "main",
    });
  });

  it("retires references without deleting a transcript under another passthrough root", async () => {
    const directory = createDirectoryTree();
    const otherDirectory = createDirectoryTree();
    const key = "agent:passthrough:other-root";
    const sessionId = "other-root-generation";
    const otherFile = transcript(path.join(otherDirectory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: otherFile }]],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            generations: [{ sessionId, variants: [{ path: otherFile, kind: "live" }] }],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(otherFile)).toBe(true);
  });

  it("preserves a transcript rewritten after proof capture", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:file-refresh-race";
    const sessionId = "file-refresh-race-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (...args) => {
      const result = deleteMetadataExact(...args);
      utimesSync(live, LIVE_AT / 1_000, LIVE_AT / 1_000);
      return result;
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it("preserves a runtime generation recreated before transcript quarantine", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:runtime-recreated";
    const sessionId = "runtime-recreated-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (...args) => {
      const result = deleteMetadataExact(...args);
      state.store.set(key, { sessionId, updatedAt: LIVE_AT, sessionFile: live });
      return result;
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.get(key)?.updatedAt).toBe(LIVE_AT);
    expect(existsSync(live)).toBe(true);
  });

  it("does not recreate a stale runtime row when catalogue identity races", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:metadata-race";
    const sessionId = "metadata-race-generation";
    const competingSessionId = "metadata-race-competing-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const deleteStoreEntry = state.dependencies.deleteStoreEntry;
    state.dependencies.deleteStoreEntry = async (...args) => {
      const result = await deleteStoreEntry(...args);
      if (result === "deleted") {
        db.prepare("UPDATE session_index SET sessionId = ? WHERE sessionKey = ?").run(
          competingSessionId,
          key,
        );
      }
      return result;
    };
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(key)).toEqual(
      { sessionId: competingSessionId },
    );
  });

  it("preserves a same-generation catalogue refresh during exact cleanup", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:catalogue-refresh-race";
    const sessionId = "catalogue-refresh-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const snapshot = proof({
      key,
      currentId: sessionId,
      generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    ).run(key, sessionId, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const deleteStoreEntry = state.dependencies.deleteStoreEntry;
    state.dependencies.deleteStoreEntry = async (...args) => {
      const result = await deleteStoreEntry(...args);
      if (result === "deleted") {
        db.prepare("UPDATE session_index SET updatedAt = ? WHERE sessionKey = ?").run(
          new Date(LIVE_AT).toISOString(),
          key,
        );
      }
      return result;
    };
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(
      db.prepare("SELECT sessionId, updatedAt FROM session_index WHERE sessionKey = ?").get(key),
    ).toEqual({ sessionId, updatedAt: new Date(LIVE_AT).toISOString() });
  });

  it("preserves a runtime row refreshed before the atomic delete", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:runtime-refresh-race";
    const sessionId = "runtime-refresh-race-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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
    state.dependencies.deleteStoreEntry = async (_storePath, sessionKey) => {
      state.store.set(sessionKey, { sessionId, updatedAt: LIVE_AT, sessionFile: live });
      return "conflict";
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 0, deferred: 0 });
    expect(state.store.get(key)?.updatedAt).toBe(LIVE_AT);
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("terminally removes a stale catalogue-only blank row", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:catalogue-only-blank";
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', ?, ?)`,
    ).run(key, updatedAt, updatedAt);
    const state = harness({
      directory,
      catalogueRows: [
        {
          sessionKey: key,
          sessionId: "",
          agentId: "passthrough",
          updatedAt: new Date(EXPIRED_AT).toISOString(),
        },
      ],
      proofByKey: new Map(),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
    expect(state.metadataDeletes).toEqual([]);
  });

  it("terminally removes a stale catalogue row with malformed deletedAt", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:malformed-catalogue-deleted-at";
    const sessionId = "malformed-catalogue-deleted-at-generation";
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'passthrough', ?, ?, 'not-a-date')`,
    ).run(key, sessionId, updatedAt, updatedAt);
    const state = harness({ directory, proofByKey: new Map() });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
  });

  it("terminally removes a stale catalogue row with parseable non-ISO deletedAt", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:non-iso-catalogue-deleted-at";
    const sessionId = "non-iso-catalogue-deleted-at-generation";
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'passthrough', ?, ?, 'July 1, 2026 00:00:00 GMT')`,
    ).run(key, sessionId, updatedAt, updatedAt);
    const state = harness({ directory, proofByKey: new Map() });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
  });

  it("terminally removes a catalogue row with parseable non-ISO updatedAt", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:non-iso-catalogue-updated-at";
    const sessionId = "non-iso-catalogue-updated-at-generation";
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', 'July 1, 2026 00:00:00 GMT', 'July 1, 2026 00:00:00 GMT')`,
    ).run(key, sessionId);
    const state = harness({ directory, proofByKey: new Map() });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
  });

  it("terminally removes a passthrough catalogue row with malformed updatedAt", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:malformed-catalogue-updated-at";
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, '', 'passthrough', 'not-a-date', 'not-a-date')`,
    ).run(key);
    const state = harness({ directory, proofByKey: new Map() });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
  });

  it("bounds a large expired backlog to 500 candidates per sweep", async () => {
    const directory = createDirectoryTree();
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const proofs = new Map<string, ChatTrashProofSnapshotV1>();
    for (let index = 0; index < 501; index += 1) {
      const key = `agent:passthrough:bounded-${String(index).padStart(3, "0")}`;
      const sessionId = `bounded-generation-${index}`;
      storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT }]);
      proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
    }
    const state = harness({ directory, storeRows, proofByKey: proofs });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      scannedStoreRows: 500,
      expiredCandidates: 500,
      removed: 500,
      deferred: 0,
    });
    expect(state.store.size).toBe(1);
  });

  it("advances the Store cursor past a corrupt serialized row inside a full page", async () => {
    const directory = createDirectoryTree();
    const corruptKey = "agent:passthrough:corrupt-page-000";
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const proofs = new Map<string, ChatTrashProofSnapshotV1>([
      [corruptKey, proof({ key: corruptKey, currentId: "", lineageStatus: "current_absent" })],
    ]);
    for (let index = 1; index <= 500; index += 1) {
      const key = `agent:passthrough:corrupt-page-${String(index).padStart(3, "0")}`;
      const sessionId = `corrupt-page-generation-${index}`;
      storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT }]);
      proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
    }
    const state = harness({
      directory,
      storeRows,
      corruptStoreRows: [[corruptKey, { updatedAt: EXPIRED_AT, identity: "corrupt-v1" }]],
      proofByKey: proofs,
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      scannedStoreRows: 500,
      expiredCandidates: 500,
      removed: 500,
      deferred: 0,
    });
    expect(state.corruptStore.has(corruptKey)).toBe(false);
    expect(state.store.size).toBe(1);
  });

  it("terminally retires a stale corrupt passthrough row without touching an unproven file", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:corrupt-terminal";
    const sessionId = "corrupt-terminal-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      corruptStoreRows: [[key, { updatedAt: EXPIRED_AT, identity: "corrupt-terminal-v1" }]],
      catalogueRows: [
        {
          sessionKey: key,
          sessionId,
          agentId: "passthrough",
          updatedAt: new Date(EXPIRED_AT).toISOString(),
        },
      ],
      proofByKey: new Map([
        [
          key,
          proof({
            key,
            currentId: sessionId,
            lineageStatus: "ambiguous",
            generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
          }),
        ],
      ]),
    });

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(state.corruptStore.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(state.historyDrops).toEqual([]);
  });

  it("preserves catalogue metadata and files when the strict Store read is unavailable", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:strict-read-unavailable";
    const sessionId = "strict-read-unavailable-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      catalogueRows: [
        {
          sessionKey: key,
          sessionId,
          agentId: "passthrough",
          updatedAt: new Date(EXPIRED_AT).toISOString(),
        },
      ],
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
    state.dependencies.readStoreEntry = () => ({ state: "unavailable" });

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("rotates past a blocked oldest batch and reserves work for catalogue-only rows", async () => {
    const directory = createDirectoryTree();
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const catalogueRows: Array<{
      sessionKey: string;
      sessionId: string;
      agentId: string;
      updatedAt: string;
    }> = [];
    const proofs = new Map<string, ChatTrashProofSnapshotV1>();
    for (let index = 0; index < 501; index += 1) {
      const key = `agent:passthrough:blocked-${String(index).padStart(3, "0")}`;
      const sessionId = `blocked-generation-${index}`;
      storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT }]);
      proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
    }
    for (let index = 0; index < 10; index += 1) {
      const key = `agent:passthrough:catalogue-fair-${index}`;
      const sessionId = `catalogue-fair-generation-${index}`;
      catalogueRows.push({
        sessionKey: key,
        sessionId,
        agentId: "passthrough",
        updatedAt: new Date(EXPIRED_AT).toISOString(),
      });
      proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
    }
    const state = harness({ directory, storeRows, catalogueRows, proofByKey: proofs });
    const attemptedStoreKeys: string[] = [];
    state.dependencies.deleteStoreEntry = async (_storePath, sessionKey) => {
      attemptedStoreKeys.push(sessionKey);
      return "conflict";
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstAttemptCount = attemptedStoreKeys.length;
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ expiredCandidates: 500, removed: 10 });
    expect(second.expiredCandidates).toBeGreaterThan(0);
    expect(second.expiredCandidates).toBeLessThanOrEqual(500);
    expect(state.metadataDeletes.filter(([key]) => key.includes("catalogue-fair"))).toHaveLength(
      10,
    );
    expect(attemptedStoreKeys.slice(firstAttemptCount)).toContain("agent:passthrough:blocked-500");
    expect(state.store.has("agent:passthrough:blocked-500")).toBe(true);
    expect(state.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("scan failed"));
  });

  it("fills the bounded batch when Store and catalogue pages overlap", async () => {
    const directory = createDirectoryTree();
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const catalogueRows: Array<{
      sessionKey: string;
      sessionId: string;
      agentId: string;
      updatedAt: string;
    }> = [];
    const proofs = new Map<string, ChatTrashProofSnapshotV1>();
    for (let index = 0; index < 600; index += 1) {
      const key = `agent:passthrough:overlap-${String(index).padStart(3, "0")}`;
      const sessionId = `overlap-generation-${index}`;
      storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT }]);
      catalogueRows.push({
        sessionKey: key,
        sessionId,
        agentId: "passthrough",
        updatedAt: new Date(EXPIRED_AT).toISOString(),
      });
      proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
    }
    const state = harness({ directory, storeRows, catalogueRows, proofByKey: proofs });
    state.dependencies.deleteStoreEntry = async () => "conflict";

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 500, removed: 0, deferred: 0 });
  });

  it("removes live, deleted and reset variants, then drops every paging generation", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:expired";
    const currentId = "current-generation";
    const resetId = "reset-generation";
    const live = transcript(path.join(directory, `${currentId}.jsonl`), currentId);
    const deleted = transcript(path.join(directory, `${currentId}.jsonl.deleted.1000`), currentId);
    const reset = transcript(path.join(directory, `${resetId}.jsonl.reset.900`), resetId);
    const unrelated = transcript(
      path.join(directory, "unrelated-orphan.jsonl"),
      "unrelated-orphan",
    );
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
      storeRows: [[key, { sessionId: currentId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map([[key, snapshot]]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect([live, deleted, reset].some(existsSync)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(state.historyDrops).toEqual([]);
    expect(state.metadataDeletes).toEqual([[key, currentId]]);

    state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    state.dependencies.now = () => NOW + 4 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(state.historyDrops).toEqual([[currentId, resetId]]);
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
    state.dependencies.deleteStoreEntry = async () => "deleted";

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 0, deferred: 1 });
    expect(existsSync(live)).toBe(true);
    expect(state.metadataDeletes).toEqual([]);
  });

  it("continues the sweep when post-delete store verification throws", async () => {
    const directory = createDirectoryTree();
    const firstKey = "agent:passthrough:post-delete-store-error";
    const firstSessionId = "post-delete-store-error-generation";
    const secondKey = "agent:passthrough:after-post-delete-store-error";
    const secondSessionId = "after-post-delete-store-error-generation";
    const state = harness({
      directory,
      storeRows: [
        [firstKey, { sessionId: firstSessionId, updatedAt: EXPIRED_AT }],
        [secondKey, { sessionId: secondSessionId, updatedAt: EXPIRED_AT }],
      ],
      proofByKey: new Map([
        [
          firstKey,
          proof({ key: firstKey, currentId: firstSessionId, lineageStatus: "current_absent" }),
        ],
        [
          secondKey,
          proof({ key: secondKey, currentId: secondSessionId, lineageStatus: "current_absent" }),
        ],
      ]),
    });
    const readStoreEntry = state.dependencies.readStoreEntry;
    let firstCandidateReads = 0;
    state.dependencies.readStoreEntry = (storePath, sessionKey) => {
      if (sessionKey === firstKey) {
        firstCandidateReads += 1;
        if (firstCandidateReads === 3) throw new Error("post-delete store read failed");
      }
      return readStoreEntry(storePath, sessionKey);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 2, removed: 2, deferred: 0 });
    expect(state.store.size).toBe(0);
    expect(state.metadataDeletes).toEqual(
      expect.arrayContaining([
        [firstKey, firstSessionId],
        [secondKey, secondSessionId],
      ]),
    );
    expect(state.historyDrops).toEqual([[secondSessionId]]);
    expect(state.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("post-delete identity verification failed"),
    );
  });

  it("continues the sweep when post-delete history-index cleanup throws", async () => {
    const directory = createDirectoryTree();
    const firstKey = "agent:passthrough:post-delete-history-error";
    const firstSessionId = "post-delete-history-error-generation";
    const secondKey = "agent:passthrough:after-post-delete-history-error";
    const secondSessionId = "after-post-delete-history-error-generation";
    const state = harness({
      directory,
      storeRows: [
        [firstKey, { sessionId: firstSessionId, updatedAt: EXPIRED_AT }],
        [secondKey, { sessionId: secondSessionId, updatedAt: EXPIRED_AT }],
      ],
      proofByKey: new Map([
        [
          firstKey,
          proof({ key: firstKey, currentId: firstSessionId, lineageStatus: "current_absent" }),
        ],
        [
          secondKey,
          proof({ key: secondKey, currentId: secondSessionId, lineageStatus: "current_absent" }),
        ],
      ]),
    });
    const dropHistoryIndexes = state.dependencies.dropHistoryIndexes;
    state.dependencies.dropHistoryIndexes = (snapshot) => {
      if (snapshot.currentSessionId === firstSessionId) {
        throw new Error("history index is busy");
      }
      return dropHistoryIndexes(snapshot);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 2, removed: 2, deferred: 0 });
    expect(state.store.size).toBe(0);
    expect(state.metadataDeletes).toEqual(
      expect.arrayContaining([
        [firstKey, firstSessionId],
        [secondKey, secondSessionId],
      ]),
    );
    expect(state.historyDrops).toEqual([[secondSessionId]]);
    expect(state.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("post-delete history-index cleanup failed"),
    );
  });

  it("terminally preserves a quarantine when delayed unlink is permanently denied", async () => {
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
    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(false);
    expect(readdirSync(directory).some((name) => name.endsWith(".quarantine"))).toBe(true);
    expect(readdirSync(directory).some((name) => name.endsWith(".quarantine.json"))).toBe(true);
    expect(state.metadataDeletes).toEqual([[key, sessionId]]);

    state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
    state.dependencies.unlink = async (filePath) => {
      if (filePath.endsWith(".quarantine")) {
        throw Object.assign(new Error("access denied"), { code: "EACCES" });
      }
      await unlink(filePath);
    };
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const namesAfterSecond = readdirSync(directory);

    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(namesAfterSecond.some((name) => name.endsWith(".quarantine"))).toBe(true);
    expect(namesAfterSecond.some((name) => name.endsWith(".quarantine.json"))).toBe(true);

    const third = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(third).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const namesAfterBound = readdirSync(directory);
    expect(namesAfterBound.some((name) => name.endsWith(".quarantine.json"))).toBe(false);
    expect(namesAfterBound.some((name) => name.endsWith(".preserved"))).toBe(true);

    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(readdirSync(directory).some((name) => name.endsWith(".quarantine.json"))).toBe(false);
  });

  it.each(["metadata", "quarantine_stat", "original_stat"] as const)(
    "terminally preserves a mature quarantine after bounded persistent %s failures",
    async (failureMode) => {
      const directory = createDirectoryTree();
      const key = `agent:passthrough:bounded-${failureMode}`;
      const sessionId = `bounded-${failureMode}-generation`;
      const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
      const state = harness({
        directory,
        storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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

      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      const quarantine = path.join(
        directory,
        readdirSync(directory).find((name) => name.endsWith(".quarantine"))!,
      );
      const manifest = `${quarantine}.json`;
      state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
      if (failureMode === "metadata") {
        state.dependencies.captureMetadataIdentity = () => {
          throw new Error("catalogue unavailable");
        };
      } else {
        const baseLstat = state.dependencies.lstat;
        state.dependencies.lstat = (filePath) => {
          if (
            (failureMode === "quarantine_stat" && filePath === quarantine) ||
            (failureMode === "original_stat" && filePath === live)
          ) {
            return Promise.reject(Object.assign(new Error("access denied"), { code: "EACCES" }));
          }
          return baseLstat(filePath);
        };
      }

      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(manifest)).toBe(true);
      await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(existsSync(quarantine)).toBe(true);
      expect(existsSync(manifest)).toBe(false);
      expect(readdirSync(directory).some((name) => name.endsWith(".preserved"))).toBe(true);
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(manifest)).toBe(false);
    },
  );

  it("waits through a stable grace window and resets it after an open writer appends", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:open-writer-grace";
    const sessionId = "open-writer-grace-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const descriptor = openSync(live, "a");
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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

    try {
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      const quarantine = path.join(
        directory,
        readdirSync(directory).find((name) => name.endsWith(".quarantine"))!,
      );
      const manifest = `${quarantine}.json`;
      expect(existsSync(quarantine)).toBe(true);
      expect(existsSync(manifest)).toBe(true);

      writeSync(descriptor, `${JSON.stringify({ type: "message", id: "late-append" })}\n`);
      state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(quarantine)).toBe(true);
      expect(JSON.parse(readFileSync(manifest, "utf8")).observedAtMs).toBe(
        NOW + 3 * 60 * 60 * 1000,
      );

      state.dependencies.now = () => NOW + 4 * 60 * 60 * 1000;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(quarantine)).toBe(true);

      closeSync(descriptor);
      state.dependencies.now = () => NOW + 6 * 60 * 60 * 1000;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(quarantine)).toBe(false);
      expect(existsSync(manifest)).toBe(false);
    } finally {
      try {
        closeSync(descriptor);
      } catch {
        // already closed after the append writer completed
      }
    }
  });

  it("restores a quarantined transcript and preserves history indexes after resurrection during grace", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:grace-resurrection";
    const sessionId = "grace-resurrection-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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

    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(existsSync(live)).toBe(false);
    expect(state.historyDrops).toEqual([]);

    state.store.set(key, { sessionId, updatedAt: LIVE_AT, sessionFile: live });
    state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(existsSync(live)).toBe(true);
    expect(readdirSync(directory).some((name) => name.endsWith(".quarantine.json"))).toBe(false);
    expect(state.historyDrops).toEqual([]);
  });

  it("terminally preserves a quarantine after repeated mature mutations", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:repeated-quarantine-mutation";
    const sessionId = "repeated-quarantine-mutation-generation";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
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

    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const quarantine = path.join(
      directory,
      readdirSync(directory).find((name) => name.endsWith(".quarantine"))!,
    );
    const manifest = `${quarantine}.json`;
    writeFileSync(quarantine, `${readFileSync(quarantine, "utf8")}first late append\n`);

    state.dependencies.now = () => NOW + 3 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(existsSync(manifest)).toBe(true);
    writeFileSync(quarantine, `${readFileSync(quarantine, "utf8")}second late append\n`);

    state.dependencies.now = () => NOW + 6 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const namesAfterRetirement = readdirSync(directory);
    expect(existsSync(quarantine)).toBe(true);
    expect(existsSync(manifest)).toBe(false);
    expect(namesAfterRetirement.some((name) => name.endsWith(".preserved"))).toBe(true);

    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(existsSync(manifest)).toBe(false);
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
    const malformedFile = transcript(
      path.join(directory, "main-generation.jsonl"),
      "main-generation",
    );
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
    state.dependencies.captureMetadataIdentity = () => {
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

  it("retires stale references without touching another agent's transcript", async () => {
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
            generations: [{ sessionId, variants: [{ path: mainFile, kind: "live" }] }],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(mainFile)).toBe(true);
    expect(state.metadataDeletes).toEqual([[key, sessionId]]);
  });

  it("never deletes a non-passthrough catalogue row at a passthrough-shaped key", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:foreign-catalogue-owner";
    const sessionId = "passthrough-runtime-generation";
    const foreignSessionId = "foreign-catalogue-generation";
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?)`,
    ).run(key, foreignSessionId, updatedAt, updatedAt);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([
        [key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" })],
      ]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(
      db.prepare("SELECT sessionId, agentId FROM session_index WHERE sessionKey = ?").get(key),
    ).toEqual({ sessionId: foreignSessionId, agentId: "main" });
  });

  it("blocks a malformed Trash parent outside the passthrough namespace", async () => {
    const directory = createDirectoryTree();
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "easy.db");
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
    ).run(key, "agent:main:parent", new Date(EXPIRED_AT).toISOString(), JSON.stringify(snapshot));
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
    const {
      captureMetadataIdentity: _useDefaultGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
    expect(
      db.prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").get(key),
    ).toBeDefined();
    expect(state.metadataDeletes).toEqual([]);
  });

  it("retires stale references without expanding or deleting a Trash subtree", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:trash-parent";
    const childKey = "agent:passthrough:trash-child";
    const sessionId = "trash-parent-generation";
    const childSessionId = "trash-child-generation";
    const snapshot = proof({ key, currentId: sessionId, lineageStatus: "current_absent" });
    const childSnapshot = proof({
      key: childKey,
      currentId: childSessionId,
      lineageStatus: "current_absent",
    });
    const db = getChatCatalogDb();
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    db.prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    ).run(key, sessionId, updatedAt, updatedAt);
    db.prepare(
      `INSERT INTO trash_index
         (entityType, entityKey, parentKey, parentRelation, projectId, title,
          deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, NULL, NULL, 'default', NULL, ?, 1, ?)`,
    ).run(key, updatedAt, JSON.stringify(snapshot));
    db.prepare(
      `INSERT INTO trash_index
         (entityType, entityKey, parentKey, parentRelation, projectId, title,
          deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, ?, 'parentSessionKey', 'default', NULL, ?, 1, ?)`,
    ).run(childKey, key, updatedAt, JSON.stringify(childSnapshot));
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(key)).toBe(false);
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
    expect(
      db
        .prepare("SELECT entityKey FROM trash_index WHERE entityKey IN (?, ?) ORDER BY entityKey")
        .all(key, childKey),
    ).toEqual([{ entityKey: childKey }, { entityKey: key }]);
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
    // Reports are derived from native compaction entries, so the record carries
    // no reportEntryId, and its covered range is nullable throughout: turn
    // numbers are absent unless the entry's own details carry them.
    const report: CompactionReportRecord = {
      sessionKey: key,
      operationId: "report-cleanup-operation",
      compactionEntryId: "report-cleanup-compaction",
      coveredRange: {
        firstEntryId: "report-cleanup-first",
        lastEntryId: "report-cleanup-last",
        firstTurnNo: null,
        lastTurnNo: null,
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
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(key)).toBeUndefined();
    expect(
      db.prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").get(key),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM compaction_reports WHERE sessionKey = ?").get(key),
    ).toEqual({ count: 1 });
    expect(
      db
        .prepare(
          `SELECT reportState, reportPruneSessionId, reportPruneThroughRowId
           FROM session_locator_state WHERE sessionKey = ?`,
        )
        .get(key),
    ).toEqual({
      reportState: "pruning",
      reportPruneSessionId: sessionId,
      reportPruneThroughRowId: cutoff.rowId,
    });
  });

  it("terminally removes stale Trash with parseable non-ISO deletedAt", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const key = "agent:passthrough:non-iso-trash-deleted-at";
    const sessionId = "non-iso-trash-deleted-at-generation";
    const snapshot = proof({ key, currentId: sessionId, lineageStatus: "current_absent" });
    const db = getChatCatalogDb();
    db.prepare(
      `INSERT INTO trash_index
         (entityType, entityKey, projectId, title, deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, 'default', NULL, 'July 1, 2026 00:00:00 GMT', 1, ?)`,
    ).run(key, JSON.stringify(snapshot));
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT }]],
      proofByKey: new Map([[key, snapshot]]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(first).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(second).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    expect(
      db.prepare("SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?").get(key),
    ).toBeUndefined();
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
            generations: [{ sessionId: "old-id", variants: [{ path: oldFile, kind: "deleted" }] }],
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

/**
 * The mint and the reaper must agree on how a path is spelled.
 *
 * The reaper realpaths the store directory and refuses any variant whose
 * realpath differs from the path recorded in the proof. A lexically minted proof
 * would make that comparison permanently unequal on an install whose state
 * directory is reached through a compatibility symlink (`~/.openclaw -> .easy`):
 * honest paths, no attacker, and passthrough reaping stopping with nothing
 * logged anywhere. It holds because `resolvePathWithinSessionsDir` realpaths the
 * sessions directory before joining the filename -- incidental, one helper away,
 * and until now guarded by nothing. These drive the REAL minter, so they pin the
 * join rather than either half.
 */
describe("passthrough reaping through a symlinked state directory", () => {
  // The real minter resolves further transcript candidates from the state dir
  // and the config home. Unstubbed, it would scan this developer's own.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function createSymlinkedStoreDirectory(): { real: string; spelled: string } {
    // Realpathed: on a host whose temp directory is itself a symlink the fixture
    // would otherwise prove the platform rather than the code.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "easy-passthrough-symlinked-")));
    temporaryDirectories.push(root);
    const home = path.join(root, "home");
    const realState = path.join(home, ".easy");
    const real = path.join(realState, "agents", "passthrough", "sessions");
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, ".keep"), "");
    // Relative, exactly as the compatibility link on a re-homed install is written.
    symlinkSync(".easy", path.join(home, ".openclaw"));
    for (const name of ["EASY_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    vi.stubEnv("EASY_STATE_DIR", path.join(home, ".openclaw"));
    return { real, spelled: path.join(home, ".openclaw", "agents", "passthrough", "sessions") };
  }

  const SYMLINKED_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  it.runIf(process.platform !== "win32")(
    "reaps a trashed transcript whose store path is spelled through the symlink",
    async () => {
      const directories = createSymlinkedStoreDirectory();
      const key = "agent:passthrough:symlinked-state";
      const live = transcript(path.join(directories.real, `${SYMLINKED_ID}.jsonl`), SYMLINKED_ID);
      const spelledFile = path.join(directories.spelled, `${SYMLINKED_ID}.jsonl`);
      const state = harness({
        directory: directories.spelled,
        storeRows: [[key, { sessionId: SYMLINKED_ID, updatedAt: EXPIRED_AT, sessionFile: spelledFile }]],
        proofByKey: new Map(),
      });
      // The real minter, driven by the reaper's own storePath.
      state.dependencies.captureProof = captureChatTrashProof;

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
      expect(state.store.has(key)).toBe(false);
      expect(existsSync(live)).toBe(false);
      expect(state.metadataDeletes).toEqual([[key, SYMLINKED_ID]]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "reaps the same transcript with nothing symlinked (control)",
    async () => {
      const directories = createSymlinkedStoreDirectory();
      const key = "agent:passthrough:unsymlinked-state";
      const live = transcript(path.join(directories.real, `${SYMLINKED_ID}.jsonl`), SYMLINKED_ID);
      const state = harness({
        directory: directories.real,
        storeRows: [[key, { sessionId: SYMLINKED_ID, updatedAt: EXPIRED_AT, sessionFile: live }]],
        proofByKey: new Map(),
      });
      state.dependencies.captureProof = captureChatTrashProof;

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
      expect(existsSync(live)).toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "refuses a transcript whose directory is swapped for a symlink after the mint",
    async () => {
      // The guard the mint-time canonicalisation must not weaken: a component of
      // the CANONICAL chain replaced after the proof was taken still makes
      // realpath disagree with the recorded path, and the file is left alone.
      const directories = createSymlinkedStoreDirectory();
      const key = "agent:passthrough:post-mint-swap";
      const live = transcript(path.join(directories.real, `${SYMLINKED_ID}.jsonl`), SYMLINKED_ID);
      const decoy = path.join(path.dirname(path.dirname(directories.real)), "decoy");
      mkdirSync(decoy, { recursive: true });
      const state = harness({
        directory: directories.spelled,
        storeRows: [[key, { sessionId: SYMLINKED_ID, updatedAt: EXPIRED_AT, sessionFile: live }]],
        proofByKey: new Map(),
      });
      const mint = captureChatTrashProof;
      state.dependencies.captureProof = ((params: Parameters<typeof captureChatTrashProof>[0]) => {
        const snapshot = mint(params);
        // Between the proof and the sweep: `sessions` becomes a symlink.
        renameSync(directories.real, path.join(decoy, "sessions"));
        symlinkSync(path.join(decoy, "sessions"), directories.real);
        return snapshot;
      }) as typeof captureChatTrashProof;

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(result).toMatchObject({ expiredCandidates: 1, deferred: 0 });
      expect(existsSync(path.join(decoy, "sessions", `${SYMLINKED_ID}.jsonl`))).toBe(true);
    },
  );
});

/**
 * The operator's own passthrough chats are exempt from retention.
 *
 * The passthrough agent is one agent with many callers. Fold's file summaries
 * (`agent:passthrough:openai:*`), the chat auto-titler, the provider probes and
 * the flowdown lint are infrastructure and expire on schedule. A chat the
 * operator started from the chat UI in passthrough mode is a chat, and deleting
 * it permanently after three days is data loss; the operator ruled on 2026-09-04
 * that those stay. The scope segment of the session key is what separates them.
 *
 * Each case runs BOTH arms against fixtures identical in every respect but the
 * scope, so a surviving row cannot be surviving because the fixture was never
 * reapable: the internal arm going is the control.
 */
describe("operator passthrough chats are exempt from retention", () => {
  const OPERATOR_KEY = "agent:passthrough:aa:614f32bc-40aa-48d3-8e45-c5082352b5d0";
  const INTERNAL_KEY = "agent:passthrough:openai:fold-summary";

  it("spares the aa scope in the store scan and removes the internal twin", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const operatorId = "operator-generation";
    const internalId = "internal-generation";
    const operatorFile = transcript(path.join(directory, `${operatorId}.jsonl`), operatorId);
    const internalFile = transcript(path.join(directory, `${internalId}.jsonl`), internalId);
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    for (const [key, sessionId] of [
      [OPERATOR_KEY, operatorId],
      [INTERNAL_KEY, internalId],
    ] as const) {
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, 'passthrough', ?, ?)`,
      ).run(key, sessionId, updatedAt, updatedAt);
    }
    const state = harness({
      directory,
      storeRows: [
        [OPERATOR_KEY, { sessionId: operatorId, updatedAt: EXPIRED_AT, sessionFile: operatorFile }],
        [INTERNAL_KEY, { sessionId: internalId, updatedAt: EXPIRED_AT, sessionFile: internalFile }],
      ],
      proofByKey: new Map([
        [
          OPERATOR_KEY,
          proof({
            key: OPERATOR_KEY,
            currentId: operatorId,
            generations: [{ sessionId: operatorId, variants: [{ path: operatorFile, kind: "live" }] }],
          }),
        ],
        [
          INTERNAL_KEY,
          proof({
            key: INTERNAL_KEY,
            currentId: internalId,
            generations: [{ sessionId: internalId, variants: [{ path: internalFile, kind: "live" }] }],
          }),
        ],
      ]),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    // Control: the internal twin is gone from all three surfaces, so both
    // fixtures were genuinely past the cutoff and genuinely proven deletable.
    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.store.has(INTERNAL_KEY)).toBe(false);
    expect(existsSync(internalFile)).toBe(false);
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(INTERNAL_KEY)).toBeUndefined();

    // Subject: the operator's chat is untouched on all three.
    expect(state.store.get(OPERATOR_KEY)).toMatchObject({ sessionId: operatorId });
    expect(existsSync(operatorFile)).toBe(true);
    expect(
      db.prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(OPERATOR_KEY),
    ).toMatchObject({ sessionId: operatorId });
  });

  it("spares the aa scope in the catalogue scan and removes the internal twin", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "easy.db"));
    chatCatalogOverrideActive = true;
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const db = getChatCatalogDb();
    for (const key of [OPERATOR_KEY, INTERNAL_KEY]) {
      db.prepare(
        `INSERT INTO session_index
           (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, '', 'passthrough', ?, ?)`,
      ).run(key, updatedAt, updatedAt);
    }
    const state = harness({
      directory,
      catalogueRows: [
        { sessionKey: OPERATOR_KEY, sessionId: "", agentId: "passthrough", updatedAt },
        { sessionKey: INTERNAL_KEY, sessionId: "", agentId: "passthrough", updatedAt },
      ],
      proofByKey: new Map(),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(INTERNAL_KEY)).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?").get(OPERATOR_KEY)).toBeDefined();
  });

  it("spares the aa scope among corrupt store rows and retires the internal twin", async () => {
    const directory = createDirectoryTree();
    const operatorId = "corrupt-operator-generation";
    const internalId = "corrupt-internal-generation";
    const operatorFile = transcript(path.join(directory, `${operatorId}.jsonl`), operatorId);
    const internalFile = transcript(path.join(directory, `${internalId}.jsonl`), internalId);
    const updatedAt = new Date(EXPIRED_AT).toISOString();
    const state = harness({
      directory,
      corruptStoreRows: [
        [OPERATOR_KEY, { updatedAt: EXPIRED_AT, identity: "corrupt-operator-v1" }],
        [INTERNAL_KEY, { updatedAt: EXPIRED_AT, identity: "corrupt-internal-v1" }],
      ],
      catalogueRows: [
        { sessionKey: OPERATOR_KEY, sessionId: operatorId, agentId: "passthrough", updatedAt },
        { sessionKey: INTERNAL_KEY, sessionId: internalId, agentId: "passthrough", updatedAt },
      ],
      proofByKey: new Map([
        [
          OPERATOR_KEY,
          proof({
            key: OPERATOR_KEY,
            currentId: operatorId,
            lineageStatus: "ambiguous",
            generations: [{ sessionId: operatorId, variants: [{ path: operatorFile, kind: "live" }] }],
          }),
        ],
        [
          INTERNAL_KEY,
          proof({
            key: INTERNAL_KEY,
            currentId: internalId,
            lineageStatus: "ambiguous",
            generations: [{ sessionId: internalId, variants: [{ path: internalFile, kind: "live" }] }],
          }),
        ],
      ]),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(state.corruptStore.has(INTERNAL_KEY)).toBe(false);
    expect(state.corruptStore.has(OPERATOR_KEY)).toBe(true);
    expect(state.metadataDeletes.map(([key]) => key)).toEqual([INTERNAL_KEY]);
    expect(existsSync(operatorFile)).toBe(true);
  });
});
