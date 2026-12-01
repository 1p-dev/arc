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
import fs from "node:fs";
import { lstat, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeChatCatalogDbForTests,
  getChatCatalogDb,
  setChatCatalogDbPathForTests,
  type ChatTrashProofSnapshotV1,
} from "player-one/plugin-sdk/chat-catalog";

import {
  PASSTHROUGH_CATALOGUE_QUERIES,
  PASSTHROUGH_LEFTOVER_QUERIES,
  PASSTHROUGH_REAPER_BOUNDS,
  passthroughRetentionMs,
  reapPassthroughSessionsOnce,
  type PassthroughReaperDependencies,
} from "../../runtime/src/sessions/passthrough-reaper.js";
import { SessionStore } from "../../runtime/src/config/sessions.js";
import {
  closeSessionsDb,
  dbSetTitle,
  setSessionsDbPathForTests,
} from "../../runtime/src/config/sessions/sessions-db.js";
import { sessionIndexSetArchivedMany, sessionIndexSetPinned } from "../../runtime/src/chat-catalog/session-index.js";
import {
  captureChatTrashProof,
  prepareChatTrashAbsenceCheck,
  prepareChatTrashProofCapture,
  verifyCapturedChatTrashGenerationsAbsent,
} from "../../runtime/src/gateway/chat-trash-proof.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { requireNodeSqlite } from "../../runtime/src/infra/node-sqlite.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../../runtime/src/sessions/transcript-records.js";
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
  const root = mkdtempSync(path.join(tmpdir(), "player-one-passthrough-reaper-"));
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

type LeftoverSweepSlot = "openDirectory" | "findGenerationReferences" | "scanGenerationReferences";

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
  // The leftover sweep's slots are left to the defaults unless a test sets them.
  const dependencies: Omit<PassthroughReaperDependencies, LeftoverSweepSlot> &
    Partial<Pick<PassthroughReaperDependencies, LeftoverSweepSlot>> = {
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
    // The fake above hands back every row, fresh ones included, so there is
    // nothing past the cutoff left for this page to find.
    listCatalogueRowsPastCutoff: () => [],
    captureMetadataIdentity: (sessionKey) => {
      if (deletedMetadata.has(sessionKey)) {
        return { catalogue: null, trash: null, childCount: 0, personInvolved: false };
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
        personInvolved: false,
      };
    },
    deleteMetadataExact: (sessionKey, expectation) => {
      metadataDeletes.push([sessionKey, expectation.catalogue?.sessionId ?? ""]);
      metadataExpectations.push(expectation);
      deletedMetadata.add(sessionKey);
      return { catalogueDeleted: expectation.catalogue !== null, trashDeleted: false };
    },
    // The fake captureProof below reads no directory, so there is nothing to
    // list first. A test that drives the real minter drives this one with it.
    prepareProofCapture: async () => {},
    // The fake verifyAbsence below reads no directory either.
    prepareAbsenceCheck: () => prepareChatTrashAbsenceCheck([]),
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
    const databasePath = path.join(root, "1p.db");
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
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "1p.db");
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
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "1p.db");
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
      listCatalogueRowsPastCutoff: _useDefaultPastCutoffPage,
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
      listCatalogueRowsPastCutoff: _useDefaultPastCutoffPage,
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
      listCatalogueRowsPastCutoff: _useDefaultPastCutoffPage,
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
      listCatalogueRowsPastCutoff: _useDefaultPastCutoffPage,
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

  it("bounds each batch to 500 candidates and carries the run on to the end of the backlog", async () => {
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
    const storeSizeAtPages: number[] = [];
    const listStoreRows = state.dependencies.listStoreRows;
    state.dependencies.listStoreRows = (...args) => {
      storeSizeAtPages.push(state.store.size);
      return listStoreRows(...args);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      scannedStoreRows: 501,
      expiredCandidates: 501,
      removed: 501,
      deferred: 0,
      batches: 2,
      stopReason: "backlog_empty",
    });
    // Two pages make the first batch of 500; the second batch finds the last row.
    expect(storeSizeAtPages).toEqual([501, 501, 1]);
    expect(state.store.size).toBe(0);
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
    const rowsAtPages: number[] = [];
    const listStoreRows = state.dependencies.listStoreRows;
    state.dependencies.listStoreRows = (...args) => {
      rowsAtPages.push(state.store.size + state.corruptStore.size);
      return listStoreRows(...args);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      scannedStoreRows: 501,
      expiredCandidates: 501,
      removed: 501,
      deferred: 0,
      batches: 2,
    });
    // The corrupt row is one of the first batch's 500, not a row the cursor stalls on.
    expect(rowsAtPages).toEqual([501, 501, 1]);
    expect(state.corruptStore.has(corruptKey)).toBe(false);
    expect(state.store.size).toBe(0);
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
    // Neither run could read the catalogue's rows through, and each says so.
    expect([first.stopReason, second.stopReason]).toEqual(["source_failed", "source_failed"]);
    expect(state.log.info).toHaveBeenCalledTimes(2);
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        "candidates=0 removed=0 drainedQuarantines=0 undrainedQuarantines=0 deferred=0 stopped=source_failed",
      ),
    );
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
    let storeAttemptsAtFirstCatalogueDelete: number | null = null;
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (...args) => {
      storeAttemptsAtFirstCatalogueDelete ??= attemptedStoreKeys.length;
      return deleteMetadataExact(...args);
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstAttempts = attemptedStoreKeys.slice();
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // One run: a first batch of 250 Store rows, the 10 catalogue rows and 240
    // more, then a second batch that moves past the blocked rows to the last.
    // The batch takes the two sources' candidates in turn, so the first
    // catalogue row is the second candidate it processes.
    expect(first).toMatchObject({ expiredCandidates: 511, removed: 10, batches: 2 });
    expect(storeAttemptsAtFirstCatalogueDelete).toBe(1);
    expect(state.metadataDeletes.filter(([key]) => key.includes("catalogue-fair"))).toHaveLength(
      10,
    );
    expect(firstAttempts).toHaveLength(501);
    expect(new Set(firstAttempts).size).toBe(501);
    expect(firstAttempts).toContain("agent:passthrough:blocked-500");
    // The next run tries the blocked rows again from the oldest.
    expect(second).toMatchObject({ expiredCandidates: 501, removed: 0 });
    expect(attemptedStoreKeys.slice(firstAttempts.length)[0]).toBe("agent:passthrough:blocked-000");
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
    let attempts = 0;
    state.dependencies.deleteStoreEntry = async () => {
      attempts += 1;
      return "conflict";
    };
    const attemptsAtPages: Array<[number, number]> = [];
    const listStoreRows = state.dependencies.listStoreRows;
    state.dependencies.listStoreRows = (storePath, offset, limit) => {
      attemptsAtPages.push([offset, attempts]);
      return listStoreRows(storePath, offset, limit);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 600, removed: 0, deferred: 0, batches: 2 });
    // The overlapping catalogue page adds nothing, and the Store fills the first batch to 500.
    expect(attemptsAtPages).toEqual([
      [0, 0],
      [250, 0],
      [500, 500],
    ]);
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

    // One failure counts per hour, so the bound is three failing runs an hour apart.
    state.dependencies.now = () => NOW + 4 * 60 * 60 * 1000;
    const third = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(third).toMatchObject({ expiredCandidates: 0, removed: 0, deferred: 0 });
    state.dependencies.now = () => NOW + 5 * 60 * 60 * 1000;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const namesAfterBound = readdirSync(directory);
    expect(namesAfterBound.some((name) => name.endsWith(".quarantine.json"))).toBe(false);
    expect(namesAfterBound.some((name) => name.endsWith(".preserved"))).toBe(true);

    state.dependencies.now = () => NOW + 6 * 60 * 60 * 1000;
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

      // One failure counts per hour, so the bound is three failing runs an hour apart.
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      state.dependencies.now = () => NOW + 4 * 60 * 60 * 1000;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(existsSync(manifest)).toBe(true);
      state.dependencies.now = () => NOW + 5 * 60 * 60 * 1000;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(existsSync(quarantine)).toBe(true);
      expect(existsSync(manifest)).toBe(false);
      expect(readdirSync(directory).some((name) => name.endsWith(".preserved"))).toBe(true);
      state.dependencies.now = () => NOW + 6 * 60 * 60 * 1000;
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    const databasePath = path.join(path.dirname(path.dirname(path.dirname(directory))), "1p.db");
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
 * directory is reached through a symlink:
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
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-symlinked-")));
    temporaryDirectories.push(root);
    const home = path.join(root, "home");
    const realState = path.join(home, ".1p");
    const real = path.join(realState, "agents", "passthrough", "sessions");
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, ".keep"), "");
    // A relative link beside the real state directory.
    symlinkSync(".1p", path.join(home, "state-link"));
    for (const name of ["PLAYER_ONE_HOME", "HOME", "USERPROFILE"]) vi.stubEnv(name, home);
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, "state-link"));
    return { real, spelled: path.join(home, "state-link", "agents", "passthrough", "sessions") };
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
      // The real minter, driven by the reaper's own storePath, and the listing
      // the reaper does before it.
      state.dependencies.prepareProofCapture = prepareChatTrashProofCapture;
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
      state.dependencies.prepareProofCapture = prepareChatTrashProofCapture;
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
      state.dependencies.prepareProofCapture = prepareChatTrashProofCapture;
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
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

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function noMetadata() {
  return { catalogue: null, trash: null, childCount: 0 };
}

/** A quarantine manifest in the reaper's own format. */
function quarantineManifest(params: {
  directory: string;
  generationId: string;
  observedAtMs: number;
  observation?: { size: number; mtimeMs: number; dev: number; ino: number };
}): string {
  return JSON.stringify({
    version: 1,
    sessionKey: `agent:passthrough:openai:${params.generationId}`,
    generationId: params.generationId,
    originalPath: path.join(params.directory, `${params.generationId}.jsonl`),
    observedAtMs: params.observedAtMs,
    revalidations: 0,
    failures: 0,
    observation: params.observation ?? { size: 1, mtimeMs: EXPIRED_AT, dev: 1, ino: 1 },
  });
}

/**
 * One quarantine as an earlier run left it: the moved-aside transcript and its
 * manifest, or the manifest alone for a young one the drain only reads.
 */
function writeQuarantine(params: {
  directory: string;
  name: string;
  generationId: string;
  observedAtMs: number;
  withTranscript: boolean;
}): { manifestPath: string; quarantinePath: string } {
  const quarantinePath = path.join(params.directory, `.passthrough-reaper-${params.name}.quarantine`);
  const manifestPath = `${quarantinePath}.json`;
  let observation: { size: number; mtimeMs: number; dev: number; ino: number } | undefined;
  if (params.withTranscript) {
    transcript(quarantinePath, params.generationId);
    const stat = statSync(quarantinePath);
    observation = { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
  }
  writeFileSync(
    manifestPath,
    quarantineManifest({
      directory: params.directory,
      generationId: params.generationId,
      observedAtMs: params.observedAtMs,
      observation,
    }),
  );
  return { manifestPath, quarantinePath };
}

function expiredBacklog(count: number, prefix: string) {
  const keys: string[] = [];
  const storeRows: Array<[string, Record<string, unknown>]> = [];
  const proofs = new Map<string, ChatTrashProofSnapshotV1>();
  for (let index = 0; index < count; index += 1) {
    const key = `agent:passthrough:openai:${prefix}-${String(index).padStart(4, "0")}`;
    const sessionId = `${prefix}-generation-${index}`;
    keys.push(key);
    storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT }]);
    proofs.set(key, proof({ key, currentId: sessionId, lineageStatus: "current_absent" }));
  }
  return { keys, storeRows, proofs };
}

/** Expired catalogue rows with no Store row, and a proof for each that finds no file. */
function catalogueOnlyBacklog(count: number, prefix: string) {
  const proofs = new Map<string, ChatTrashProofSnapshotV1>();
  const catalogueRows = Array.from({ length: count }, (_, index) => {
    const sessionKey = `agent:passthrough:openai:${prefix}-${String(index).padStart(4, "0")}`;
    const sessionId = `${prefix}-generation-${index}`;
    proofs.set(
      sessionKey,
      proof({ key: sessionKey, currentId: sessionId, lineageStatus: "current_absent" }),
    );
    return {
      sessionKey,
      sessionId,
      agentId: "passthrough",
      updatedAt: new Date(EXPIRED_AT).toISOString(),
    };
  });
  return { catalogueRows, proofs };
}

/** Counts the macrotasks that get to run while a reaper run is in flight. */
function macrotaskTicker() {
  let ticks = 0;
  let running = true;
  const tick = () => {
    if (!running) {
      return;
    }
    ticks += 1;
    setImmediate(tick);
  };
  setImmediate(tick);
  return {
    read: () => ticks,
    stop: () => {
      running = false;
    },
  };
}

describe("passthrough reaper throughput (#10)", () => {
  it("drains every mature quarantine in one run when young ones outnumber the batch budget", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxQuarantinesPerBatch } = PASSTHROUGH_REAPER_BOUNDS;
    const drainAt = NOW + 3 * HOUR_MS;
    const youngCount = maxQuarantinesPerBatch + 100;
    const matureCount = maxQuarantinesPerBatch + 50;
    // Listed first, so the walk meets every young manifest before any mature one.
    for (let index = 0; index < youngCount; index += 1) {
      writeQuarantine({
        directory,
        name: `a-young-${String(index).padStart(4, "0")}`,
        generationId: `young-${index}`,
        observedAtMs: drainAt - 10 * MINUTE_MS,
        withTranscript: false,
      });
    }
    const mature = Array.from({ length: matureCount }, (_, index) =>
      writeQuarantine({
        directory,
        name: `z-mature-${String(index).padStart(4, "0")}`,
        generationId: `mature-${index}`,
        observedAtMs: NOW,
        withTranscript: true,
      }),
    );
    const state = harness({ directory, proofByKey: new Map() });
    state.dependencies.now = () => drainAt;
    state.dependencies.captureMetadataIdentity = noMetadata;

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      drainedQuarantines: matureCount,
      batches: 2,
      stopReason: "backlog_empty",
    });
    expect(
      mature.filter(
        ({ manifestPath, quarantinePath }) => existsSync(manifestPath) || existsSync(quarantinePath),
      ),
    ).toEqual([]);
    expect(readdirSync(directory).filter((name) => name.endsWith(".quarantine.json"))).toHaveLength(
      youngCount,
    );
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        `drainedQuarantines=${matureCount} undrainedQuarantines=0 deferred=0 stopped=backlog_empty`,
      ),
    );
  });

  it("bounds the manifests one run reads, and the next run reads on from where it stopped", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxQuarantineVisitsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    const total = maxQuarantineVisitsPerRun + 1_500;
    const names = Array.from(
      { length: total },
      (_, index) => `.passthrough-reaper-young-${String(index).padStart(5, "0")}.quarantine.json`,
    );
    const state = harness({ directory, proofByKey: new Map() });
    // Young at every run, so no manifest ever counts against a batch's budget:
    // only the visit cap can end a run's walk.
    state.dependencies.listDirectory = async () => [...names];
    const reads: string[] = [];
    state.dependencies.readTextFile = async (filePath) => {
      const name = path.basename(filePath);
      reads.push(name);
      return quarantineManifest({
        directory,
        generationId: name.slice(".passthrough-reaper-".length, -".quarantine.json".length),
        observedAtMs: NOW,
      });
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstReads = reads.splice(0);
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const secondReads = reads.splice(0);

    expect(first).toMatchObject({ drainedQuarantines: 0, stopReason: "visit_cap" });
    expect(firstReads).toHaveLength(maxQuarantineVisitsPerRun);
    expect(new Set(firstReads).size).toBe(maxQuarantineVisitsPerRun);
    expect(firstReads[0]).toBe(names[0]);
    expect(second).toMatchObject({ drainedQuarantines: 0, stopReason: "visit_cap" });
    expect(secondReads).toHaveLength(maxQuarantineVisitsPerRun);
    // The second walk starts where the first stopped, and wraps round to the start.
    expect(secondReads[0]).toBe(names[maxQuarantineVisitsPerRun]);
    expect(new Set([...firstReads, ...secondReads]).size).toBe(total);
    // Neither run found anything to do, but each left manifests unread, so
    // each says so.
    expect(state.log.info).toHaveBeenCalledTimes(2);
    for (const [line] of state.log.info.mock.calls) {
      expect(line).toContain("candidates=0 removed=0 drainedQuarantines=0 undrainedQuarantines=0");
      expect(line).toContain("stopped=visit_cap");
    }
  });

  it("clears a 1,500-row expired backlog in one run, one capped batch at a time", async () => {
    const directory = createDirectoryTree();
    const { maxCandidatesPerBatch } = PASSTHROUGH_REAPER_BOUNDS;
    const { storeRows, proofs } = expiredBacklog(1_500, "backlog");
    const state = harness({ directory, storeRows, proofByKey: proofs });
    const pages: Array<[removedSoFar: number, limit: number]> = [];
    const listStoreRows = state.dependencies.listStoreRows;
    state.dependencies.listStoreRows = (storePath, offset, limit) => {
      pages.push([1_500 - state.store.size, limit]);
      return listStoreRows(storePath, offset, limit);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      expiredCandidates: 1_500,
      removed: 1_500,
      deferred: 0,
      batches: 4,
      stopReason: "backlog_empty",
    });
    expect(state.store.size).toBe(0);
    // Two half-batch pages per batch, and one batch of removals between batches;
    // the fourth batch finds the Store empty.
    const half = maxCandidatesPerBatch / 2;
    expect(pages).toEqual([
      [0, half],
      [0, half],
      [500, half],
      [500, half],
      [1_000, half],
      [1_000, half],
      [1_500, half],
    ]);
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining("evt=passthrough_reaper_run batches=4 candidates=1500 removed=1500"),
    );
  });

  it("stops a run on its work budget with work left, and the next run carries on where it stopped", async () => {
    const directory = createDirectoryTree();
    const { runWorkBudgetMs } = PASSTHROUGH_REAPER_BOUNDS;
    const { keys, storeRows, proofs } = expiredBacklog(1_500, "budget");
    const state = harness({ directory, storeRows, proofByKey: proofs });
    let clock = NOW;
    state.dependencies.now = () => clock;
    const attempted: string[] = [];
    state.dependencies.deleteStoreEntry = async (_storePath, sessionKey) => {
      attempted.push(sessionKey);
      // A 1,400th of the budget per candidate: after two batches of 500 a third
      // would no longer fit, so the run stops before it.
      clock += runWorkBudgetMs / 1_400;
      return "conflict";
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstAttempts = attempted.splice(0);
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({
      batches: 2,
      expiredCandidates: 1_000,
      removed: 0,
      stopReason: "time_budget",
    });
    expect(firstAttempts).toEqual(keys.slice(0, 1_000));
    expect(state.log.info).toHaveBeenCalledWith(expect.stringContaining("stopped=time_budget"));
    expect(second).toMatchObject({ expiredCandidates: 500, stopReason: "backlog_empty" });
    expect(attempted).toEqual(keys.slice(1_000));
  });

  it("does bounded scans only when nothing has expired", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const { maxBatchesPerRun, maxCandidatesPerBatch, catalogueSpellingRowsPerRun } =
      PASSTHROUGH_REAPER_BOUNDS;
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    for (let index = 0; index < 2_000; index += 1) {
      storeRows.push([
        `agent:passthrough:openai:fresh-${String(index).padStart(4, "0")}`,
        { sessionId: `fresh-generation-${index}`, updatedAt: LIVE_AT },
      ]);
    }
    // More fresh catalogue rows than a run's batches could page through, in
    // the real catalogue, so the real scan has to end at the cutoff.
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    );
    const freshCount = maxBatchesPerRun * maxCandidatesPerBatch + 25;
    expect(freshCount).toBeGreaterThan(2 * catalogueSpellingRowsPerRun);
    db.exec("BEGIN");
    for (let index = 0; index < freshCount; index += 1) {
      const updatedAt = new Date(LIVE_AT + index).toISOString();
      insert.run(
        `agent:passthrough:openai:fresh-catalogue-${String(index).padStart(5, "0")}`,
        `fresh-catalogue-generation-${index}`,
        updatedAt,
        updatedAt,
      );
    }
    db.exec("COMMIT");
    const state = harness({ directory, storeRows, proofByKey: new Map() });
    const { listExpiredCatalogueRows: _useDefaultCatalogueScan, ...overrides } = state.dependencies;
    // The real page past the cutoff, counted: one page a run, never the whole
    // fresh population.
    const pastCutoffPages: Array<{ after: string | null; first: string | undefined; rows: number }> =
      [];
    overrides.listCatalogueRowsPastCutoff = (cutoffIso, after, limit) => {
      const rows = [
        ...PASSTHROUGH_CATALOGUE_QUERIES.listCatalogueRowsPastCutoff(cutoffIso, after, limit),
      ];
      pastCutoffPages.push({
        after: after?.sessionKey ?? null,
        first: rows[0]?.sessionKey,
        rows: rows.length,
      });
      return rows;
    };
    const storePages: number[] = [];
    const listStoreRows = overrides.listStoreRows;
    overrides.listStoreRows = (storePath, offset, limit) => {
      storePages.push(offset);
      return listStoreRows(storePath, offset, limit);
    };
    let candidateWork = 0;
    const captureMetadataIdentity = overrides.captureMetadataIdentity;
    overrides.captureMetadataIdentity = (sessionKey) => {
      candidateWork += 1;
      return captureMetadataIdentity(sessionKey);
    };
    let listings = 0;
    const listDirectory = overrides.listDirectory;
    overrides.listDirectory = (target) => {
      listings += 1;
      return listDirectory(target);
    };

    const first = await reapPassthroughSessionsOnce(state.log, overrides);
    const second = await reapPassthroughSessionsOnce(state.log, overrides);

    // Both sources end at their first fresh row, inside the first batch.
    expect(first).toMatchObject({
      expiredCandidates: 0,
      removed: 0,
      drainedQuarantines: 0,
      batches: 1,
      stopReason: "backlog_empty",
    });
    expect(first.scannedStoreRows).toBeLessThanOrEqual(maxCandidatesPerBatch);
    expect(second).toMatchObject({ expiredCandidates: 0, batches: 1, stopReason: "backlog_empty" });
    expect(storePages).toEqual([0, 0]);
    // Each run reads one page of the fresh rows, and the second reads on from
    // where the first stopped.
    const freshRow = (index: number) =>
      `agent:passthrough:openai:fresh-catalogue-${String(index).padStart(5, "0")}`;
    expect(pastCutoffPages).toEqual([
      { after: null, first: freshRow(0), rows: catalogueSpellingRowsPerRun },
      {
        after: freshRow(catalogueSpellingRowsPerRun - 1),
        first: freshRow(catalogueSpellingRowsPerRun),
        rows: catalogueSpellingRowsPerRun,
      },
    ]);
    expect(candidateWork).toBe(0);
    // The first run seeds the in-memory quarantine manifest index; the second
    // idle run reuses it without re-listing the sessions directory.
    expect(listings).toBe(1);
    expect(state.log.info).not.toHaveBeenCalled();
  });

  it("still judges every catalogue timestamp past the cutoff that does not sort in time order", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const cutoffIso = new Date(NOW - 72 * HOUR_MS).toISOString();
    const rows = {
      expired: new Date(EXPIRED_AT).toISOString(),
      // Sorts after the cutoff, but is an hour before it.
      offsetSpelling: "2026-07-15T13:00:00+02:00",
      // The shape toISOString writes, past the cutoff, and not a time at all.
      hourTwentyFour: "2026-07-15T24:30:00.000Z",
      freshCanonical: new Date(LIVE_AT).toISOString(),
      freshWithoutMilliseconds: "2026-07-18T10:00:00Z",
    };
    expect(rows.offsetSpelling > cutoffIso && rows.hourTwentyFour > cutoffIso).toBe(true);
    expect(Date.parse(rows.offsetSpelling)).toBeLessThan(NOW - 72 * HOUR_MS);
    expect(Number.isNaN(Date.parse(rows.hourTwentyFour))).toBe(true);
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    );
    for (const [name, updatedAt] of Object.entries(rows)) {
      insert.run(`agent:passthrough:openai:${name}`, `${name}-generation`, updatedAt, updatedAt);
    }
    const state = harness({ directory, proofByKey: new Map() });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      listCatalogueRowsPastCutoff: _useDefaultPastCutoffPage,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    expect(result).toMatchObject({
      expiredCandidates: 3,
      removed: 3,
      deferred: 0,
      batches: 1,
      stopReason: "backlog_empty",
    });
    const remaining = db
      .prepare("SELECT sessionKey FROM session_index ORDER BY sessionKey")
      .all()
      .map((row) => (row as { sessionKey: string }).sessionKey);
    expect(remaining).toEqual([
      "agent:passthrough:openai:freshCanonical",
      "agent:passthrough:openai:freshWithoutMilliseconds",
    ]);
  });

  it("keeps the two-hour quarantine grace although a run comes every ten minutes", async () => {
    expect(PASSTHROUGH_REAPER_BOUNDS).toMatchObject({
      intervalMs: 10 * MINUTE_MS,
      quarantineGraceMs: 2 * HOUR_MS,
    });
    const directory = createDirectoryTree();
    const key = "agent:passthrough:openai:grace";
    const sessionId = "grace-generation";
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
    const quarantined = () => readdirSync(directory).filter((name) => name.endsWith(".quarantine"));

    await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(existsSync(live)).toBe(false);
    expect(quarantined()).toHaveLength(1);

    for (let elapsed = 10 * MINUTE_MS; elapsed < 2 * HOUR_MS; elapsed += 10 * MINUTE_MS) {
      const runAt = NOW + elapsed;
      state.dependencies.now = () => runAt;
      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
      expect(result.drainedQuarantines).toBe(0);
      expect(quarantined()).toHaveLength(1);
    }
    state.dependencies.now = () => NOW + 2 * HOUR_MS;
    const due = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(due.drainedQuarantines).toBe(1);
    expect(quarantined()).toEqual([]);
  });

  it("yields to the event loop between batches and between two manifest visits", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxCandidatesPerBatch } = PASSTHROUGH_REAPER_BOUNDS;
    // Stale catalogue rows of sessions the Store still holds as live make
    // batches with no candidate in them, so no yield inside a batch can stand
    // in for the one between batches.
    const catalogueRows = Array.from({ length: 3 * maxCandidatesPerBatch }, (_, index) => ({
      sessionKey: `agent:passthrough:openai:yield-${String(index).padStart(4, "0")}`,
      sessionId: `yield-generation-${index}`,
      agentId: "passthrough",
      updatedAt: new Date(EXPIRED_AT).toISOString(),
    }));
    const storeRows: Array<[string, Record<string, unknown>]> = catalogueRows.map((row) => [
      row.sessionKey,
      { sessionId: row.sessionId, updatedAt: LIVE_AT },
    ]);
    const manifestNames = Array.from(
      { length: 100 },
      (_, index) => `.passthrough-reaper-yield-${String(index).padStart(4, "0")}.quarantine.json`,
    );
    const state = harness({ directory, storeRows, catalogueRows, proofByKey: new Map() });
    const ticker = macrotaskTicker();
    // Neither fake does I/O, so only the reaper's own yields let a macrotask in.
    state.dependencies.listDirectory = async () => [...manifestNames];
    const ticksAtManifestReads: number[] = [];
    state.dependencies.readTextFile = async (filePath) => {
      ticksAtManifestReads.push(ticker.read());
      return quarantineManifest({
        directory,
        generationId: path.basename(filePath).slice(".passthrough-reaper-".length, -".quarantine.json".length),
        observedAtMs: NOW,
      });
    };
    const ticksAtCataloguePages: number[] = [];
    const listExpiredCatalogueRows = state.dependencies.listExpiredCatalogueRows;
    state.dependencies.listExpiredCatalogueRows = (cutoffIso, offset, limit) => {
      ticksAtCataloguePages.push(ticker.read());
      return listExpiredCatalogueRows(cutoffIso, offset, limit);
    };

    let result: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      ticker.stop();
    }

    expect(result).toMatchObject({ batches: 4, stopReason: "backlog_empty" });
    // Two catalogue pages per batch and one in the last: each batch starts after
    // another macrotask has run.
    expect(ticksAtCataloguePages).toHaveLength(7);
    for (const [index, ticks] of ticksAtCataloguePages.entries()) {
      if (index > 0 && index % 2 === 0) {
        expect(ticks).toBeGreaterThan(ticksAtCataloguePages[index - 1]);
      }
    }
    // And the manifest walk lets one in between every two visits.
    expect(ticksAtManifestReads).toHaveLength(manifestNames.length);
    for (let index = 1; index < manifestNames.length; index += 1) {
      expect(ticksAtManifestReads[index]).toBeGreaterThan(ticksAtManifestReads[index - 1]);
    }
  });

  it("lists the passthrough directory for its proofs asynchronously, never in one synchronous call", async () => {
    // The real minter resolves candidates from the state directory and the
    // config home, so both point into the fixture.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-inventory-")));
    temporaryDirectories.push(root);
    const home = path.join(root, "home");
    const directory = path.join(home, ".1p", "agents", "passthrough", "sessions");
    mkdirSync(directory, { recursive: true });
    for (const name of ["PLAYER_ONE_HOME", "HOME", "USERPROFILE"]) {
      vi.stubEnv(name, home);
    }
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    // A busy tenant's directory holds the transcripts of many other sessions.
    for (let index = 0; index < 3_000; index += 1) {
      writeFileSync(path.join(directory, `bystander-${String(index).padStart(4, "0")}.jsonl`), "");
    }
    const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const key = "agent:passthrough:openai:inventory";
    const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
    const state = harness({
      directory,
      storeRows: [[key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]],
      proofByKey: new Map(),
    });
    state.dependencies.prepareProofCapture = prepareChatTrashProofCapture;
    const ticker = macrotaskTicker();
    // From the candidate's first step, all synchronous before #10, to its proof.
    let ticksAtCandidate: number | undefined;
    let ticksAtProof: number | undefined;
    const captureMetadataIdentity = state.dependencies.captureMetadataIdentity;
    state.dependencies.captureMetadataIdentity = (sessionKey) => {
      ticksAtCandidate ??= ticker.read();
      return captureMetadataIdentity(sessionKey);
    };
    state.dependencies.captureProof = ((params: Parameters<typeof captureChatTrashProof>[0]) => {
      const snapshot = captureChatTrashProof(params);
      ticksAtProof ??= ticker.read();
      return snapshot;
    }) as typeof captureChatTrashProof;
    const readdirSyncCalls = vi.spyOn(fs, "readdirSync");

    let result: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      ticker.stop();
      vi.unstubAllEnvs();
    }

    expect(result).toMatchObject({ expiredCandidates: 1, removed: 1, deferred: 0 });
    expect(existsSync(live)).toBe(false);
    expect(
      readdirSyncCalls.mock.calls.filter(([listed]) => path.resolve(String(listed)) === directory),
    ).toEqual([]);
    // Other macrotasks ran while it was listed: one at least every 512 of its
    // 3,001 entries.
    expect(ticksAtCandidate).toBeDefined();
    expect((ticksAtProof ?? 0) - (ticksAtCandidate ?? 0)).toBeGreaterThanOrEqual(5);
  });

  it("counts one quarantine failure an hour, so a short outage preserves nothing", async () => {
    const { maxQuarantineFailures, quarantineFailureSpacingMs } = PASSTHROUGH_REAPER_BOUNDS;
    expect(quarantineFailureSpacingMs).toBe(HOUR_MS);
    const directory = createDirectoryTree();
    const key = "agent:passthrough:openai:store-outage";
    const sessionId = "store-outage-generation";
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
    const preserved = () => readdirSync(directory).filter((name) => name.endsWith(".preserved"));
    state.dependencies.readStoreEntry = () => ({ state: "unavailable" });
    const runAt = async (offsetMs: number) => {
      state.dependencies.now = () => NOW + offsetMs;
      return reapPassthroughSessionsOnce(state.log, state.dependencies);
    };

    // A twenty-minute outage, as the ten-minute runs see it: one failure.
    for (const minutes of [180, 190, 200]) {
      await runAt(minutes * MINUTE_MS);
    }
    expect(preserved()).toEqual([]);
    expect(JSON.parse(readFileSync(manifest, "utf8"))).toMatchObject({
      failures: 1,
      lastFailureAtMs: NOW + 180 * MINUTE_MS,
    });

    // An outage over the hours the cap was set against still preserves it.
    for (let failure = 2; failure <= maxQuarantineFailures; failure += 1) {
      await runAt((180 + (failure - 1) * 60) * MINUTE_MS);
    }
    expect(existsSync(manifest)).toBe(false);
    expect(existsSync(quarantine)).toBe(true);
    expect(preserved()).toHaveLength(1);
  });

  it("drains a mature quarantine once a short Store outage clears", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:openai:outage-clears";
    const sessionId = "outage-clears-generation";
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
    const readStoreEntry = state.dependencies.readStoreEntry;
    state.dependencies.readStoreEntry = () => ({ state: "unavailable" });
    for (const minutes of [180, 190, 200]) {
      state.dependencies.now = () => NOW + minutes * MINUTE_MS;
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
    }
    state.dependencies.readStoreEntry = readStoreEntry;
    state.dependencies.now = () => NOW + 210 * MINUTE_MS;

    const cleared = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(cleared.drainedQuarantines).toBe(1);
    expect(readdirSync(directory).filter((name) => name.includes(".quarantine"))).toEqual([]);
    expect(readdirSync(directory).filter((name) => name.endsWith(".preserved"))).toEqual([]);
  });

  it("ends a run inside the scheduler's ceiling when its candidate batches are long", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxCandidatesPerBatch, runWorkBudgetMs } = PASSTHROUGH_REAPER_BOUNDS;
    const schedulerCeilingMs = 30_000;
    const { storeRows, proofs } = expiredBacklog(3 * maxCandidatesPerBatch, "ceiling");
    const state = harness({ directory, storeRows, proofByKey: proofs });
    let clock = NOW;
    state.dependencies.now = () => clock;
    // About 12s per batch of candidates, on a slow disk.
    state.dependencies.deleteStoreEntry = async () => {
      clock += 12_000 / maxCandidatesPerBatch;
      return "conflict";
    };
    // Mature manifests whose transcripts have gone, 10ms a visit: every batch
    // has quarantine work too.
    const names = Array.from(
      { length: 3 * maxCandidatesPerBatch },
      (_, index) => `.passthrough-reaper-ceiling-${String(index).padStart(4, "0")}.quarantine.json`,
    );
    state.dependencies.listDirectory = async () => [...names];
    state.dependencies.readTextFile = async (filePath) => {
      clock += 10;
      return quarantineManifest({
        directory,
        generationId: path.basename(filePath, ".quarantine.json"),
        observedAtMs: NOW - 3 * HOUR_MS,
      });
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const elapsedMs = clock - NOW;

    expect(result).toMatchObject({
      batches: 1,
      expiredCandidates: maxCandidatesPerBatch,
      stopReason: "time_budget",
    });
    expect(elapsedMs).toBeLessThan(runWorkBudgetMs);
    expect(elapsedMs).toBeLessThan(schedulerCeilingMs);
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        `undrainedQuarantines=${maxCandidatesPerBatch} deferred=0 stopped=time_budget`,
      ),
    );
  });

  it("ends a run within one item of its budget when both its walk and its candidates are slow", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxCandidatesPerBatch, runWorkBudgetMs, walkBudgetWhileCandidatesLeftMs } =
      PASSTHROUGH_REAPER_BOUNDS;
    const schedulerCeilingMs = 30_000;
    const visitMs = 90;
    const candidateMs = 30;
    const { keys, storeRows, proofs } = expiredBacklog(3 * maxCandidatesPerBatch, "slow");
    const state = harness({ directory, storeRows, proofByKey: proofs });
    let clock = NOW;
    state.dependencies.now = () => clock;
    // Every row is kept, every time: an exact-delete conflict that persists.
    const attempted: string[] = [];
    state.dependencies.deleteStoreEntry = async (_storePath, sessionKey) => {
      attempted.push(sessionKey);
      clock += candidateMs;
      return "conflict";
    };
    // Mature manifests whose transcripts have gone, on a slow disk.
    const names = Array.from(
      { length: 2 * maxCandidatesPerBatch },
      (_, index) => `.passthrough-reaper-slow-${String(index).padStart(4, "0")}.quarantine.json`,
    );
    state.dependencies.listDirectory = async () => [...names];
    state.dependencies.readTextFile = async (filePath) => {
      clock += visitMs;
      return quarantineManifest({
        directory,
        generationId: path.basename(filePath, ".quarantine.json"),
        observedAtMs: NOW - 3 * HOUR_MS,
      });
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const elapsedMs = clock - NOW;
    const firstAttempts = attempted.splice(0);

    // The walk stopped at its share, looking at the clock before every visit,
    // and the candidates stopped at the budget rather than finishing the batch.
    const visits = Math.ceil(walkBudgetWhileCandidatesLeftMs / visitMs);
    const processed = Math.ceil((runWorkBudgetMs - visits * visitMs) / candidateMs);
    expect(first).toMatchObject({
      batches: 1,
      undrainedQuarantines: visits,
      expiredCandidates: processed,
      stopReason: "time_budget",
    });
    expect(processed).toBeLessThan(maxCandidatesPerBatch);
    expect(elapsedMs).toBeLessThanOrEqual(runWorkBudgetMs + candidateMs);
    expect(elapsedMs).toBeLessThan(schedulerCeilingMs);
    expect(firstAttempts).toEqual(keys.slice(0, processed));
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining(`batches=1 candidates=${processed} removed=0`),
    );

    // The next run is as slow, and carries on from the first candidate the
    // stopped batch never reached: the rows it kept are not read again until
    // the Store's next pass, and none of the rest waits for that pass.
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(second).toMatchObject({ expiredCandidates: processed, stopReason: "time_budget" });
    expect(attempted.splice(0)).toEqual(keys.slice(processed, 2 * processed));

    // So runs as slow as these reach every row, one stopped batch at a time.
    const reached = new Set(keys.slice(0, 2 * processed));
    let runs = 2;
    while (reached.size < keys.length && runs < 10) {
      await reapPassthroughSessionsOnce(state.log, state.dependencies);
      runs += 1;
      for (const key of attempted.splice(0)) {
        reached.add(key);
      }
    }
    expect(reached.size).toBe(keys.length);
    expect(runs).toBe(Math.ceil(keys.length / processed));
  });

  it("clears a catalogue-only backlog in one run, moving the catalogue offset back for removals", async () => {
    const directory = createDirectoryTree();
    const { maxCandidatesPerBatch } = PASSTHROUGH_REAPER_BOUNDS;
    const count = 2 * maxCandidatesPerBatch + 200;
    const proofs = new Map<string, ChatTrashProofSnapshotV1>();
    const catalogueRows = Array.from({ length: count }, (_, index) => {
      const sessionKey = `agent:passthrough:openai:catalogue-${String(index).padStart(4, "0")}`;
      const sessionId = `catalogue-only-generation-${index}`;
      proofs.set(
        sessionKey,
        proof({ key: sessionKey, currentId: sessionId, lineageStatus: "current_absent" }),
      );
      return {
        sessionKey,
        sessionId,
        agentId: "passthrough",
        updatedAt: new Date(EXPIRED_AT).toISOString(),
      };
    });
    const state = harness({ directory, catalogueRows, proofByKey: proofs });
    const pageOffsets: number[] = [];
    const listExpiredCatalogueRows = state.dependencies.listExpiredCatalogueRows;
    state.dependencies.listExpiredCatalogueRows = (cutoffIso, offset, limit) => {
      pageOffsets.push(offset);
      return listExpiredCatalogueRows(cutoffIso, offset, limit);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({
      expiredCandidates: count,
      removed: count,
      batches: 3,
      stopReason: "backlog_empty",
    });
    expect(state.metadataDeletes).toHaveLength(count);
    // Each batch removed every row it read, so the next one reads from the start again.
    const half = maxCandidatesPerBatch / 2;
    expect(pageOffsets).toEqual([0, half, 0, half, 0]);
  });

  it("starts the next walk after the last manifest read, though the run removed manifests before it", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { maxQuarantinesPerBatch, maxQuarantineVisitsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    const retiredCount = 2 * maxQuarantinesPerBatch;
    const total = maxQuarantineVisitsPerRun + 1_500;
    const names = Array.from(
      { length: total },
      (_, index) => `.passthrough-reaper-cursor-${String(index).padStart(5, "0")}.quarantine.json`,
    );
    const listed = new Set(names);
    const state = harness({ directory, proofByKey: new Map() });
    state.dependencies.listDirectory = async () => [...listed];
    const reads: string[] = [];
    state.dependencies.readTextFile = async (filePath) => {
      const name = path.basename(filePath);
      reads.push(name);
      // The first manifests are unreadable, so the walk retires them.
      if (names.indexOf(name) < retiredCount) {
        return "{}";
      }
      return quarantineManifest({
        directory,
        generationId: name.slice(".passthrough-reaper-".length, -".quarantine.json".length),
        observedAtMs: NOW,
      });
    };
    state.dependencies.rename = async (from) => {
      listed.delete(path.basename(from));
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstReads = reads.splice(0);
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ undrainedQuarantines: retiredCount, stopReason: "visit_cap" });
    expect(firstReads.at(-1)).toBe(names[maxQuarantineVisitsPerRun - 1]);
    expect(listed.size).toBe(total - retiredCount);
    expect(second).toMatchObject({ stopReason: "visit_cap" });
    expect(reads[0]).toBe(names[maxQuarantineVisitsPerRun]);
    expect(state.log.info).toHaveBeenCalledWith(
      expect.stringContaining(`undrainedQuarantines=${retiredCount} deferred=0 stopped=visit_cap`),
    );
  });

  it("stamps a quarantine with the time it was made, not the time its run started", async () => {
    const directory = createDirectoryTree();
    const key = "agent:passthrough:openai:late-stamp";
    const sessionId = "late-stamp-generation";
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
    let clock = NOW;
    state.dependencies.now = () => clock;
    // The run has been at work for a while when it reaches this candidate.
    const captureProof = state.dependencies.captureProof;
    state.dependencies.captureProof = ((...args: Parameters<typeof captureProof>) => {
      clock += 15_000;
      return captureProof(...args);
    }) as typeof captureProof;

    await reapPassthroughSessionsOnce(state.log, state.dependencies);

    const manifest = readdirSync(directory).find((name) => name.endsWith(".quarantine.json"))!;
    expect(JSON.parse(readFileSync(path.join(directory, manifest), "utf8")).observedAtMs).toBe(
      NOW + 15_000,
    );
  });

  it("carries the catalogue on from the first candidate a stopped batch never reached, though it kept every row before it", async () => {
    const directory = createDirectoryTree();
    const { maxCandidatesPerBatch, runWorkBudgetMs } = PASSTHROUGH_REAPER_BOUNDS;
    const count = maxCandidatesPerBatch + 100;
    const { catalogueRows, proofs } = catalogueOnlyBacklog(count, "kept");
    const state = harness({ directory, catalogueRows, proofByKey: proofs });
    let clock = NOW;
    state.dependencies.now = () => clock;
    // Every row is kept on every visit, and each takes 50ms, in both runs.
    const attempted: string[] = [];
    state.dependencies.deleteMetadataExact = (sessionKey) => {
      attempted.push(sessionKey);
      clock += 50;
      return { catalogueDeleted: false, trashDeleted: false };
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const processed = runWorkBudgetMs / 50;
    expect(first).toMatchObject({
      batches: 1,
      expiredCandidates: processed,
      stopReason: "time_budget",
    });
    expect(attempted.splice(0)).toEqual(
      catalogueRows.slice(0, processed).map((row) => row.sessionKey),
    );

    // Read again from the batch's start, the kept rows would take the whole
    // budget on every run and the rows behind them would never be reached.
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(second).toMatchObject({
      expiredCandidates: count - processed,
      stopReason: "backlog_empty",
    });
    expect(attempted).toEqual(catalogueRows.slice(processed).map((row) => row.sessionKey));
  });

  it("moves each source of a stopped batch back to its first unprocessed row, past the rows removed before it", async () => {
    const directory = createDirectoryTree();
    const { maxCandidatesPerBatch } = PASSTHROUGH_REAPER_BOUNDS;
    const { keys: storeKeys, storeRows, proofs } = expiredBacklog(600, "turns-store");
    const { catalogueRows: orphans, proofs: orphanProofs } = catalogueOnlyBacklog(600, "turns-catalogue");
    for (const [key, snapshot] of orphanProofs) {
      proofs.set(key, snapshot);
    }
    // One session in both sources: first in the catalogue's order, and in the
    // Store's second batch, where it is removed.
    const shared = storeKeys[260];
    const catalogueRows = [
      {
        sessionKey: shared,
        sessionId: String(storeRows[260][1].sessionId),
        agentId: "passthrough",
        updatedAt: new Date(EXPIRED_AT).toISOString(),
      },
      ...orphans,
    ];
    const state = harness({ directory, storeRows, catalogueRows, proofByKey: proofs });
    let clock = NOW;
    state.dependencies.now = () => clock;
    // The first batch's candidates take 10ms each and the second's 60ms, so
    // the second batch starts, and its time runs out halfway through it.
    const attempted: string[] = [];
    let timed = true;
    const captureProof = state.dependencies.captureProof;
    state.dependencies.captureProof = ((...args: Parameters<typeof captureProof>) => {
      attempted.push(args[0].sessionKey);
      if (timed) {
        clock += attempted.length <= maxCandidatesPerBatch ? 10 : 60;
      }
      return captureProof(...args);
    }) as typeof captureProof;
    // Every Store row is kept but the shared one, and so is every catalogue
    // row but the first ten the second batch reads.
    const deleteStoreEntry = state.dependencies.deleteStoreEntry;
    state.dependencies.deleteStoreEntry = async (storePath, sessionKey, expectation) =>
      sessionKey === shared ? deleteStoreEntry(storePath, sessionKey, expectation) : "conflict";
    const removable = new Set([shared, ...orphans.slice(249, 259).map((row) => row.sessionKey)]);
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (sessionKey, ...rest) =>
      removable.has(sessionKey)
        ? deleteMetadataExact(sessionKey, ...rest)
        : { catalogueDeleted: false, trashDeleted: false };
    const pageOffsets = { store: [] as number[], catalogue: [] as number[] };
    const listStoreRows = state.dependencies.listStoreRows;
    state.dependencies.listStoreRows = (storePath, offset, limit) => {
      pageOffsets.store.push(offset);
      return listStoreRows(storePath, offset, limit);
    };
    const listExpiredCatalogueRows = state.dependencies.listExpiredCatalogueRows;
    state.dependencies.listExpiredCatalogueRows = (cutoffIso, offset, limit) => {
      pageOffsets.catalogue.push(offset);
      return listExpiredCatalogueRows(cutoffIso, offset, limit);
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // The first batch: the Store's rows 0 to 250 and the catalogue's 249
    // orphans after the shared row. The second: half of each source's next
    // 250, taken in turn, the shared row and ten orphans among them.
    expect(first).toMatchObject({
      batches: 2,
      expiredCandidates: maxCandidatesPerBatch + 250,
      removed: 11,
      stopReason: "time_budget",
    });
    expect(attempted.slice(maxCandidatesPerBatch, maxCandidatesPerBatch + 4)).toEqual([
      storeKeys[251],
      orphans[249].sessionKey,
      storeKeys[252],
      orphans[250].sessionKey,
    ]);
    expect(attempted.at(-1)).toBe(orphans[373].sessionKey);
    attempted.splice(0);
    pageOffsets.store.splice(0);
    pageOffsets.catalogue.splice(0);

    timed = false;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // The Store's first unprocessed row is its 376th, one place on since the
    // shared row went. The catalogue's is the orphan at 375, eleven places
    // on: ten orphans removed before it in its batch, and the shared row,
    // which its first batch had passed.
    expect(pageOffsets.store[0]).toBe(375);
    expect(pageOffsets.catalogue[0]).toBe(364);
    expect(attempted.slice(0, 2)).toEqual([storeKeys[376], orphans[374].sessionKey]);
  });

  it("leaves the cursor past the cutoff before the first row a stopped batch never reached", async () => {
    const directory = createDirectoryTree();
    const { runWorkBudgetMs, catalogueSpellingRowsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    // 300 kept rows before the cutoff, then a full page past it: 200 rows whose
    // updatedAt sorts past the cutoff while naming a time before it, and fresh
    // ones behind them.
    const { catalogueRows: expired, proofs } = catalogueOnlyBacklog(300, "range");
    const misspelt = Array.from({ length: 200 }, (_, index) => ({
      sessionKey: `agent:passthrough:openai:offset-spelling-${String(index).padStart(4, "0")}`,
      sessionId: `offset-spelling-generation-${index}`,
      agentId: "passthrough",
      updatedAt: "2026-07-15T13:00:00+02:00",
    }));
    for (const row of misspelt) {
      proofs.set(
        row.sessionKey,
        proof({ key: row.sessionKey, currentId: row.sessionId, lineageStatus: "current_absent" }),
      );
    }
    const fresh = Array.from({ length: catalogueSpellingRowsPerRun }, (_, index) => ({
      sessionKey: `agent:passthrough:openai:fresh-past-cutoff-${String(index).padStart(4, "0")}`,
      sessionId: `fresh-past-cutoff-generation-${index}`,
      agentId: "passthrough",
      updatedAt: new Date(LIVE_AT + index).toISOString(),
    }));
    // In (updatedAt, sessionKey) order, as the keyset reads them.
    const pastCutoff = [...misspelt, ...fresh];
    const state = harness({
      directory,
      catalogueRows: [...expired, ...misspelt],
      proofByKey: proofs,
    });
    state.dependencies.listExpiredCatalogueRows = (_cutoffIso, offset, limit) =>
      expired.slice(offset, offset + limit);
    const afters: Array<string | null> = [];
    state.dependencies.listCatalogueRowsPastCutoff = (_cutoffIso, after, limit) => {
      afters.push(after?.sessionKey ?? null);
      return pastCutoff
        .filter(
          (row) =>
            !after ||
            row.updatedAt > after.updatedAt ||
            (row.updatedAt === after.updatedAt && row.sessionKey > after.sessionKey),
        )
        .slice(0, limit);
    };
    let clock = NOW;
    let slow = true;
    state.dependencies.now = () => clock;
    // Every row is kept, and the first run's take 50ms each.
    const attempted: string[] = [];
    state.dependencies.deleteMetadataExact = (sessionKey) => {
      attempted.push(sessionKey);
      if (slow) {
        clock += 50;
      }
      return { catalogueDeleted: false, trashDeleted: false };
    };
    const misspeltKeys = (keys: readonly string[]) =>
      keys.filter((key) => key.includes("offset-spelling"));

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // The range's 300 and the page's first 100 misspelt rows, then the budget.
    const processed = runWorkBudgetMs / 50;
    expect(first).toMatchObject({
      batches: 1,
      expiredCandidates: processed,
      stopReason: "time_budget",
    });
    expect(misspeltKeys(attempted.splice(0))).toEqual(
      misspelt.slice(0, processed - expired.length).map((row) => row.sessionKey),
    );

    slow = false;
    const second = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // The next page starts after the last row the stopped batch processed:
    // neither past the page, where the rest would wait for the cursor to come
    // round again, nor back at the cutoff.
    expect(afters).toEqual([null, misspelt[processed - expired.length - 1].sessionKey]);
    expect(second).toMatchObject({ stopReason: "backlog_empty" });
    expect(misspeltKeys(attempted)).toEqual(
      misspelt.slice(processed - expired.length).map((row) => row.sessionKey),
    );
  });

  it("lets another macrotask run between every two candidates, though none of them does real I/O", async () => {
    const directory = createDirectoryTree();
    // Catalogue-only orphans whose transcripts have gone: each does its exact
    // deletes, a commit each in the real catalogue, and no file work at all.
    const count = 60;
    const { catalogueRows, proofs } = catalogueOnlyBacklog(count, "orphan");
    const state = harness({ directory, catalogueRows, proofByKey: proofs });
    const ticker = macrotaskTicker();
    const ticksAtDeletes: number[] = [];
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (...args) => {
      ticksAtDeletes.push(ticker.read());
      return deleteMetadataExact(...args);
    };

    let result: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      ticker.stop();
    }

    expect(result).toMatchObject({ expiredCandidates: count, removed: count, deferred: 0 });
    expect(ticksAtDeletes).toHaveLength(count);
    for (let index = 1; index < count; index += 1) {
      expect(ticksAtDeletes[index]).toBeGreaterThan(ticksAtDeletes[index - 1]);
    }
  });

  it("judges a misspelled timestamp deep among the fresh catalogue rows within a bounded number of runs", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const { catalogueSpellingRowsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    );
    const freshCount = 2 * catalogueSpellingRowsPerRun + 100;
    db.exec("BEGIN");
    for (let index = 0; index < freshCount; index += 1) {
      const updatedAt = new Date(LIVE_AT + index).toISOString();
      insert.run(
        `agent:passthrough:openai:deep-fresh-${String(index).padStart(5, "0")}`,
        `deep-fresh-generation-${index}`,
        updatedAt,
        updatedAt,
      );
    }
    // Sorts after every fresh row, and names no time at all.
    const misspelledKey = "agent:passthrough:openai:misspelled";
    const misspelled = "2026-07-18T99:00:00.000Z";
    expect(Number.isNaN(Date.parse(misspelled))).toBe(true);
    insert.run(misspelledKey, "misspelled-generation", misspelled, misspelled);
    db.exec("COMMIT");
    const state = harness({
      directory,
      proofByKey: new Map([
        [
          misspelledKey,
          proof({
            key: misspelledKey,
            currentId: "misspelled-generation",
            lineageStatus: "current_absent",
          }),
        ],
      ]),
    });
    const {
      listExpiredCatalogueRows: _useDefaultCatalogueScan,
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;
    // The real page, with where it was read from and the row it starts with.
    const pages: Array<{ after: string | null; first: string | undefined }> = [];
    overrides.listCatalogueRowsPastCutoff = (cutoffIso, after, limit) => {
      const rows = [
        ...PASSTHROUGH_CATALOGUE_QUERIES.listCatalogueRowsPastCutoff(cutoffIso, after, limit),
      ];
      pages.push({ after: after?.sessionKey ?? null, first: rows[0]?.sessionKey });
      return rows;
    };
    const lookUp = db.prepare("SELECT 1 FROM session_index WHERE sessionKey = ?");
    const listed = () => lookUp.get(misspelledKey) !== undefined;
    const fresh = (index: number) =>
      `agent:passthrough:openai:deep-fresh-${String(index).padStart(5, "0")}`;

    const results: Array<Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>> = [];
    const stillListed: boolean[] = [];
    for (let run = 0; run < 4; run += 1) {
      results.push(await reapPassthroughSessionsOnce(state.log, overrides));
      stillListed.push(listed());
    }

    // One page of fresh rows a run: the third reaches it.
    expect(stillListed).toEqual([true, true, false, false]);
    expect(results.map((result) => result.expiredCandidates)).toEqual([0, 0, 1, 0]);
    expect(results[2]).toMatchObject({ removed: 1, deferred: 0, stopReason: "backlog_empty" });
    // Each page reads on from the last row of the one before, and the page
    // after the last row past the cutoff starts at the cutoff again.
    expect(pages).toEqual([
      { after: null, first: fresh(0) },
      { after: fresh(catalogueSpellingRowsPerRun - 1), first: fresh(catalogueSpellingRowsPerRun) },
      {
        after: fresh(2 * catalogueSpellingRowsPerRun - 1),
        first: fresh(2 * catalogueSpellingRowsPerRun),
      },
      { after: null, first: fresh(0) },
    ]);
  });

  it("reads the page past the cutoff from the cutoff once the cutoff has passed its cursor", () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const cutoff = NOW - 72 * HOUR_MS;
    const cutoffIso = new Date(cutoff).toISOString();
    const db = getChatCatalogDb();
    const insert = db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
       VALUES (?, ?, 'passthrough', ?, ?)`,
    );
    const rows = {
      cursor: new Date(cutoff - 2 * HOUR_MS).toISOString(),
      // Between the cursor and the cutoff: the expired range's to read now.
      sinceExpired: new Date(cutoff - HOUR_MS).toISOString(),
      atCutoff: cutoffIso,
      fresh: new Date(cutoff + HOUR_MS).toISOString(),
    };
    for (const [name, updatedAt] of Object.entries(rows)) {
      insert.run(`agent:passthrough:openai:${name}`, `${name}-generation`, updatedAt, updatedAt);
    }
    const read = (after: { updatedAt: string; sessionKey: string } | null) =>
      [...PASSTHROUGH_CATALOGUE_QUERIES.listCatalogueRowsPastCutoff(cutoffIso, after, 10)].map(
        (row) => row.sessionKey,
      );

    // A cursor an earlier run left, which the cutoff has since passed.
    expect(read({ updatedAt: rows.cursor, sessionKey: "agent:passthrough:openai:cursor" })).toEqual([
      "agent:passthrough:openai:atCutoff",
      "agent:passthrough:openai:fresh",
    ]);
    // A cursor still past the cutoff reads on after it.
    expect(read({ updatedAt: rows.atCutoff, sessionKey: "agent:passthrough:openai:atCutoff" })).toEqual(
      ["agent:passthrough:openai:fresh"],
    );
  });

  it("reports a run whose Store or quarantine listing failed, rather than an empty backlog", async () => {
    const directory = realpathSync(createDirectoryTree());
    const storeDown = harness({ directory, proofByKey: new Map() });
    storeDown.dependencies.listStoreRows = () => {
      throw new Error("database is locked");
    };
    const walkDown = harness({ directory, proofByKey: new Map() });
    walkDown.dependencies.listDirectory = async () => {
      throw Object.assign(new Error("EIO: i/o error, scandir"), { code: "EIO" });
    };
    // No directory holds no quarantines: that run has found an empty backlog.
    const noDirectory = harness({ directory, proofByKey: new Map() });
    noDirectory.dependencies.listDirectory = async () => {
      throw Object.assign(new Error("ENOENT: no such file or directory, scandir"), {
        code: "ENOENT",
      });
    };

    const results = [];
    for (const state of [storeDown, walkDown, noDirectory]) {
      results.push(await reapPassthroughSessionsOnce(state.log, state.dependencies));
    }

    expect(results.map((result) => result.stopReason)).toEqual([
      "source_failed",
      "source_failed",
      "backlog_empty",
    ]);
    for (const state of [storeDown, walkDown]) {
      expect(state.log.info).toHaveBeenCalledTimes(1);
      expect(state.log.info).toHaveBeenCalledWith(
        expect.stringContaining(
          "batches=1 candidates=0 removed=0 drainedQuarantines=0 undrainedQuarantines=0 " +
            "deferred=0 stopped=source_failed",
        ),
      );
    }
    expect(noDirectory.log.info).not.toHaveBeenCalled();
  });

  it("lists the directory again after a failed listing, so one EMFILE leaves one candidate unproven", async () => {
    // The real minter, which resolves candidates from the state directory and
    // the config home, so both point into the fixture.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-emfile-")));
    temporaryDirectories.push(root);
    const home = path.join(root, "home");
    const directory = path.join(home, ".1p", "agents", "passthrough", "sessions");
    mkdirSync(directory, { recursive: true });
    for (const name of ["PLAYER_ONE_HOME", "HOME", "USERPROFILE"]) {
      vi.stubEnv(name, home);
    }
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
    const count = 30;
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const transcripts: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const sessionId = `cccccccc-cccc-4ccc-8ccc-${index.toString(16).padStart(12, "0")}`;
      const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
      transcripts.push(live);
      storeRows.push([
        `agent:passthrough:openai:emfile-${String(index).padStart(2, "0")}`,
        { sessionId, updatedAt: EXPIRED_AT, sessionFile: live },
      ]);
    }
    const state = harness({ directory, storeRows, proofByKey: new Map() });
    state.dependencies.prepareProofCapture = prepareChatTrashProofCapture;
    state.dependencies.captureProof = captureChatTrashProof;
    // One EMFILE on each way a proof lists the directory, as a busy gateway can
    // meet: the asynchronous listing, then the capture's own.
    const emfile = () =>
      Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    const opendir = fs.promises.opendir.bind(fs.promises);
    let opendirFailed = false;
    vi.spyOn(fs.promises, "opendir").mockImplementation((async (target, options) => {
      if (!opendirFailed && path.resolve(String(target)) === directory) {
        opendirFailed = true;
        throw emfile();
      }
      return opendir(target, options);
    }) as typeof fs.promises.opendir);
    const readdirSyncOriginal = fs.readdirSync.bind(fs);
    let readdirSyncFailed = false;
    vi.spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
      if (!readdirSyncFailed && path.resolve(String(target)) === directory) {
        readdirSyncFailed = true;
        throw emfile();
      }
      return readdirSyncOriginal(target, options as never);
    }) as never);

    let result: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      vi.unstubAllEnvs();
    }

    expect([opendirFailed, readdirSyncFailed]).toEqual([true, true]);
    expect(result).toMatchObject({ expiredCandidates: count, removed: count, deferred: 0 });
    // The candidate that met the failure is unproven, so its references went
    // and its transcript stayed. Every later one listed the directory afresh.
    expect(transcripts.filter((file) => existsSync(file))).toEqual([transcripts[0]]);
    expect(readdirSync(directory).filter((name) => name.endsWith(".quarantine"))).toHaveLength(
      count - 1,
    );
  });

  it("confirms a batch's drained quarantines against one asynchronous listing of a large directory", async () => {
    const directory = realpathSync(createDirectoryTree());
    // A busy tenant's directory: tens of thousands of other sessions' files.
    const bystanders = 20_000;
    for (let index = 0; index < bystanders; index += 1) {
      writeFileSync(path.join(directory, `bystander-${String(index).padStart(5, "0")}.jsonl`), "");
    }
    const count = 40;
    const storeRows: Array<[string, Record<string, unknown>]> = [];
    const proofs = new Map<string, ChatTrashProofSnapshotV1>();
    for (let index = 0; index < count; index += 1) {
      const key = `agent:passthrough:openai:confirm-${String(index).padStart(2, "0")}`;
      const sessionId = `confirm-generation-${index}`;
      const live = transcript(path.join(directory, `${sessionId}.jsonl`), sessionId);
      storeRows.push([key, { sessionId, updatedAt: EXPIRED_AT, sessionFile: live }]);
      proofs.set(
        key,
        proof({
          key,
          currentId: sessionId,
          generations: [{ sessionId, variants: [{ path: live, kind: "live" }] }],
        }),
      );
    }
    const state = harness({ directory, storeRows, proofByKey: proofs });
    // The reaper quarantines every transcript, each with its cleanup proof.
    const quarantined = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    expect(quarantined).toMatchObject({ expiredCandidates: count, removed: count });
    expect(state.historyDrops).toEqual([]);

    // Past the grace, with the real absence check and its real listing.
    state.dependencies.now = () => NOW + 2 * HOUR_MS + MINUTE_MS;
    state.dependencies.captureMetadataIdentity = noMetadata;
    state.dependencies.verifyAbsence = verifyCapturedChatTrashGenerationsAbsent;
    let listings = 0;
    state.dependencies.prepareAbsenceCheck = async (snapshots) => {
      listings += 1;
      return prepareChatTrashAbsenceCheck(snapshots);
    };
    // Each check drops its indexes a turn of the event loop after the last.
    const ticker = macrotaskTicker();
    const ticksAtDrops: number[] = [];
    const dropHistoryIndexes = state.dependencies.dropHistoryIndexes;
    state.dependencies.dropHistoryIndexes = (...args) => {
      ticksAtDrops.push(ticker.read());
      return dropHistoryIndexes(...args);
    };
    const readdirSyncCalls = vi.spyOn(fs, "readdirSync");

    let drained: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      drained = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      ticker.stop();
    }
    const listedSynchronously = readdirSyncCalls.mock.calls.filter(
      ([listed]) => path.resolve(String(listed)) === directory,
    ).length;
    readdirSyncCalls.mockRestore();

    // Counted rather than timed, so a slow or loaded machine cannot fail it:
    // the listing's own stretches of 512 entries are pinned in
    // chat-trash-proof.test.ts.
    expect(drained).toMatchObject({ drainedQuarantines: count, stopReason: "backlog_empty" });
    expect(state.historyDrops).toHaveLength(count);
    expect(listedSynchronously).toBe(0);
    expect(listings).toBe(1);
    for (let index = 1; index < count; index += 1) {
      expect(ticksAtDrops[index]).toBeGreaterThan(ticksAtDrops[index - 1]);
    }
  });

  it("keeps the history indexes of a removal whose session is referenced again before its batch confirms it", async () => {
    const directory = createDirectoryTree();
    const { storeRows, proofs, keys } = expiredBacklog(2, "rereferenced");
    const state = harness({ directory, storeRows, proofByKey: proofs });
    // While the batch runs on, a writer lists the first session in the
    // catalogue again.
    const relisted = new Set<string>();
    const deleteMetadataExact = state.dependencies.deleteMetadataExact;
    state.dependencies.deleteMetadataExact = (sessionKey, ...rest) => {
      if (sessionKey === keys[1]) relisted.add(keys[0]);
      return deleteMetadataExact(sessionKey, ...rest);
    };
    const captureMetadataIdentity = state.dependencies.captureMetadataIdentity;
    state.dependencies.captureMetadataIdentity = (sessionKey) =>
      relisted.has(sessionKey)
        ? {
            catalogue: {
              sessionId: "a-new-generation",
              agentId: "passthrough",
              updatedAt: new Date(NOW).toISOString(),
              deletedAt: null,
            },
            trash: null,
            childCount: 0,
          }
        : captureMetadataIdentity(sessionKey);

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(result).toMatchObject({ expiredCandidates: 2, removed: 2, deferred: 0 });
    expect(state.historyDrops).toEqual([["rereferenced-generation-1"]]);
  });
});

/**
 * The state directory was renamed twice under live installs, each older name
 * left behind as a symlink: on mai ~/.easy and ~/.openclaw point at ~/.1p. A
 * quarantine made before a rename names its paths under the old name, while
 * the reaper walks the realpath. Such a manifest drains exactly as one written
 * under the canonical spelling, and every refusal holds under either (#10).
 */
describe("quarantines whose manifests name an old spelling of the state directory (#10)", () => {
  const OLD_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const NEW_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

  function renamedStateDirectory() {
    // Realpathed, so the directory the reaper walks is the fixture's own.
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-renamed-")));
    temporaryDirectories.push(root);
    const home = path.join(root, "home");
    const sessions = path.join("agents", "passthrough", "sessions");
    const real = path.join(home, ".1p", sessions);
    mkdirSync(real, { recursive: true });
    writeFileSync(path.join(real, ".keep"), "");
    // The old name as the rename left it: a relative link beside the new one.
    symlinkSync(".1p", path.join(home, ".easy"));
    // Not the store under any spelling: a directory of its own, and a link to it.
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, path.join(home, ".elsewhere"));
    return {
      home,
      real,
      old: path.join(home, ".easy", sessions),
      outside: [elsewhere, path.join(home, ".elsewhere")],
    };
  }

  /** A transcript an earlier build moved aside, with the paths its manifest names spelled under `spelling`. */
  function movedAside(params: {
    real: string;
    spelling: string;
    name: string;
    generationId?: string;
    originalName?: string;
  }) {
    const generationId = params.generationId ?? OLD_ID;
    const fileName = `.passthrough-reaper-${params.name}.quarantine`;
    const quarantinePath = transcript(path.join(params.real, fileName), generationId);
    const stat = statSync(quarantinePath);
    const originalName = params.originalName ?? `${generationId}.jsonl`;
    return {
      generationId,
      quarantinePath,
      manifestPath: `${quarantinePath}.json`,
      spelledQuarantinePath: path.join(params.spelling, fileName),
      originalPath: path.join(params.real, originalName),
      spelledOriginalPath: path.join(params.spelling, originalName),
      observation: { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino },
    };
  }

  function withOtherCandidates(snapshot: ChatTrashProofSnapshotV1, otherCandidates: string[]) {
    return {
      ...snapshot,
      generations: snapshot.generations.map((generation) => ({
        ...generation,
        candidatePaths: [...generation.candidatePaths, ...otherCandidates],
      })),
    };
  }

  /**
   * Its manifest, as the earlier build wrote it. `cleanup` makes it the one
   * that owns the proof; `otherCandidates` are candidate paths the proof also
   * names, as the minter adds the legacy `<configHome>/sessions` one to each.
   */
  function writeManifest(
    quarantine: ReturnType<typeof movedAside>,
    params: {
      observedAtMs: number;
      cleanup?: { variants: string[]; siblings: string[]; otherCandidates?: string[] };
    },
  ): string {
    const sessionKey = `agent:passthrough:openai:${quarantine.generationId}`;
    const cleanup = params.cleanup && {
      proof: withOtherCandidates(
        proof({
          key: sessionKey,
          currentId: quarantine.generationId,
          generations: [
            {
              sessionId: quarantine.generationId,
              variants: params.cleanup.variants.map((variant) => ({
                path: variant,
                kind: variant.includes(".deleted.") ? ("deleted" as const) : ("live" as const),
              })),
            },
          ],
        }),
        params.cleanup.otherCandidates ?? [],
      ),
      siblingQuarantinePaths: params.cleanup.siblings,
    };
    writeFileSync(
      quarantine.manifestPath,
      JSON.stringify({
        version: 1,
        sessionKey,
        generationId: quarantine.generationId,
        originalPath: quarantine.spelledOriginalPath,
        observedAtMs: params.observedAtMs,
        revalidations: 0,
        failures: 0,
        observation: quarantine.observation,
        ...(cleanup ? { cleanup } : {}),
      }),
    );
    return sessionKey;
  }

  function drainingHarness(real: string, at: number) {
    const state = harness({ directory: real, proofByKey: new Map() });
    state.dependencies.now = () => at;
    state.dependencies.captureMetadataIdentity = noMetadata;
    return state;
  }

  it.runIf(process.platform !== "win32")(
    "drains a mature quarantine whose manifest names the old spelling, and removes its transcript",
    async () => {
      const store = renamedStateDirectory();
      const quarantine = movedAside({ real: store.real, spelling: store.old, name: "renamed" });
      writeManifest(quarantine, {
        observedAtMs: NOW,
        cleanup: { variants: [quarantine.spelledOriginalPath], siblings: [quarantine.spelledQuarantinePath] },
      });
      const state = drainingHarness(store.real, NOW + 3 * HOUR_MS);

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(result).toMatchObject({
        drainedQuarantines: 1,
        undrainedQuarantines: 0,
        stopReason: "backlog_empty",
      });
      expect(existsSync(quarantine.quarantinePath)).toBe(false);
      expect(existsSync(quarantine.manifestPath)).toBe(false);
      expect(readdirSync(store.real)).toEqual([".keep"]);
      expect(state.historyDrops).toEqual([[OLD_ID]]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "waits for a sibling spelled under the old name while its manifest exists, and drains once it has gone",
    async () => {
      const store = renamedStateDirectory();
      const drainAt = NOW + 3 * HOUR_MS;
      // Two variants of one generation moved aside together: the deleted
      // archive first, then the live transcript, which owns the cleanup.
      const sibling = movedAside({
        real: store.real,
        spelling: store.old,
        name: "a-deleted",
        originalName: `${OLD_ID}.jsonl.deleted.1784000000000`,
      });
      const owner = movedAside({ real: store.real, spelling: store.old, name: "b-live" });
      writeManifest(sibling, { observedAtMs: drainAt - 10 * MINUTE_MS });
      writeManifest(owner, {
        observedAtMs: NOW,
        cleanup: {
          variants: [sibling.spelledOriginalPath, owner.spelledOriginalPath],
          siblings: [sibling.spelledQuarantinePath, owner.spelledQuarantinePath],
        },
      });
      const everyFile = [sibling, owner].flatMap(({ quarantinePath, manifestPath }) => [
        quarantinePath,
        manifestPath,
      ]);

      // The sibling is still inside its grace, so its manifest is there.
      const waiting = drainingHarness(store.real, drainAt);
      const first = await reapPassthroughSessionsOnce(waiting.log, waiting.dependencies);

      expect(first).toMatchObject({ drainedQuarantines: 0, undrainedQuarantines: 1 });
      expect(everyFile.filter((file) => existsSync(file))).toEqual(everyFile);
      expect(waiting.historyDrops).toEqual([]);

      // Past the sibling's grace it drains, and the owner after it in the same run.
      const draining = drainingHarness(store.real, drainAt + 3 * HOUR_MS);
      const second = await reapPassthroughSessionsOnce(draining.log, draining.dependencies);

      expect(second).toMatchObject({ drainedQuarantines: 2, undrainedQuarantines: 0 });
      expect(readdirSync(store.real)).toEqual([".keep"]);
      expect(draining.historyDrops).toEqual([[OLD_ID]]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "still refuses a sibling that is outside the store under every spelling",
    async () => {
      const store = renamedStateDirectory();
      // One manifest for each way out: the outside directory by its own name,
      // and through a link. Each lists its own quarantine first, under the old
      // name, so the refusal cannot hide behind a wait on itself.
      const refused = store.outside.map((outside, index) => {
        const quarantine = movedAside({
          real: store.real,
          spelling: store.old,
          name: `outside-${index}`,
          generationId: index === 0 ? OLD_ID : NEW_ID,
        });
        writeManifest(quarantine, {
          observedAtMs: NOW,
          cleanup: {
            variants: [quarantine.spelledOriginalPath],
            siblings: [
              quarantine.spelledQuarantinePath,
              path.join(outside, `.passthrough-reaper-elsewhere-${index}.quarantine`),
            ],
          },
        });
        return quarantine;
      });
      const state = drainingHarness(store.real, NOW + 3 * HOUR_MS);

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(result).toMatchObject({ drainedQuarantines: 0, undrainedQuarantines: 2 });
      // Preserved: each transcript stays aside, and its manifest is retired.
      for (const quarantine of refused) {
        expect(existsSync(quarantine.quarantinePath)).toBe(true);
        expect(existsSync(quarantine.manifestPath)).toBe(false);
      }
      expect(readdirSync(store.real).filter((name) => name.endsWith(".preserved"))).toHaveLength(2);
      expect(state.historyDrops).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "restores a quarantine whose session is referenced again to the canonical original path",
    async () => {
      const store = renamedStateDirectory();
      const quarantine = movedAside({ real: store.real, spelling: store.old, name: "owned" });
      const sessionKey = writeManifest(quarantine, {
        observedAtMs: NOW,
        cleanup: { variants: [quarantine.spelledOriginalPath], siblings: [quarantine.spelledQuarantinePath] },
      });
      const state = drainingHarness(store.real, NOW + 3 * HOUR_MS);
      // A live writer holds the session again, so it is owed its transcript back.
      state.store.set(sessionKey, { sessionId: OLD_ID, updatedAt: LIVE_AT });
      // While the old name points at the store both spellings land in one
      // place. It moves on to another directory as the drain reads the Store,
      // after the manifest was read: the restore must go where the store is.
      const decoy = path.join(store.home, ".decoy", "agents", "passthrough", "sessions");
      mkdirSync(decoy, { recursive: true });
      const readStoreEntry = state.dependencies.readStoreEntry;
      let moved = false;
      state.dependencies.readStoreEntry = (storePath, key) => {
        if (!moved) {
          moved = true;
          const next = path.join(store.home, ".easy-next");
          symlinkSync(".decoy", next);
          renameSync(next, path.join(store.home, ".easy"));
        }
        return readStoreEntry(storePath, key);
      };

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

      expect(moved).toBe(true);
      expect(result).toMatchObject({ drainedQuarantines: 0, undrainedQuarantines: 1 });
      expect(readFileSync(quarantine.originalPath, "utf8")).toContain(OLD_ID);
      expect(existsSync(quarantine.quarantinePath)).toBe(false);
      expect(existsSync(quarantine.manifestPath)).toBe(false);
      expect(readdirSync(decoy)).toEqual([]);
      expect(state.historyDrops).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "confirms an old-spelled proof against the batch's one listing, under the walked directory's spelling",
    async () => {
      const store = renamedStateDirectory();
      // Drained in one batch: a quarantine an earlier build made under the old
      // name, and one made under the canonical name.
      const old = movedAside({ real: store.real, spelling: store.old, name: "old", generationId: OLD_ID });
      const current = movedAside({
        real: store.real,
        spelling: store.real,
        name: "current",
        generationId: NEW_ID,
      });
      for (const quarantine of [old, current]) {
        writeManifest(quarantine, {
          observedAtMs: NOW,
          cleanup: { variants: [quarantine.spelledOriginalPath], siblings: [quarantine.spelledQuarantinePath] },
        });
      }
      const state = drainingHarness(store.real, NOW + 3 * HOUR_MS);
      // The real absence check, against its real listing.
      state.dependencies.verifyAbsence = verifyCapturedChatTrashGenerationsAbsent;
      const listedDirectories: string[][] = [];
      state.dependencies.prepareAbsenceCheck = async (snapshots) => {
        const listing = await prepareChatTrashAbsenceCheck(snapshots);
        listedDirectories.push([...listing.namesByDirectory.keys()]);
        return listing;
      };
      const readdirSyncCalls = vi.spyOn(fs, "readdirSync");

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
      const listedSynchronously = readdirSyncCalls.mock.calls.filter(([directory]) =>
        [store.real, store.old].includes(path.resolve(String(directory))),
      ).length;
      readdirSyncCalls.mockRestore();

      expect(result).toMatchObject({ drainedQuarantines: 2, undrainedQuarantines: 0 });
      expect(state.historyDrops.flat().toSorted()).toEqual([OLD_ID, NEW_ID]);
      // One listing, of one directory, under the spelling the walk uses.
      expect(listedDirectories).toEqual([[store.real]]);
      expect(listedSynchronously).toBe(0);
    },
  );

  it.runIf(process.platform !== "win32")(
    "asks the filesystem about the store once for an old-spelled manifest, and not at all for a canonical one",
    async () => {
      const store = renamedStateDirectory();
      // The candidate every proof also names, which is never inside the store.
      const legacy = path.join(store.home, ".1p", "sessions");
      const current = movedAside({
        real: store.real,
        spelling: store.real,
        name: "current",
        generationId: NEW_ID,
      });
      const old = movedAside({ real: store.real, spelling: store.old, name: "old", generationId: OLD_ID });
      for (const quarantine of [current, old]) {
        writeManifest(quarantine, {
          observedAtMs: NOW,
          cleanup: {
            variants: [quarantine.spelledOriginalPath],
            siblings: [quarantine.spelledQuarantinePath],
            otherCandidates: [path.join(legacy, `${quarantine.generationId}.jsonl`)],
          },
        });
      }
      const state = drainingHarness(store.real, NOW + 3 * HOUR_MS);
      // The real absence check, so every probe in the run is the code's own.
      state.dependencies.prepareAbsenceCheck = prepareChatTrashAbsenceCheck;
      state.dependencies.verifyAbsence = verifyCapturedChatTrashGenerationsAbsent;
      const realpathSyncCalls = vi.spyOn(fs, "realpathSync");
      const existsSyncCalls = vi.spyOn(fs, "existsSync");

      const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);
      const asked = (calls: unknown[][]) =>
        calls
          .map(([target]) => path.resolve(String(target)))
          .filter((target) => target === store.home || target.startsWith(`${store.home}${path.sep}`));
      const realpathed = asked(realpathSyncCalls.mock.calls);
      const probed = asked(existsSyncCalls.mock.calls);
      realpathSyncCalls.mockRestore();
      existsSyncCalls.mockRestore();

      expect(result).toMatchObject({ drainedQuarantines: 2, undrainedQuarantines: 0 });
      expect(state.historyDrops.flat().toSorted()).toEqual([OLD_ID, NEW_ID]);
      // One fallback, for the directory the old-spelled originalPath is in:
      // the store directory and the old name, each resolved once.
      expect(realpathed).toEqual([store.real, store.old]);
      expect(new Set(probed)).toEqual(new Set([store.real, store.old]));
    },
  );
});

// ---------------------------------------------------------------------------
// #10, the operator's retention decisions of 2026-10-18: one-off API sessions
// keep six hours, preserved quarantines go seven days after they were
// preserved, and orphan transcripts seven days after they last changed.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * HOUR_MS;

describe("one-off passthrough sessions keep six hours of inactivity (#10)", () => {
  const ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const OTHER_ID = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
  const oneOffKey = (index: number) => `agent:passthrough:openai:${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`;

  it("gives six hours only to the namespaces that are one request per session or that nobody can continue", () => {
    const keys = [
      `agent:passthrough:openai:${ID}`,
      `agent:passthrough:openai:${ID}:proxy:${OTHER_ID}`,
      `agent:passthrough:openresponses:${ID}`,
      "agent:passthrough:prepared-task:lint-record-7-challenge",
      `agent:passthrough:prepared-task:${ID}-3`,
      `agent:passthrough:auto-title:${ID}`,
      `agent:passthrough:summarise-file:${ID}`,
      "agent:passthrough:test:openai/gpt-test-model",
      // Seventy-two hours: a caller's own conversation, a flow call that can
      // resume, a key a caller named, and anything not proven.
      "agent:passthrough:openai-user:fold",
      `agent:passthrough:openai-user:fold:proxy:${ID}`,
      "agent:passthrough:openresponses-user:an-app",
      "agent:passthrough:flow-runtime:run-1:call-2",
      "agent:passthrough:openai:fold-summary",
      `agent:passthrough:openai:${ID.toUpperCase()}`,
      `agent:passthrough:openai:${ID}:extra`,
      "agent:passthrough:openresponses:conversation-1",
      "agent:passthrough:telegram:dm:12345",
      "agent:passthrough:main",
      // Never: the operator's own chat, and another agent's key.
      `agent:passthrough:aa:${ID}`,
      `agent:main:openai:${ID}`,
    ];
    const six = 6 * HOUR_MS;
    const seventyTwo = 72 * HOUR_MS;

    expect(Object.fromEntries(keys.map((key) => [key, passthroughRetentionMs(key)]))).toEqual({
      [keys[0]]: six,
      [keys[1]]: six,
      [keys[2]]: six,
      [keys[3]]: six,
      [keys[4]]: six,
      [keys[5]]: six,
      [keys[6]]: six,
      [keys[7]]: six,
      [keys[8]]: seventyTwo,
      [keys[9]]: seventyTwo,
      [keys[10]]: seventyTwo,
      [keys[11]]: seventyTwo,
      [keys[12]]: seventyTwo,
      [keys[13]]: seventyTwo,
      [keys[14]]: seventyTwo,
      [keys[15]]: seventyTwo,
      [keys[16]]: seventyTwo,
      [keys[17]]: seventyTwo,
      [keys[18]]: null,
      [keys[19]]: null,
    });
    expect(PASSTHROUGH_REAPER_BOUNDS).toMatchObject({ retentionMs: seventyTwo, oneOffRetentionMs: six });
  });

  it("removes a one-off Store row just past six hours and keeps one just inside, and every other namespace to 72 hours", async () => {
    const directory = createDirectoryTree();
    const rows: Array<[key: string, updatedAt: number]> = [
      [oneOffKey(1), NOW - 6 * HOUR_MS + 1],
      [oneOffKey(2), NOW - 6 * HOUR_MS - 1],
      ["agent:passthrough:openai-user:fold", NOW - 6 * HOUR_MS - 1],
      ["agent:passthrough:flow-runtime:run-1:call-2", NOW - 72 * HOUR_MS + 1],
      ["agent:passthrough:openai-user:gone", NOW - 72 * HOUR_MS - 1],
    ];
    const state = harness({
      directory,
      storeRows: rows.map(([key, updatedAt], index) => [key, { sessionId: `one-off-${index}`, updatedAt }]),
      proofByKey: new Map(
        rows.map(([key], index) => [key, proof({ key, currentId: `one-off-${index}`, lineageStatus: "current_absent" })]),
      ),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect([...state.store.keys()].toSorted()).toEqual(
      [oneOffKey(1), "agent:passthrough:openai-user:fold", "agent:passthrough:flow-runtime:run-1:call-2"].toSorted(),
    );
    expect(result).toMatchObject({ expiredCandidates: 2, removed: 2, removedOneOff: 1, deferred: 0 });
  });

  it("judges catalogue-only rows by the same six hours", async () => {
    const directory = createDirectoryTree();
    const rows: Array<[key: string, updatedAt: number]> = [
      [oneOffKey(3), NOW - 6 * HOUR_MS + 1],
      [oneOffKey(4), NOW - 6 * HOUR_MS - 1],
      ["agent:passthrough:openai-user:catalogue", NOW - 6 * HOUR_MS - 1],
    ];
    const state = harness({
      directory,
      catalogueRows: rows.map(([sessionKey, updatedAt], index) => ({
        sessionKey,
        sessionId: `catalogue-one-off-${index}`,
        agentId: "passthrough",
        updatedAt: new Date(updatedAt).toISOString(),
      })),
      proofByKey: new Map(
        rows.map(([key], index) => [
          key,
          proof({ key, currentId: `catalogue-one-off-${index}`, lineageStatus: "current_absent" }),
        ]),
      ),
    });

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(state.metadataDeletes.map(([key]) => key)).toEqual([oneOffKey(4)]);
    expect(result).toMatchObject({ removed: 1, removedOneOff: 1 });
  });

  it("keeps a one-off session in Trash for 72 hours, since a person put it there", async () => {
    const directory = createDirectoryTree();
    const trashed = oneOffKey(5);
    const untrashed = oneOffKey(6);
    const updatedAt = NOW - 7 * HOUR_MS;
    const state = harness({
      directory,
      storeRows: [
        [trashed, { sessionId: "trashed-generation", updatedAt }],
        [untrashed, { sessionId: "untrashed-generation", updatedAt }],
      ],
      proofByKey: new Map([
        [trashed, proof({ key: trashed, currentId: "trashed-generation", lineageStatus: "current_absent" })],
        [untrashed, proof({ key: untrashed, currentId: "untrashed-generation", lineageStatus: "current_absent" })],
      ]),
    });
    const captureMetadataIdentity = state.dependencies.captureMetadataIdentity;
    state.dependencies.captureMetadataIdentity = (sessionKey) =>
      sessionKey === trashed
        ? {
            catalogue: null,
            trash: {
              parentKey: null,
              deletedAt: new Date(NOW - 10 * HOUR_MS).toISOString(),
              snapshotVersion: 1,
              snapshotJson: "{}",
              agentId: "passthrough",
              sessionKey: trashed,
              currentSessionId: "trashed-generation",
              malformed: false,
            },
            childCount: 0,
          }
        : captureMetadataIdentity(sessionKey);

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    // The control goes at seven hours; the trashed twin stays.
    expect(state.store.has(untrashed)).toBe(false);
    expect(state.store.has(trashed)).toBe(true);
    expect(result).toMatchObject({ removed: 1, removedOneOff: 1 });
  });

  it("keeps 72 hours for a one-off session a person has written in, pinned, archived, titled or filed", async () => {
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const db = getChatCatalogDb();
    const sevenHours = NOW - 7 * HOUR_MS;
    const longAgo = NOW - 72 * HOUR_MS - 1;
    // Each kind of mark on a session seven hours idle, a control with none, a
    // project that is only the default one, and a person's turn 72 hours ago.
    const cases: Array<{
      kind: string;
      updatedAt: number;
      catalogue?: Record<string, string | number>;
      project?: string;
      storeTitleSource?: string;
      removed: boolean;
    }> = [
      { kind: "control", updatedAt: sevenHours, catalogue: {}, removed: true },
      {
        kind: "wrote",
        updatedAt: sevenHours,
        catalogue: { lastExternalUserAt: new Date(sevenHours).toISOString() },
        removed: false,
      },
      { kind: "pinned", updatedAt: sevenHours, catalogue: { isPinned: 1 }, removed: false },
      { kind: "archived", updatedAt: sevenHours, catalogue: { isArchived: 1 }, removed: false },
      { kind: "titled", updatedAt: sevenHours, catalogue: { titleSource: "user" }, removed: false },
      { kind: "filed", updatedAt: sevenHours, catalogue: {}, project: "a-person-s-project", removed: false },
      {
        kind: "defaultProject",
        updatedAt: sevenHours,
        catalogue: {},
        project: "00000000-0000-0000-0000-000000000000",
        removed: true,
      },
      { kind: "storeTitled", updatedAt: sevenHours, storeTitleSource: "user", removed: false },
      { kind: "autoTitled", updatedAt: sevenHours, storeTitleSource: "auto", removed: true },
      {
        kind: "wroteLongAgo",
        updatedAt: longAgo,
        catalogue: { lastExternalUserAt: new Date(longAgo).toISOString() },
        removed: true,
      },
    ];
    const keyOf = (index: number) => oneOffKey(20 + index);
    const at = new Date(NOW).toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    ).run("a-person-s-project", "A person's project", at, at);
    db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    ).run("00000000-0000-0000-0000-000000000000", "Default Project", at, at);
    cases.forEach((entry, index) => {
      const updatedAtIso = new Date(entry.updatedAt).toISOString();
      if (entry.catalogue) {
        const columns = ["sessionKey", "sessionId", "agentId", "createdAt", "updatedAt", ...Object.keys(entry.catalogue)];
        db.prepare(
          `INSERT INTO session_index (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        ).run(keyOf(index), `marked-${index}`, "passthrough", updatedAtIso, updatedAtIso, ...Object.values(entry.catalogue));
      }
      if (entry.project) {
        db.prepare(`INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)`).run(
          keyOf(index),
          entry.project,
          updatedAtIso,
        );
      }
    });
    const state = harness({
      directory,
      storeRows: cases.map((entry, index) => [
        keyOf(index),
        {
          sessionId: `marked-${index}`,
          updatedAt: entry.updatedAt,
          ...(entry.storeTitleSource ? { title: "A title", titleSource: entry.storeTitleSource } : {}),
        },
      ]),
      proofByKey: new Map(
        cases.map((_, index) => [
          keyOf(index),
          proof({ key: keyOf(index), currentId: `marked-${index}`, lineageStatus: "current_absent" }),
        ]),
      ),
    });
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    for (const [index, entry] of cases.entries()) {
      expect({ kind: entry.kind, removed: !state.store.has(keyOf(index)) }).toEqual({
        kind: entry.kind,
        removed: entry.removed,
      });
    }
    // The control, the default project and the auto title went at six hours;
    // the turn 72 hours ago went at 72.
    expect(result).toMatchObject({ removed: 4, removedOneOff: 3, deferred: 0 });
  });

  it("keeps 72 hours for a one-off session whose transcripts record a person's turn, though 1p.db has lost it", async () => {
    // The catalogue's lastExternalUserAt is gone, as on a row an adopt or a
    // chat import made again: 1p.db shows nothing a person did to any of these.
    const directory = createDirectoryTree();
    const sevenHours = NOW - 7 * HOUR_MS;
    const longAgo = NOW - 72 * HOUR_MS - 1;
    const app = { kind: "external_user", sourceChannel: "openai-http", app: { name: "Fold" } };
    const person = { kind: "external_user", sourceChannel: "webchat" };
    const line = (record: Record<string, unknown>) => JSON.stringify(record);
    const user = (provenance?: Record<string, unknown>) =>
      line({
        type: "message",
        id: "u",
        message: { role: "user", content: [{ type: "text", text: "Summarise this file" }], ...(provenance ? { provenance } : {}) },
      });
    const reply = line({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } });
    const steered = line({
      type: "custom_message",
      customType: MID_TURN_MESSAGE_CUSTOM_TYPE,
      details: { displayText: "and keep it short", inputProvenance: person },
    });
    const cases: Array<{ kind: string; at: number; lines: string[]; archive?: string[]; removed: boolean }> = [
      { kind: "appOnly", at: sevenHours, lines: [user(app), reply], removed: true },
      { kind: "personReplied", at: sevenHours, lines: [user(app), reply, user(person), reply], removed: false },
      { kind: "personSteered", at: sevenHours, lines: [user(app), steered, reply], removed: false },
      { kind: "personInArchive", at: sevenHours, lines: [user(app), reply], archive: [user(person)], removed: false },
      { kind: "unattributed", at: sevenHours, lines: [user(), reply], removed: true },
      { kind: "platform", at: sevenHours, lines: [user({ kind: "internal_system", sourceChannel: "flow" }), reply], removed: true },
      {
        kind: "tooLargeToRead",
        at: sevenHours,
        lines: [user(app), line({ type: "message", id: "pad", padding: "x".repeat(PASSTHROUGH_REAPER_BOUNDS.personTurnReadMaxBytes) })],
        removed: false,
      },
      { kind: "personLongAgo", at: longAgo, lines: [user(person), reply], removed: true },
    ];
    const keyOf = (index: number) => oneOffKey(40 + index);
    const idOf = (index: number) => `${String(40 + index).padStart(8, "0")}-1111-4000-8000-000000000000`;
    const transcriptOf = (index: number) => path.join(directory, `${idOf(index)}.jsonl`);
    const archiveOf = (index: number) => `${transcriptOf(index)}.deleted.${NOW - 8 * HOUR_MS}`;
    cases.forEach((entry, index) => {
      const header = line({ type: "session", id: idOf(index), timestamp: "2026-07-01T00:00:00Z" });
      writeFileSync(transcriptOf(index), `${[header, ...entry.lines].join("\n")}\n`);
      utimesSync(transcriptOf(index), entry.at / 1_000, entry.at / 1_000);
      if (entry.archive) {
        writeFileSync(archiveOf(index), `${[header, ...entry.archive].join("\n")}\n`);
        utimesSync(archiveOf(index), entry.at / 1_000, entry.at / 1_000);
      }
    });
    const state = harness({
      directory,
      storeRows: cases.map((entry, index) => [keyOf(index), { sessionId: idOf(index), updatedAt: entry.at }]),
      proofByKey: new Map(
        cases.map((entry, index) => [
          keyOf(index),
          // Ambiguous, so no file is removed: what is judged is the session.
          proof({
            key: keyOf(index),
            currentId: idOf(index),
            lineageStatus: "ambiguous",
            generations: [
              {
                sessionId: idOf(index),
                variants: [
                  { path: transcriptOf(index), kind: "live" as const, mtimeMs: entry.at },
                  ...(entry.archive ? [{ path: archiveOf(index), kind: "deleted" as const, mtimeMs: entry.at }] : []),
                ],
              },
            ],
          }),
        ]),
      ),
    });
    const read: string[] = [];
    const readTextFile = state.dependencies.readTextFile;
    state.dependencies.readTextFile = (filePath) => {
      read.push(filePath);
      return readTextFile(filePath);
    };

    const result = await reapPassthroughSessionsOnce(state.log, state.dependencies);

    for (const [index, entry] of cases.entries()) {
      expect({ kind: entry.kind, removed: !state.store.has(keyOf(index)) }).toEqual({
        kind: entry.kind,
        removed: entry.removed,
      });
    }
    expect(result).toMatchObject({ removed: 4, removedOneOff: 4, deferred: 0 });
    // Past 72 hours either cutoff removes it, so its transcript is not read;
    // nor is one too large to read.
    const longAgoIndex = cases.findIndex((entry) => entry.kind === "personLongAgo");
    const tooLargeIndex = cases.findIndex((entry) => entry.kind === "tooLargeToRead");
    expect(read).not.toContain(transcriptOf(longAgoIndex));
    expect(read).not.toContain(transcriptOf(tooLargeIndex));
    expect(read).toContain(archiveOf(cases.findIndex((entry) => entry.kind === "personInArchive")));
  });

  it("keeps a one-off session a person pins, archives, titles, files or trashes while its run is under way", async () => {
    // None of these marks moves a time the deletes compare, so each is made
    // where the run awaits something: while it captures the proofs, after it
    // read 1p.db and before it chose six hours, and while its Store delete
    // waits for the store lock, after the run's last look at 1p.db before it
    // deletes anything.
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    const db = getChatCatalogDb();
    const sevenHours = new Date(NOW - 7 * HOUR_MS).toISOString();
    const at = new Date(NOW).toISOString();
    db.prepare(`INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(
      "a-person-s-project",
      "A person's project",
      at,
      at,
    );
    const catalogueRow = db.prepare(`SELECT isPinned, isArchived, titleSource FROM session_index WHERE sessionKey = ?`);
    const readRow = (key: string) =>
      catalogueRow.get(key) as { isPinned: number; isArchived: number; titleSource: string | null } | undefined;
    // Each mark as its writer makes it, and how to see it is still there.
    const marks = {
      pinned: {
        make: (key: string) => {
          sessionIndexSetPinned(key, true);
        },
        still: (key: string) => readRow(key)?.isPinned === 1,
      },
      archived: {
        make: (key: string) => {
          sessionIndexSetArchivedMany([key], true);
        },
        still: (key: string) => readRow(key)?.isArchived === 1,
      },
      titled: {
        make: (key: string) => {
          db.prepare(`UPDATE session_index SET title = 'A title', titleSource = 'user' WHERE sessionKey = ?`).run(key);
        },
        still: (key: string) => readRow(key)?.titleSource === "user",
      },
      filed: {
        make: (key: string) => {
          db.prepare(`INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)`).run(
            key,
            "a-person-s-project",
            at,
          );
        },
        still: (key: string) =>
          db.prepare(`SELECT 1 FROM session_projects WHERE session_key = ? AND project_id = ?`).get(
            key,
            "a-person-s-project",
          ) !== undefined,
      },
      trashed: {
        make: (key: string, sessionId: string) => {
          db.prepare(
            `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
             VALUES ('chat', ?, 'default', ?, 1, ?)`,
          ).run(key, at, JSON.stringify({ sessionKey: key, agentId: "passthrough", currentSessionId: sessionId }));
        },
        still: (key: string) =>
          db.prepare(`SELECT 1 FROM trash_index WHERE entityType = 'chat' AND entityKey = ?`).get(key) !== undefined,
      },
    };
    type Mark = keyof typeof marks;
    const moments = ["capture", "storeDelete"] as const;
    const cases: Array<{ kind: string; mark?: Mark; moment?: (typeof moments)[number] }> = [
      { kind: "control" },
      ...moments.flatMap((moment) =>
        (Object.keys(marks) as Mark[]).map((mark) => ({ kind: `${mark}:${moment}`, mark, moment })),
      ),
    ];
    const keyOf = (index: number) => oneOffKey(60 + index);
    const idOf = (index: number) => `marked-late-${index}`;
    cases.forEach((_, index) => {
      db.prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, 'passthrough', ?, ?)`,
      ).run(keyOf(index), idOf(index), sevenHours, sevenHours);
    });
    const state = harness({
      directory,
      storeRows: cases.map((_, index) => [keyOf(index), { sessionId: idOf(index), updatedAt: NOW - 7 * HOUR_MS }]),
      proofByKey: new Map(
        cases.map((_, index) => [
          keyOf(index),
          proof({ key: keyOf(index), currentId: idOf(index), lineageStatus: "current_absent" }),
        ]),
      ),
    });
    const markAt = (moment: (typeof moments)[number], key: string) => {
      const index = cases.findIndex((_, candidate) => keyOf(candidate) === key);
      const entry = cases[index];
      if (entry?.mark && entry.moment === moment) {
        marks[entry.mark].make(key, idOf(index));
      }
    };
    const {
      captureMetadataIdentity: _useDefaultIdentityGuard,
      deleteMetadataExact: _useDefaultMetadataDelete,
      ...overrides
    } = state.dependencies;
    const prepareProofCapture = overrides.prepareProofCapture;
    overrides.prepareProofCapture = async (captureParams) => {
      await prepareProofCapture(captureParams);
      markAt("capture", captureParams.sessionKey);
    };
    const storeDeletes: string[] = [];
    const deleteStoreEntry = overrides.deleteStoreEntry;
    overrides.deleteStoreEntry = async (storePath, sessionKey, expectation) => {
      storeDeletes.push(sessionKey);
      const removed = await deleteStoreEntry(storePath, sessionKey, expectation);
      markAt("storeDelete", sessionKey);
      return removed;
    };

    const result = await reapPassthroughSessionsOnce(state.log, overrides);

    for (const [index, entry] of cases.entries()) {
      const key = keyOf(index);
      expect({
        kind: entry.kind,
        store: state.store.has(key),
        catalogue: readRow(key) !== undefined,
        marked: entry.mark ? marks[entry.mark].still(key) : null,
        storeDeleteTried: storeDeletes.includes(key),
      }).toEqual({
        kind: entry.kind,
        store: entry.mark !== undefined,
        catalogue: entry.mark !== undefined,
        marked: entry.mark ? true : null,
        // A mark made while the proofs were captured is seen before anything
        // is deleted; one made during the Store delete puts the row back.
        storeDeleteTried: entry.moment !== "capture",
      });
    }
    expect(result).toMatchObject({ removed: 1, removedOneOff: 1, deferred: 0 });
  });

  it("keeps a one-off session a person titles in the Store while its delete waits, and reads a corrupt row's title", async () => {
    // Real sessions.db and 1p.db. A title is written straight to the Store's
    // title columns, as the store lock's title write does before its 1p.db
    // mirror, so only the Store shows it.
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    try {
      const storePath = path.join(directory, "sessions.json");
      const sevenHours = NOW - 7 * HOUR_MS;
      const longAgo = NOW - 72 * HOUR_MS - 1;
      const cases: Array<{
        kind: string;
        at: number;
        corrupt?: boolean;
        titled?: "user";
        titledBeforeDelete?: "user" | "auto";
        removed: boolean;
      }> = [
        { kind: "control", at: sevenHours, removed: true },
        { kind: "titledBeforeDelete", at: sevenHours, titledBeforeDelete: "user", removed: false },
        { kind: "autoTitledBeforeDelete", at: sevenHours, titledBeforeDelete: "auto", removed: true },
        { kind: "corruptControl", at: sevenHours, corrupt: true, removed: true },
        { kind: "corruptTitled", at: sevenHours, corrupt: true, titled: "user", removed: false },
        // Judged by 72 hours from the start, so its title does not keep it for good.
        { kind: "corruptTitledLongAgo", at: longAgo, corrupt: true, titled: "user", removed: true },
        { kind: "corruptTitledBeforeDelete", at: sevenHours, corrupt: true, titledBeforeDelete: "user", removed: false },
      ];
      const keyOf = (index: number) => oneOffKey(80 + index);
      const idOf = (index: number) => `store-titled-${index}`;
      for (const [index, entry] of cases.entries()) {
        await SessionStore.upsert(storePath, keyOf(index), { sessionId: idOf(index), updatedAt: entry.at } as never);
        if (entry.titled) {
          dbSetTitle({ storePath, sessionKey: keyOf(index), title: "A title", source: entry.titled });
        }
      }
      // A data_json that does not read as an entry, on a row the store has
      // already migrated, so it stays a live corrupt row with its title
      // columns as they are. It is JSON, an array, since the store's indexes
      // parse data_json.
      const { DatabaseSync } = requireNodeSqlite();
      const raw = new DatabaseSync(path.join(root, "sessions.db"));
      for (const [index, entry] of cases.entries()) {
        if (entry.corrupt) {
          raw
            .prepare(`UPDATE sessions SET data_json = '[]', updated_at = ? WHERE agent_id = 'passthrough' AND session_key = ?`)
            .run(entry.at, keyOf(index));
        }
      }
      raw.close();
      const state = harness({
        directory,
        proofByKey: new Map(
          cases.map((_, index) => [
            keyOf(index),
            proof({ key: keyOf(index), currentId: idOf(index), lineageStatus: "current_absent" }),
          ]),
        ),
      });
      const {
        listStoreRows: _useDefaultStoreListing,
        deleteStoreEntry: _useDefaultStoreDelete,
        deleteCorruptStoreEntry: _useDefaultCorruptDelete,
        restoreStoreEntryIfAbsent: _useDefaultStoreRestore,
        captureMetadataIdentity: _useDefaultIdentityGuard,
        deleteMetadataExact: _useDefaultMetadataDelete,
        ...overrides
      } = state.dependencies;
      // The title lands after the run's last read of the row, before its
      // delete takes the store lock.
      const titledAlready = new Set<string>();
      overrides.readStoreEntry = (readPath, sessionKey) => {
        const read = SessionStore.getStrict(readPath, sessionKey);
        const source = cases[cases.findIndex((_, index) => keyOf(index) === sessionKey)]?.titledBeforeDelete;
        if (source && !titledAlready.has(sessionKey)) {
          titledAlready.add(sessionKey);
          dbSetTitle({ storePath: readPath, sessionKey, title: "A title", source });
        }
        return read;
      };

      const result = await reapPassthroughSessionsOnce(state.log, overrides);

      for (const [index, entry] of cases.entries()) {
        const read = SessionStore.getStrict(storePath, keyOf(index));
        const titleSource =
          read.state === "found" ? read.entry.titleSource : read.state === "corrupt" ? read.titleSource : undefined;
        expect({ kind: entry.kind, removed: read.state === "missing", titleSource }).toEqual({
          kind: entry.kind,
          removed: entry.removed,
          titleSource: entry.removed ? undefined : "user",
        });
      }
      expect(result).toMatchObject({ removed: 4, removedOneOff: 3, deferred: 0 });
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });

  it("puts a one-off session's Store row back with its title when a person touches it while its Store delete runs", async () => {
    // Real sessions.db and 1p.db. The title columns sit outside data_json, so
    // the row has to come back with them as well as with its data.
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    try {
      const storePath = path.join(directory, "sessions.json");
      const db = getChatCatalogDb();
      const sevenHours = NOW - 7 * HOUR_MS;
      const titledAt = new Date(NOW - 8 * HOUR_MS).toISOString();
      const at = new Date(NOW).toISOString();
      const cases: Array<{ kind: string; mark?: (key: string, sessionId: string) => void }> = [
        { kind: "control" },
        {
          kind: "pinned",
          mark: (key) => {
            sessionIndexSetPinned(key, true);
          },
        },
        {
          kind: "trashed",
          mark: (key, sessionId) => {
            db.prepare(
              `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
               VALUES ('chat', ?, 'default', ?, 1, ?)`,
            ).run(key, at, JSON.stringify({ sessionKey: key, agentId: "passthrough", currentSessionId: sessionId }));
          },
        },
      ];
      const keyOf = (index: number) => oneOffKey(100 + index);
      const idOf = (index: number) => `title-put-back-${index}`;
      for (const [index] of cases.entries()) {
        await SessionStore.upsert(storePath, keyOf(index), { sessionId: idOf(index), updatedAt: sevenHours } as never);
        dbSetTitle({ storePath, sessionKey: keyOf(index), title: "Generated", source: "auto", timestamp: titledAt });
        db.prepare(
          `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
           VALUES (?, ?, 'passthrough', ?, ?)`,
        ).run(keyOf(index), idOf(index), new Date(sevenHours).toISOString(), new Date(sevenHours).toISOString());
      }
      const state = harness({
        directory,
        proofByKey: new Map(
          cases.map((_, index) => [
            keyOf(index),
            proof({ key: keyOf(index), currentId: idOf(index), lineageStatus: "current_absent" }),
          ]),
        ),
      });
      const {
        listStoreRows: _useDefaultStoreListing,
        readStoreEntry: _useDefaultStoreRead,
        restoreStoreEntryIfAbsent: _useDefaultStoreRestore,
        captureMetadataIdentity: _useDefaultIdentityGuard,
        deleteMetadataExact: _useDefaultMetadataDelete,
        ...overrides
      } = state.dependencies;
      // The mark lands while the Store delete holds the store lock, after the
      // run's last look at 1p.db before it deletes anything.
      overrides.deleteStoreEntry = async (deletePath, sessionKey, expectation) => {
        const removed = await SessionStore.deleteIfSessionId(deletePath, sessionKey, expectation.sessionId, {
          expectedUpdatedAt: expectation.updatedAt,
          expectedSessionFile: expectation.sessionFile,
          keepUserTitle: expectation.keepUserTitle,
        });
        const index = cases.findIndex((_, candidate) => keyOf(candidate) === sessionKey);
        cases[index]?.mark?.(sessionKey, idOf(index));
        return removed;
      };

      const result = await reapPassthroughSessionsOnce(state.log, overrides);

      for (const [index, entry] of cases.entries()) {
        const read = SessionStore.getStrict(storePath, keyOf(index));
        expect({
          kind: entry.kind,
          store:
            read.state === "found"
              ? {
                  sessionId: read.entry.sessionId,
                  title: read.entry.title,
                  titleSource: read.entry.titleSource,
                  titleUpdatedAt: read.entry.titleUpdatedAt,
                }
              : read.state,
          catalogue: db.prepare(`SELECT 1 FROM session_index WHERE sessionKey = ?`).get(keyOf(index)) !== undefined,
        }).toEqual({
          kind: entry.kind,
          store: entry.mark
            ? { sessionId: idOf(index), title: "Generated", titleSource: "auto", titleUpdatedAt: titledAt }
            : "missing",
          catalogue: entry.mark !== undefined,
        });
      }
      expect(result).toMatchObject({ removed: 1, removedOneOff: 1, deferred: 0 });
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });

  it("reads a corrupt Store row's title when only the catalogue finds the session", async () => {
    // Real sessions.db and 1p.db. The Store listing shows none of these rows,
    // as when it has not reached them yet, so the catalogue source reads each
    // Store row and judges it.
    const directory = createDirectoryTree();
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    try {
      const storePath = path.join(directory, "sessions.json");
      const db = getChatCatalogDb();
      const sevenHours = NOW - 7 * HOUR_MS;
      const longAgo = NOW - 72 * HOUR_MS - 1;
      const cases: Array<{ kind: string; at: number; titled?: "user"; removed: boolean }> = [
        { kind: "control", at: sevenHours, removed: true },
        { kind: "titled", at: sevenHours, titled: "user", removed: false },
        // Judged by 72 hours, so it goes, and its delete is not refused for the title.
        { kind: "titledLongAgo", at: longAgo, titled: "user", removed: true },
      ];
      const keyOf = (index: number) => oneOffKey(120 + index);
      const idOf = (index: number) => `catalogue-corrupt-${index}`;
      for (const [index, entry] of cases.entries()) {
        await SessionStore.upsert(storePath, keyOf(index), { sessionId: idOf(index), updatedAt: entry.at } as never);
        if (entry.titled) {
          dbSetTitle({ storePath, sessionKey: keyOf(index), title: "A title", source: entry.titled });
        }
        db.prepare(
          `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
           VALUES (?, ?, 'passthrough', ?, ?)`,
        ).run(keyOf(index), idOf(index), new Date(entry.at).toISOString(), new Date(entry.at).toISOString());
      }
      // As in the test above: JSON that is not an entry, on a migrated row.
      const { DatabaseSync } = requireNodeSqlite();
      const raw = new DatabaseSync(path.join(root, "sessions.db"));
      for (const [index, entry] of cases.entries()) {
        raw
          .prepare(`UPDATE sessions SET data_json = '[]', updated_at = ? WHERE agent_id = 'passthrough' AND session_key = ?`)
          .run(entry.at, keyOf(index));
      }
      raw.close();
      const state = harness({
        directory,
        proofByKey: new Map(
          cases.map((_, index) => [
            keyOf(index),
            proof({ key: keyOf(index), currentId: idOf(index), lineageStatus: "current_absent" }),
          ]),
        ),
      });
      const {
        readStoreEntry: _useDefaultStoreRead,
        deleteCorruptStoreEntry: _useDefaultCorruptDelete,
        listExpiredCatalogueRows: _useDefaultCatalogueListing,
        captureMetadataIdentity: _useDefaultIdentityGuard,
        deleteMetadataExact: _useDefaultMetadataDelete,
        ...overrides
      } = state.dependencies;
      overrides.listStoreRows = () => ({ rows: [], corruptRows: [], scanned: 0 });

      const result = await reapPassthroughSessionsOnce(state.log, overrides);

      for (const [index, entry] of cases.entries()) {
        expect({ kind: entry.kind, removed: SessionStore.getStrict(storePath, keyOf(index)).state === "missing" }).toEqual(
          { kind: entry.kind, removed: entry.removed },
        );
      }
      expect(result).toMatchObject({ removed: 2, removedOneOff: 1, deferred: 0 });
    } finally {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
    }
  });
});

/** A clock eight days on: files written now are a day past seven days by their ctime. */
const LEFTOVER_RUN_AT = Date.now() + 8 * DAY_MS;
const SEVEN_DAYS_MS = 7 * DAY_MS;

describe("leftovers: preserved quarantines and orphan transcripts (#10)", () => {
  let sessionsDbOverrideActive = false;

  afterEach(() => {
    if (sessionsDbOverrideActive) {
      closeSessionsDb();
      setSessionsDbPathForTests(null);
      sessionsDbOverrideActive = false;
    }
    vi.unstubAllEnvs();
  });

  /**
   * A store directory with real stores behind it: sessions.db, 1p.db. Every
   * reference check runs as it does in production, through the default
   * dependencies; a test sets only the clock and, where it says, lstat.
   */
  function leftoverStore(directoryValue?: string) {
    const directory = directoryValue ?? realpathSync(createDirectoryTree());
    const root = path.dirname(path.dirname(path.dirname(directory)));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    sessionsDbOverrideActive = true;
    setChatCatalogDbPathForTests(path.join(root, "1p.db"));
    chatCatalogOverrideActive = true;
    setDbPathForTests(path.join(root, "orchestration.db"));
    orchestrationDbOverrideActive = true;
    const storePath = path.join(directory, "sessions.json");
    const log = { info: vi.fn(), warn: vi.fn() };
    const run = (at: number, overrides: Partial<PassthroughReaperDependencies> = {}) =>
      reapPassthroughSessionsOnce(log, { now: () => at, resolvePassthroughStorePath: () => storePath, ...overrides });
    return { directory, storePath, log, run };
  }

  /** A Store row the run sees as fresh, so it is a reference and never a candidate. */
  async function storeRow(storePath: string, sessionKey: string, entry: { sessionId: string; sessionFile?: string }) {
    await SessionStore.upsert(storePath, sessionKey, { ...entry, updatedAt: LEFTOVER_RUN_AT } as never);
  }

  function catalogueRow(sessionKey: string, sessionId: string, agentId = "passthrough") {
    const at = new Date(LEFTOVER_RUN_AT).toISOString();
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(sessionKey, sessionId, agentId, at, at);
  }

  function trashRow(entityKey: string, snapshot: Record<string, unknown>) {
    getChatCatalogDb()
      .prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
         VALUES ('chat', ?, 'default', ?, 1, ?)`,
      )
      .run(entityKey, new Date(LEFTOVER_RUN_AT).toISOString(), JSON.stringify(snapshot));
  }

  /** A `<id>.jsonl` whose header names `headerId`, last changed at `changedAt` by its mtime. */
  function orphan(directory: string, id: string, changedAt: number, header: Record<string, unknown> = {}) {
    const filePath = path.join(directory, `${id}.jsonl`);
    writeFileSync(
      filePath,
      `${JSON.stringify({ type: "session", id, timestamp: "2026-07-01T00:00:00Z", ...header })}\n`,
    );
    utimesSync(filePath, changedAt / 1_000, changedAt / 1_000);
    return { filePath, mtimeMs: statSync(filePath).mtimeMs };
  }

  /**
   * A quarantine retireQuarantineManifest preserved: the moved-aside transcript
   * and its manifest renamed to `.preserved`, with the time in its name when
   * `stampMs` is given, as this build writes it, or none, as builds before #10
   * did. The manifest's mtime is the time it was first written, which the
   * rename kept; its ctime is now.
   */
  function preservedPair(
    directory: string,
    params: {
      name: string;
      generationId: string;
      stampMs?: number;
      originalPath?: string;
      withTranscript?: boolean;
      sessionKey?: string;
    },
  ) {
    const quarantinePath = path.join(directory, `.passthrough-reaper-${params.name}.quarantine`);
    let observation = { size: 1, mtimeMs: EXPIRED_AT, dev: 1, ino: 1 };
    if (params.withTranscript !== false) {
      transcript(quarantinePath, params.generationId);
      const stat = statSync(quarantinePath);
      observation = { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
    }
    const sessionKey = params.sessionKey ?? `agent:passthrough:openai:${params.generationId}`;
    const stamp = params.stampMs === undefined ? "" : `${params.stampMs}.`;
    const preservedPath = `${quarantinePath}.json.${stamp}9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f.preserved`;
    writeFileSync(
      preservedPath,
      JSON.stringify({
        version: 1,
        sessionKey,
        generationId: params.generationId,
        originalPath: params.originalPath ?? path.join(directory, `${params.generationId}.jsonl`),
        observedAtMs: EXPIRED_AT,
        revalidations: 0,
        failures: 2,
        observation,
      }),
    );
    utimesSync(preservedPath, EXPIRED_AT / 1_000, EXPIRED_AT / 1_000);
    return { quarantinePath, preservedPath, sessionKey, ctimeMs: fs.lstatSync(preservedPath).ctimeMs };
  }

  /** A UUID that sorts by `index`; `tag`, a hex digit, keeps one test's apart from another's. */
  const uuid = (index: number, tag = "a") => `${tag}${String(index).padStart(7, "0")}-0000-4000-8000-000000000000`;

  it("reclaims a preserved quarantine seven days after the time in its name, and not a millisecond before", async () => {
    const store = leftoverStore();
    const stampMs = LEFTOVER_RUN_AT - SEVEN_DAYS_MS;
    const pair = preservedPair(store.directory, { name: "stamped", generationId: uuid(1), stampMs });
    // Beside it, what must stay: a young quarantine the drain owns, and a
    // transcript the Store holds.
    const young = writeQuarantine({
      directory: store.directory,
      name: "young",
      generationId: uuid(2),
      observedAtMs: LEFTOVER_RUN_AT,
      withTranscript: true,
    });
    const held = orphan(store.directory, uuid(3), EXPIRED_AT);
    await storeRow(store.storePath, "agent:passthrough:openai-user:holder", { sessionId: uuid(3) });
    const before = readdirSync(store.directory).toSorted();

    const early = await store.run(stampMs + SEVEN_DAYS_MS - 1);

    // Its ctime alone is a day past seven days: the time in its name holds it.
    expect(early).toMatchObject({ leftovers: "complete", preservedReclaimed: 0, preservedKept: 0 });
    expect(readdirSync(store.directory).toSorted()).toEqual(before);

    const due = await store.run(stampMs + SEVEN_DAYS_MS + 1);

    expect(due).toMatchObject({ leftovers: "complete", preservedReclaimed: 1, preservedKept: 0 });
    expect(due.leftoverBytes).toBeGreaterThan(0);
    // The pair, and nothing else.
    expect(readdirSync(store.directory).toSorted()).toEqual(
      before.filter((name) => ![path.basename(pair.preservedPath), path.basename(pair.quarantinePath)].includes(name)),
    );
    expect(existsSync(young.manifestPath) && existsSync(young.quarantinePath) && existsSync(held.filePath)).toBe(true);
  });

  it("dates a preserved quarantine from a build before #10, which has no time in its name, by its ctime and never its mtime", async () => {
    const store = leftoverStore();
    // Its mtime is when the manifest was first written, months ago; a rename
    // kept it. The ctime is when it was preserved.
    const pair = preservedPair(store.directory, { name: "unstamped", generationId: uuid(4) });

    const early = await store.run(pair.ctimeMs + SEVEN_DAYS_MS - 1);

    expect(early).toMatchObject({ preservedReclaimed: 0, preservedKept: 0 });
    expect(existsSync(pair.preservedPath) && existsSync(pair.quarantinePath)).toBe(true);

    const due = await store.run(pair.ctimeMs + SEVEN_DAYS_MS + 1);

    expect(due).toMatchObject({ preservedReclaimed: 1 });
    expect(existsSync(pair.preservedPath) || existsSync(pair.quarantinePath)).toBe(false);
  });

  it("stamps a manifest it preserves with the time it preserved it", async () => {
    const directory = realpathSync(createDirectoryTree());
    // A manifest that does not parse is preserved on its first visit.
    const quarantinePath = path.join(directory, ".passthrough-reaper-garbled.quarantine");
    writeFileSync(`${quarantinePath}.json`, "{ not json");
    const state = harness({ directory, proofByKey: new Map() });
    const at = NOW + 5 * HOUR_MS;
    state.dependencies.now = () => at;

    await reapPassthroughSessionsOnce(state.log, state.dependencies);

    const preserved = readdirSync(directory).filter((name) => name.endsWith(".preserved"));
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toMatch(
      new RegExp(`^\\.passthrough-reaper-garbled\\.quarantine\\.json\\.${at}\\.[0-9a-f-]{36}\\.preserved$`),
    );
  });

  it("keeps a preserved quarantine while anything names its session or its generation", async () => {
    const store = leftoverStore();
    const ids = Object.fromEntries(
      [
        "control",
        "storeKey",
        "catalogueKey",
        "trashKey",
        "storeGeneration",
        "otherAgentCatalogue",
        "trashSnapshot",
        "oldSpelledSessionFile",
        "originalBack",
        "liveManifest",
      ].map((kind, index) => [kind, uuid(10 + index, "b")]),
    ) as Record<string, string>;
    const pairs = Object.fromEntries(
      Object.entries(ids).map(([kind, generationId]) => [
        kind,
        preservedPair(store.directory, { name: kind, generationId }),
      ]),
    );
    await storeRow(store.storePath, pairs.storeKey.sessionKey, { sessionId: uuid(90, "c") });
    catalogueRow(pairs.catalogueKey.sessionKey, uuid(91, "c"));
    trashRow(pairs.trashKey.sessionKey, { agentId: "passthrough", sessionKey: pairs.trashKey.sessionKey });
    await storeRow(store.storePath, "agent:passthrough:openai-user:repointed", { sessionId: ids.storeGeneration });
    catalogueRow("agent:main:aa:mirror", ids.otherAgentCatalogue, "main");
    trashRow("agent:main:aa:trashed", { agentId: "main", generationIds: [ids.trashSnapshot] });
    await storeRow(store.storePath, "agent:passthrough:openai-user:old-spelling", {
      sessionId: uuid(92, "c"),
      sessionFile: path.join(path.dirname(store.directory), "..", "..", ".easy-old", `${ids.oldSpelledSessionFile}.jsonl`),
    });
    transcript(path.join(store.directory, `${ids.originalBack}.jsonl`), ids.originalBack);
    // Young, so the drain only reads it.
    writeFileSync(
      `${pairs.liveManifest.quarantinePath}.json`,
      quarantineManifest({
        directory: store.directory,
        generationId: ids.liveManifest,
        observedAtMs: LEFTOVER_RUN_AT,
      }),
    );

    const result = await store.run(LEFTOVER_RUN_AT);

    expect(result).toMatchObject({ leftovers: "complete", preservedReclaimed: 1, preservedKept: 9 });
    for (const [kind, pair] of Object.entries(pairs)) {
      const kept = existsSync(pair.preservedPath) && existsSync(pair.quarantinePath);
      expect({ kind, kept }).toEqual({ kind, kept: kind !== "control" });
    }
  });

  it.runIf(process.platform !== "win32")(
    "keeps a preserved quarantine whose transcript is back, under the old spelling of the state directory its manifest uses",
    async () => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-leftover-alias-")));
      temporaryDirectories.push(root);
      const home = path.join(root, "home");
      const sessions = path.join("agents", "passthrough", "sessions");
      const real = path.join(home, ".1p", sessions);
      mkdirSync(real, { recursive: true });
      symlinkSync(".1p", path.join(home, ".easy"));
      const store = leftoverStore(real);
      const back = uuid(30, "d");
      const gone = uuid(31, "d");
      const kept = preservedPair(real, {
        name: "back",
        generationId: back,
        originalPath: path.join(home, ".easy", sessions, `${back}.jsonl`),
      });
      const reclaimed = preservedPair(real, {
        name: "gone",
        generationId: gone,
        originalPath: path.join(home, ".easy", sessions, `${gone}.jsonl`),
      });
      transcript(path.join(real, `${back}.jsonl`), back);

      const result = await store.run(LEFTOVER_RUN_AT);

      expect(result).toMatchObject({ preservedReclaimed: 1, preservedKept: 1 });
      expect(existsSync(kept.preservedPath) && existsSync(kept.quarantinePath)).toBe(true);
      expect(existsSync(reclaimed.preservedPath) || existsSync(reclaimed.quarantinePath)).toBe(false);
    },
  );

  it("deletes an orphan transcript and its archives seven days after it last changed, and not a millisecond before", async () => {
    const store = leftoverStore();
    const id = uuid(40, "e");
    const changedAt = LEFTOVER_RUN_AT - SEVEN_DAYS_MS;
    const live = orphan(store.directory, id, changedAt);
    const archives = [`${id}.jsonl.deleted.2026-07-02T00-00-00.000Z`, `${id}.jsonl.reset.2026-07-03T00-00-00.000Z`].map(
      (name) => {
        const archivePath = path.join(store.directory, name);
        transcript(archivePath, id);
        return archivePath;
      },
    );
    // Old files that are not passthrough transcripts by their names.
    const bystanders = [
      "notes.jsonl",
      `${id.toUpperCase()}.jsonl`,
      `${id}-topic-7.jsonl`,
      `${id}.jsonl.bak`,
      `${id}.jsonl.lock`,
    ].map((name) => {
      const filePath = path.join(store.directory, name);
      writeFileSync(filePath, `${JSON.stringify({ type: "session", id })}\n`);
      utimesSync(filePath, EXPIRED_AT / 1_000, EXPIRED_AT / 1_000);
      return filePath;
    });

    const early = await store.run(live.mtimeMs + SEVEN_DAYS_MS - 1);

    expect(early).toMatchObject({ leftovers: "complete", orphansRemoved: 0, orphansKept: 0 });
    expect([live.filePath, ...archives].every((filePath) => existsSync(filePath))).toBe(true);

    const due = await store.run(live.mtimeMs + SEVEN_DAYS_MS + 1);

    expect(due).toMatchObject({ leftovers: "complete", orphansRemoved: 1, orphansKept: 0 });
    expect([live.filePath, ...archives].some((filePath) => existsSync(filePath))).toBe(false);
    expect(bystanders.filter((filePath) => !existsSync(filePath))).toEqual([]);
  });

  it("holds an orphan seven days from its ctime when a rename brought it back with an old mtime", async () => {
    const store = leftoverStore();
    // As restoring it from quarantine would leave it: a months-old mtime.
    const restored = orphan(store.directory, uuid(41, "e"), EXPIRED_AT);
    const ctimeMs = fs.lstatSync(restored.filePath).ctimeMs;

    const early = await store.run(ctimeMs + SEVEN_DAYS_MS - 1);

    expect(early).toMatchObject({ orphansRemoved: 0, orphansKept: 0 });
    expect(existsSync(restored.filePath)).toBe(true);

    const due = await store.run(ctimeMs + SEVEN_DAYS_MS + 1);

    expect(due).toMatchObject({ orphansRemoved: 1 });
    expect(existsSync(restored.filePath)).toBe(false);
  });

  it("keeps an orphan whose header is not its own passthrough session", async () => {
    const store = leftoverStore();
    const otherId = orphan(store.directory, uuid(50, "f"), EXPIRED_AT, { id: uuid(59, "f") });
    const notASession = orphan(store.directory, uuid(51, "f"), EXPIRED_AT, { type: "message" });
    const empty = path.join(store.directory, `${uuid(52, "f")}.jsonl`);
    writeFileSync(empty, "");
    utimesSync(empty, EXPIRED_AT / 1_000, EXPIRED_AT / 1_000);
    const control = orphan(store.directory, uuid(53, "f"), EXPIRED_AT);

    const result = await store.run(LEFTOVER_RUN_AT);

    expect(result).toMatchObject({ orphansRemoved: 1, orphansKept: 3 });
    expect([otherId.filePath, notASession.filePath, empty].every((filePath) => existsSync(filePath))).toBe(true);
    expect(existsSync(control.filePath)).toBe(false);
  });

  it("keeps an orphan while anything names its generation", async () => {
    const store = leftoverStore();
    const kinds = [
      "control",
      "storeSessionId",
      "storeSessionFile",
      "oldSpelledSessionFile",
      "passthroughCatalogue",
      "otherAgentCatalogue",
      "trashSnapshot",
      "liveManifest",
      "preservedManifest",
    ];
    const ids = Object.fromEntries(kinds.map((kind, index) => [kind, uuid(60 + index, "a")])) as Record<string, string>;
    const files = Object.fromEntries(
      kinds.map((kind) => [kind, orphan(store.directory, ids[kind], EXPIRED_AT).filePath]),
    ) as Record<string, string>;
    await storeRow(store.storePath, "agent:passthrough:openai-user:by-id", { sessionId: ids.storeSessionId });
    await storeRow(store.storePath, "agent:passthrough:openai-user:by-file", {
      sessionId: uuid(95, "c"),
      sessionFile: files.storeSessionFile,
    });
    await storeRow(store.storePath, "agent:passthrough:openai-user:by-old-file", {
      sessionId: uuid(96, "c"),
      sessionFile: path.join(path.dirname(store.directory), "..", "..", ".easy-old", `${ids.oldSpelledSessionFile}.jsonl`),
    });
    catalogueRow("agent:passthrough:openai-user:catalogued", ids.passthroughCatalogue);
    catalogueRow("agent:main:aa:catalogued", ids.otherAgentCatalogue, "main");
    trashRow("agent:main:aa:trashed", { agentId: "main", currentSessionId: ids.trashSnapshot });
    writeQuarantine({
      directory: store.directory,
      name: "names-orphan",
      generationId: ids.liveManifest,
      observedAtMs: LEFTOVER_RUN_AT,
      withTranscript: false,
    });
    preservedPair(store.directory, {
      name: "names-orphan-preserved",
      generationId: ids.preservedManifest,
      stampMs: LEFTOVER_RUN_AT,
    });

    const result = await store.run(LEFTOVER_RUN_AT);

    // Each of them is named, so none is an orphan: none is counted as kept.
    expect(result).toMatchObject({ leftovers: "complete", orphansRemoved: 1, orphansKept: 0 });
    for (const kind of kinds) {
      expect({ kind, kept: existsSync(files[kind]) }).toEqual({ kind, kept: kind !== "control" });
    }
  });

  /** The sessions.db the leftover store's runs open. */
  function sessionsDbFile(directory: string): string {
    return path.join(path.dirname(path.dirname(path.dirname(directory))), "sessions.db");
  }

  /**
   * A sessions.db from before v3 holding Store rows whose data_json is not
   * JSON. The store's own migration moves them to sessions_quarantine when a
   * run first opens it (quarantineMalformedSessionRows), as it did on tenants.
   */
  function malformedStoreRows(directory: string, rows: Array<{ agentId?: string; sessionKey: string; dataJson: string }>) {
    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(sessionsDbFile(directory));
    db.exec(`
      CREATE TABLE sessions (
        agent_id     TEXT NOT NULL,
        session_key  TEXT NOT NULL,
        updated_at   INTEGER NOT NULL DEFAULT 0,
        data_json    TEXT NOT NULL,
        PRIMARY KEY (agent_id, session_key)
      );
      CREATE TABLE sessions_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    `);
    const insert = db.prepare("INSERT INTO sessions (agent_id, session_key, updated_at, data_json) VALUES (?, ?, ?, ?)");
    for (const row of rows) {
      insert.run(row.agentId ?? "passthrough", row.sessionKey, 1, row.dataJson);
    }
    db.close();
  }

  it("keeps an orphan and a preserved quarantine while a Store row quarantined for malformed JSON names them", async () => {
    const store = leftoverStore();
    const ids = {
      control: uuid(1, "e"),
      byId: uuid(2, "e"),
      byFile: uuid(3, "e"),
      preservedControl: uuid(4, "e"),
      preservedByKey: uuid(5, "e"),
    };
    const files = {
      control: orphan(store.directory, ids.control, EXPIRED_AT).filePath,
      byId: orphan(store.directory, ids.byId, EXPIRED_AT).filePath,
      byFile: orphan(store.directory, ids.byFile, EXPIRED_AT).filePath,
    };
    const stampMs = LEFTOVER_RUN_AT - SEVEN_DAYS_MS;
    const preservedControl = preservedPair(store.directory, {
      name: "quarantined-control",
      generationId: ids.preservedControl,
      stampMs,
    });
    // A key with no UUID in it, so only the key itself can name it.
    const preservedByKey = preservedPair(store.directory, {
      name: "quarantined-by-key",
      generationId: ids.preservedByKey,
      stampMs,
      sessionKey: "agent:passthrough:openai-user:quarantined-session",
    });
    // A page and more of rows that name nothing ahead of the ones that do, so
    // those are found on a later page.
    const filler = Array.from({ length: PASSTHROUGH_REAPER_BOUNDS.leftoverQuarantinedRowPageRows + 50 }, (_, index) => ({
      sessionKey: `agent:passthrough:openai-user:filler-${index}`,
      dataJson: `{"sessionId":"${uuid(index, "f")}"`,
    }));
    malformedStoreRows(store.directory, [
      ...filler,
      { sessionKey: "agent:passthrough:openai-user:broken-by-id", dataJson: `{"sessionId":"${ids.byId}","updatedAt":` },
      {
        agentId: "main",
        sessionKey: "agent:main:aa:broken-by-file",
        dataJson: `{"sessionId":"","sessionFile":"/home/node/.easy/agents/passthrough/sessions/${ids.byFile}.jsonl`,
      },
      { sessionKey: preservedByKey.sessionKey, dataJson: "{" },
    ]);

    const result = await store.run(LEFTOVER_RUN_AT);

    const { DatabaseSync } = requireNodeSqlite();
    const db = new DatabaseSync(sessionsDbFile(store.directory));
    const quarantined = db.prepare("SELECT COUNT(*) AS count FROM sessions_quarantine").get() as { count: number };
    db.close();
    expect(quarantined.count).toBe(filler.length + 3);
    expect(result).toMatchObject({
      leftovers: "complete",
      orphansRemoved: 1,
      orphansKept: 0,
      preservedReclaimed: 1,
      preservedKept: 1,
    });
    expect({
      control: existsSync(files.control),
      byId: existsSync(files.byId),
      byFile: existsSync(files.byFile),
      preservedControl: existsSync(preservedControl.preservedPath),
      preservedByKey: existsSync(preservedByKey.preservedPath) && existsSync(preservedByKey.quarantinePath),
    }).toEqual({ control: false, byId: true, byFile: true, preservedControl: false, preservedByKey: true });
  });

  it("keeps every old orphan while sessions_quarantine cannot be read, and judges them once it can", async () => {
    const store = leftoverStore();
    const file = orphan(store.directory, uuid(6, "e"), EXPIRED_AT).filePath;
    // A table by that name the page cannot read: it has no data_json.
    const { DatabaseSync } = requireNodeSqlite();
    const seed = new DatabaseSync(sessionsDbFile(store.directory));
    seed.exec(`CREATE TABLE sessions_quarantine (agent_id TEXT NOT NULL, session_key TEXT NOT NULL)`);
    seed.close();

    const first = await store.run(LEFTOVER_RUN_AT);

    expect(first).toMatchObject({ orphansRemoved: 0, orphansKept: 1 });
    expect(existsSync(file)).toBe(true);
    expect(store.log.warn).toHaveBeenCalledWith(expect.stringContaining("leftover reference scan failed"));

    const repair = new DatabaseSync(sessionsDbFile(store.directory));
    repair.exec(`DROP TABLE sessions_quarantine`);
    repair.close();
    const second = await store.run(LEFTOVER_RUN_AT);

    expect(second).toMatchObject({ leftovers: "complete", orphansRemoved: 1 });
    expect(existsSync(file)).toBe(false);
  });

  it("stays quiet about a month-old operator chat, which its Store row names and so is no orphan", async () => {
    const store = leftoverStore();
    const generationId = uuid(75, "b");
    const chat = orphan(store.directory, generationId, EXPIRED_AT);
    // Never expired, so the batches pass it by, and untouched for a month.
    await SessionStore.upsert(store.storePath, `agent:passthrough:aa:${uuid(76, "b")}`, {
      sessionId: generationId,
      sessionFile: chat.filePath,
      updatedAt: LEFTOVER_RUN_AT - 30 * DAY_MS,
    } as never);

    const result = await store.run(LEFTOVER_RUN_AT);

    expect(result).toMatchObject({ leftovers: "complete", orphansRemoved: 0, orphansKept: 0, stopReason: "backlog_empty" });
    expect(existsSync(chat.filePath)).toBe(true);
    // A run that found nothing and left nothing writes no line.
    expect(store.log.info).not.toHaveBeenCalled();
  });

  it.runIf(process.platform !== "win32")(
    "keeps an orphan a Store row names through the symlink the store path is spelled with",
    async () => {
      const root = realpathSync(mkdtempSync(path.join(tmpdir(), "player-one-passthrough-orphan-alias-")));
      temporaryDirectories.push(root);
      const home = path.join(root, "home");
      const sessions = path.join("agents", "passthrough", "sessions");
      const real = path.join(home, ".1p", sessions);
      mkdirSync(real, { recursive: true });
      symlinkSync(".1p", path.join(home, "state-link"));
      const spelled = path.join(home, "state-link", sessions);
      const store = leftoverStore(real);
      // The Store's own spelling of its directory: through the link.
      const spelledStorePath = path.join(spelled, "sessions.json");
      const named = uuid(70, "b");
      const unnamed = uuid(71, "b");
      orphan(real, named, EXPIRED_AT);
      orphan(real, unnamed, EXPIRED_AT);
      await storeRow(spelledStorePath, "agent:passthrough:openai-user:linked", {
        sessionId: uuid(97, "c"),
        sessionFile: path.join(spelled, `${named}.jsonl`),
      });

      const result = await store.run(LEFTOVER_RUN_AT, { resolvePassthroughStorePath: () => spelledStorePath });

      expect(result).toMatchObject({ orphansRemoved: 1, orphansKept: 0 });
      expect(existsSync(path.join(real, `${named}.jsonl`))).toBe(true);
      expect(existsSync(path.join(real, `${unnamed}.jsonl`))).toBe(false);
    },
  );

  it("reports what the retention rules did on the run line, after the fields it always had", async () => {
    const store = leftoverStore();
    const oneOff = `agent:passthrough:openai:${uuid(80, "d")}`;
    await SessionStore.upsert(store.storePath, oneOff, {
      sessionId: uuid(81, "d"),
      updatedAt: LEFTOVER_RUN_AT - 7 * HOUR_MS,
    } as never);
    preservedPair(store.directory, { name: "reported", generationId: uuid(82, "d") });
    orphan(store.directory, uuid(83, "d"), EXPIRED_AT);
    orphan(store.directory, uuid(84, "d"), EXPIRED_AT, { id: uuid(85, "d") });
    // The real minter reads the state directory and the config home.
    for (const name of ["PLAYER_ONE_HOME", "HOME", "USERPROFILE"]) {
      vi.stubEnv(name, path.dirname(path.dirname(path.dirname(store.directory))));
    }
    vi.stubEnv("PLAYER_ONE_STATE_DIR", path.dirname(path.dirname(path.dirname(store.directory))));

    const result = await store.run(LEFTOVER_RUN_AT);

    expect(result).toMatchObject({
      removed: 1,
      removedOneOff: 1,
      leftovers: "complete",
      preservedReclaimed: 1,
      orphansRemoved: 1,
      orphansKept: 1,
    });
    const lines = store.log.info.mock.calls.map(([line]) => String(line));
    const runLine = lines.find((line) => line.includes("evt=passthrough_reaper_run"));
    expect(runLine).toMatch(
      new RegExp(
        "^\\[passthrough-reaper\\] evt=passthrough_reaper_run batches=1 candidates=1 removed=1 " +
          "drainedQuarantines=0 undrainedQuarantines=0 deferred=0 stopped=backlog_empty elapsedMs=\\d+ " +
          "removedOneOff=1 leftovers=complete preservedReclaimed=1 preservedKept=0 " +
          `orphansRemoved=1 orphansKept=1 leftoverBytes=${result.leftoverBytes}$`,
      ),
    );
    expect(result.leftoverBytes).toBeGreaterThan(0);
  });

  /** A file the fake lstat calls young, so the walk looks at it and goes on. */
  function youngStat(): fs.Stats {
    return {
      isFile: () => true,
      isSymbolicLink: () => false,
      size: 1,
      dev: 1,
      ino: 1,
      mtimeMs: NOW,
      ctimeMs: NOW,
    } as unknown as fs.Stats;
  }

  /** A listing of `names` that does no I/O, as fs.Dir hands entries back. */
  function fakeDirectory(names: readonly string[]) {
    return async (_directory: string) =>
      (async function* () {
        for (const name of names) {
          yield { name, isFile: () => true, isSymbolicLink: () => false };
        }
      })();
  }

  it("lists and looks at a bounded number of transcripts a run, yielding as it goes, and the next run goes on from there", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { leftoverOrphanVisitsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    const names = Array.from({ length: leftoverOrphanVisitsPerRun + 500 }, (_, index) => `${uuid(index, "c")}.jsonl`);
    const state = harness({ directory, proofByKey: new Map() });
    const ticker = macrotaskTicker();
    // Shuffled, as a directory lists: the walk takes them in name order. The
    // fake does no I/O, so only the sweep's own yields let a macrotask in.
    const listing = fakeDirectory(names.toReversed());
    const ticksAtOpen: number[] = [];
    state.dependencies.openDirectory = async (directoryToList) => {
      ticksAtOpen.push(ticker.read());
      return listing(directoryToList);
    };
    const looked: Array<[name: string, tick: number]> = [];
    const lstat = state.dependencies.lstat;
    state.dependencies.lstat = async (filePath) => {
      if (path.dirname(filePath) === directory && filePath.endsWith(".jsonl")) {
        looked.push([path.basename(filePath), ticker.read()]);
        return youngStat();
      }
      return lstat(filePath);
    };

    let first: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    let second: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    let firstLooked: Array<[string, number]>;
    try {
      first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
      firstLooked = looked.splice(0);
      second = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    } finally {
      ticker.stop();
    }

    expect(first).toMatchObject({ leftovers: "complete", orphansKept: 0 });
    expect(second).toMatchObject({ leftovers: "complete" });
    expect(firstLooked.map(([name]) => name)).toEqual(names.slice(0, leftoverOrphanVisitsPerRun));
    expect(looked.map(([name]) => name)).toEqual([
      ...names.slice(leftoverOrphanVisitsPerRun),
      ...names.slice(0, leftoverOrphanVisitsPerRun - 500),
    ]);
    for (let index = 1; index < firstLooked.length; index += 1) {
      expect(firstLooked[index][1]).toBeGreaterThan(firstLooked[index - 1][1]);
    }
    // The listing let one in at least every 512 of its 2,500 entries.
    expect(firstLooked[0][1] - ticksAtOpen[0]).toBeGreaterThanOrEqual(Math.floor(names.length / 512));
  });

  it("stops on the run's work budget with transcripts left, and the next run goes on from the first it did not reach", async () => {
    const directory = realpathSync(createDirectoryTree());
    const { runWorkBudgetMs } = PASSTHROUGH_REAPER_BOUNDS;
    const names = Array.from({ length: 300 }, (_, index) => `${uuid(index, "d")}.jsonl`);
    const state = harness({ directory, proofByKey: new Map() });
    state.dependencies.openDirectory = fakeDirectory(names);
    let clock = NOW;
    state.dependencies.now = () => clock;
    const looked: string[] = [];
    const lstat = state.dependencies.lstat;
    state.dependencies.lstat = async (filePath) => {
      if (path.dirname(filePath) === directory && filePath.endsWith(".jsonl")) {
        looked.push(path.basename(filePath));
        // Each look costs a hundredth of the budget.
        clock += runWorkBudgetMs / 100;
        return youngStat();
      }
      return lstat(filePath);
    };

    const first = await reapPassthroughSessionsOnce(state.log, state.dependencies);
    const firstLooked = looked.splice(0);
    clock = NOW;
    await reapPassthroughSessionsOnce(state.log, state.dependencies);

    expect(first).toMatchObject({ leftovers: "partial", stopReason: "backlog_empty" });
    expect(firstLooked.length).toBeGreaterThan(0);
    expect(firstLooked.length).toBeLessThanOrEqual(100);
    expect(looked[0]).toBe(names[firstLooked.length]);
    expect(state.log.info).toHaveBeenCalledWith(expect.stringContaining("leftovers=partial"));
  });

  it("lists the store directory for the sweep asynchronously, letting other work in while it reads", async () => {
    const store = leftoverStore();
    const bystanders = 10_000;
    for (let index = 0; index < bystanders; index += 1) {
      writeFileSync(path.join(store.directory, `bystander-${String(index).padStart(5, "0")}.jsonl`), "");
    }
    orphan(store.directory, uuid(99, "e"), EXPIRED_AT);
    const ticker = macrotaskTicker();
    // From the drain's listing, which ends before any batch work, to the
    // sweep's first look at a transcript, which follows its own listing.
    let ticksAtDrainListing: number | undefined;
    let ticksAtFirstLook: number | undefined;
    const readdirSyncCalls = vi.spyOn(fs, "readdirSync");
    const opendirSyncCalls = vi.spyOn(fs, "opendirSync");

    let result: Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>;
    try {
      result = await store.run(LEFTOVER_RUN_AT, {
        listDirectory: async (directory) => {
          const names = await readdir(directory);
          ticksAtDrainListing = ticker.read();
          return names;
        },
        lstat: async (filePath) => {
          if (filePath.endsWith(".jsonl")) {
            ticksAtFirstLook ??= ticker.read();
          }
          return lstat(filePath);
        },
      });
    } finally {
      ticker.stop();
    }

    expect(result).toMatchObject({ leftovers: "complete", orphansRemoved: 1 });
    const listedSync = [...readdirSyncCalls.mock.calls, ...opendirSyncCalls.mock.calls].filter(
      ([listed]) => path.resolve(String(listed)) === store.directory,
    );
    expect(listedSync).toEqual([]);
    // A turn of the event loop at least every 512 of its 10,002 entries.
    expect((ticksAtFirstLook ?? 0) - (ticksAtDrainListing ?? 0)).toBeGreaterThanOrEqual(Math.floor(bystanders / 512));
  });

  /** Mid-write manifest names, which only the sweep's listing (faked here) holds: the drain never sees them. */
  const midWriteManifest = (label: string) => `.passthrough-reaper-${label}.quarantine.json.1.tmp`;

  it("keeps old orphans waiting until every listed quarantine manifest has been read, a bounded number a run", async () => {
    const store = leftoverStore();
    const { leftoverManifestReadsPerRun } = PASSTHROUGH_REAPER_BOUNDS;
    const named = uuid(1, "9");
    const control = uuid(2, "9");
    const namedFile = orphan(store.directory, named, EXPIRED_AT).filePath;
    const controlFile = orphan(store.directory, control, EXPIRED_AT).filePath;
    // One more than a run reads, and the one read last names an orphan.
    const manifests = Array.from({ length: leftoverManifestReadsPerRun + 1 }, (_, index) =>
      midWriteManifest(`bound-${String(index).padStart(5, "0")}`),
    );
    const manifestNames = new Set(manifests);
    const reads: string[] = [];
    const overrides: Partial<PassthroughReaperDependencies> = {
      openDirectory: fakeDirectory([...manifests, `${named}.jsonl`, `${control}.jsonl`]),
      readTextFile: async (filePath) => {
        const name = path.basename(filePath);
        if (manifestNames.has(name)) {
          reads.push(name);
          return name === manifests.at(-1) ? JSON.stringify({ generationId: named }) : "{}";
        }
        return readFile(filePath, "utf8");
      },
    };

    const first = await store.run(LEFTOVER_RUN_AT, overrides);

    expect(reads).toHaveLength(leftoverManifestReadsPerRun);
    expect(first).toMatchObject({ leftovers: "partial", orphansRemoved: 0, orphansKept: 0 });
    expect(existsSync(namedFile) && existsSync(controlFile)).toBe(true);
    expect(store.log.info).toHaveBeenCalledWith(expect.stringContaining("leftovers=partial"));

    const second = await store.run(LEFTOVER_RUN_AT, overrides);

    // Only the manifest left unread is read; it names one orphan, and the
    // control goes.
    expect(reads.slice(leftoverManifestReadsPerRun)).toEqual([manifests.at(-1)]);
    expect(second).toMatchObject({ leftovers: "complete", orphansRemoved: 1, orphansKept: 0 });
    expect(existsSync(namedFile)).toBe(true);
    expect(existsSync(controlFile)).toBe(false);
  });

  it("keeps an old orphan while a quarantine manifest cannot be read, and judges it once it can", async () => {
    const store = leftoverStore();
    const id = uuid(3, "9");
    const file = orphan(store.directory, id, EXPIRED_AT).filePath;
    const locked = midWriteManifest("locked");
    // Drained or renamed since the listing: it names nothing.
    const gone = midWriteManifest("gone");
    let readable = false;
    const overrides: Partial<PassthroughReaperDependencies> = {
      openDirectory: fakeDirectory([locked, gone, `${id}.jsonl`]),
      readTextFile: async (filePath) => {
        const name = path.basename(filePath);
        if (name === locked) {
          if (!readable) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return "{}";
        }
        if (name === gone) {
          throw Object.assign(new Error("no such file or directory"), { code: "ENOENT" });
        }
        return readFile(filePath, "utf8");
      },
    };

    const first = await store.run(LEFTOVER_RUN_AT, overrides);

    expect(first).toMatchObject({ leftovers: "partial", orphansRemoved: 0 });
    expect(existsSync(file)).toBe(true);

    readable = true;
    const second = await store.run(LEFTOVER_RUN_AT, overrides);

    expect(second).toMatchObject({ leftovers: "complete", orphansRemoved: 1 });
    expect(existsSync(file)).toBe(false);
  });

  it("writes no run line for leftovers it keeps for good, run after run, and names an unreadable preserved manifest once", async () => {
    const store = leftoverStore();
    const quarantinePath = path.join(store.directory, ".passthrough-reaper-garbled.quarantine");
    transcript(quarantinePath, uuid(4, "9"));
    const preservedPath = `${quarantinePath}.json.${LEFTOVER_RUN_AT - 8 * DAY_MS}.9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f.preserved`;
    writeFileSync(preservedPath, "{ not json");
    // And a transcript whose header is not its own.
    const misnamed = orphan(store.directory, uuid(5, "9"), EXPIRED_AT, { id: uuid(6, "9") }).filePath;

    const results: Array<Awaited<ReturnType<typeof reapPassthroughSessionsOnce>>> = [];
    for (let run = 0; run < 3; run += 1) {
      results.push(await store.run(LEFTOVER_RUN_AT + run * 10 * MINUTE_MS));
    }

    for (const result of results) {
      expect(result).toMatchObject({
        stopReason: "backlog_empty",
        leftovers: "complete",
        preservedReclaimed: 0,
        preservedKept: 1,
        orphansRemoved: 0,
        orphansKept: 1,
      });
    }
    expect(store.log.info).not.toHaveBeenCalled();
    const warnings = store.log.warn.mock.calls.map(([line]) => String(line));
    expect(warnings.filter((line) => line.includes("cannot be parsed"))).toEqual([
      expect.stringContaining(preservedPath),
    ]);
    expect([preservedPath, quarantinePath, misnamed].every((filePath) => existsSync(filePath))).toBe(true);
  });

  it("reads each Trash page in a stretch that does not grow with the number of candidates", async () => {
    leftoverStore();
    const { leftoverTrashPageRows } = PASSTHROUGH_REAPER_BOUNDS;
    const lower = uuid(7, "9");
    const upper = uuid(8, "9");
    const legacy = "legacy-generation-7";
    const insert = getChatCatalogDb().prepare(
      `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
       VALUES ('chat', ?, 'default', ?, 1, ?)`,
    );
    const deletedAt = new Date(LEFTOVER_RUN_AT).toISOString();
    // Two full pages of snapshots of about 2KB, a few UUIDs each; three of
    // them name a candidate, one in capitals.
    for (let index = 0; index < leftoverTrashPageRows * 2; index += 1) {
      const named = index === 10 ? legacy : index === 150 ? lower : index === 350 ? upper.toUpperCase() : uuid(index, "5");
      insert.run(
        `agent:main:aa:${uuid(index, "8")}`,
        deletedAt,
        JSON.stringify({
          agentId: "main",
          currentSessionId: uuid(index, "7"),
          generationIds: [uuid(index, "6"), named],
          padding: "x".repeat(1_800),
        }),
      );
    }
    // As many candidates as one run's walks can bring: 1,000 preserved and
    // 2,000 orphans.
    const ids = [
      ...Array.from({ length: 2_997 }, (_, index) => uuid(index, "4")),
      lower,
      upper,
      legacy,
      "legacy-generation-8",
    ];
    const generations = ids.map((id) => ({ id, fileNames: [`${id}.jsonl`], filePaths: [] }));
    // Once first, so opening the stores is not timed.
    await PASSTHROUGH_LEFTOVER_QUERIES.scanGenerationReferences(generations.slice(0, 1), () => false);
    const marks = [performance.now()];

    const found = await PASSTHROUGH_LEFTOVER_QUERIES.scanGenerationReferences(generations, () => {
      marks.push(performance.now());
      return false;
    });
    marks.push(performance.now());

    expect([...(found ?? [])].toSorted()).toEqual([legacy, lower, upper].toSorted());
    // Each stretch between two looks at the clock is one page and a yield.
    // Testing every id against every row made a page of these 140 to 240ms.
    const stretches = marks.slice(1).map((mark, index) => mark - marks[index]);
    expect(stretches.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...stretches)).toBeLessThan(50);
  });
});
