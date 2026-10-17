import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatSessionArchiveTimestamp } from "../config/sessions/artifacts.js";
import {
  captureChatTrashProof,
  createChatTrashProofCaptureContext,
  dropCapturedChatTrashHistoryIndexes,
  restoreCapturedDeletedChatTranscript,
  verifyCapturedChatTrashGenerationsAbsent,
  verifyChatTrashProofIdentity,
  type ChatTrashProofSnapshotV1,
} from "./chat-trash-proof.js";

const CURRENT_ID = "11111111-1111-4111-8111-111111111111";
const PREVIOUS_ID = "22222222-2222-4222-8222-222222222222";
const OLDEST_ID = "33333333-3333-4333-8333-333333333333";
const CURRENT_CREATED_AT = "2026-07-18T12:00:00.000Z";
const PREVIOUS_CREATED_AT = "2026-07-17T11:00:00.000Z";
const OLDEST_CREATED_AT = "2026-07-16T10:00:00.000Z";

let root = "";
let stateDir = "";
let homeDir = "";
let sessionsDir = "";
let storePath = "";
let originalEnvironment: Record<string, string | undefined>;

function writeTranscript(filePath: string, sessionId: string, timestamp: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({
      type: "session",
      version: 1,
      id: sessionId,
      timestamp,
      cwd: "/workspace",
    })}\n`,
    "utf8",
  );
}

function writeRestartHeaderRaceTranscript(filePath: string, provenanceKind = "internal_system", restartId?: string) {
  const leadingId = "44444444-4444-4444-8444-444444444444";
  const leadingTimestamp = "2026-07-18T12:00:00.750Z";
  const runId = "interrupted-run";
  fs.writeFileSync(
    filePath,
    [
      {
        type: "session",
        version: 3,
        id: leadingId,
        timestamp: leadingTimestamp,
        cwd: "/gateway",
      },
      {
        type: "message",
        id: "restart-notice",
        parentId: null,
        timestamp: leadingTimestamp,
        message: {
          role: "user",
          content: "[system] The gateway restarted.",
          timestamp: Date.parse(leadingTimestamp),
          idempotencyKey: restartId ? `${runId}:gateway-restart:${restartId}` : `${runId}:gateway-restart`,
          provenance: { kind: provenanceKind },
          playerOneSystem: {
            type: "gateway-restart",
            severity: "warn",
            rollupKey: "gateway-restart",
            data: {
              runId,
              interruptedAt: Date.parse(CURRENT_CREATED_AT),
              ...(restartId ? { restartId, restartCount: 1, rootRunId: runId } : {}),
            },
          },
        },
      },
      {
        type: "session",
        version: 3,
        id: CURRENT_ID,
        timestamp: CURRENT_CREATED_AT,
        cwd: "/workspace",
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
    "utf8",
  );
}

function resetArchivePath(directory: string, sessionId: string, successorCreatedAt: string): string {
  return path.join(
    directory,
    `${sessionId}.jsonl.reset.${formatSessionArchiveTimestamp(Date.parse(successorCreatedAt))}`,
  );
}

function deletedArchivePath(directory: string, sessionId: string): string {
  return path.join(
    directory,
    `${sessionId}.jsonl.deleted.${formatSessionArchiveTimestamp(Date.parse("2026-07-18T13:00:00.000Z"))}`,
  );
}

function capture(): ChatTrashProofSnapshotV1 {
  return captureChatTrashProof({
    sessionKey: "agent:main:aa:trash-proof",
    agentId: "main",
    currentSessionId: CURRENT_ID,
    storePath,
    parentKey: "agent:main:aa:parent",
    parentRelation: "parentSessionKey",
  });
}

function seedThreeGenerationLineage(): string[] {
  const legacyDir = path.join(homeDir, ".1p", "sessions");
  const paths = [
    path.join(sessionsDir, `${CURRENT_ID}.jsonl`),
    deletedArchivePath(legacyDir, CURRENT_ID),
    resetArchivePath(sessionsDir, PREVIOUS_ID, CURRENT_CREATED_AT),
    resetArchivePath(sessionsDir, OLDEST_ID, PREVIOUS_CREATED_AT),
  ];
  writeTranscript(paths[0], CURRENT_ID, CURRENT_CREATED_AT);
  writeTranscript(paths[1], CURRENT_ID, CURRENT_CREATED_AT);
  writeTranscript(paths[2], PREVIOUS_ID, PREVIOUS_CREATED_AT);
  writeTranscript(paths[3], OLDEST_ID, OLDEST_CREATED_AT);
  return paths;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "chat-trash-proof-"));
  stateDir = path.join(root, "state");
  homeDir = path.join(root, "home");
  sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  storePath = path.join(sessionsDir, "sessions.json");
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  originalEnvironment = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_HOME = homeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe("chat Trash transcript proof", () => {
  it("captures an immutable versioned snapshot across resolver paths and reset lineage", () => {
    seedThreeGenerationLineage();

    const snapshot = capture();

    expect(snapshot).toMatchObject({
      version: 1,
      sessionKey: "agent:main:aa:trash-proof",
      agentId: "main",
      currentSessionId: CURRENT_ID,
      parent: {
        key: "agent:main:aa:parent",
        relation: "parentSessionKey",
      },
      lineageStatus: "complete",
      generationIds: [CURRENT_ID, PREVIOUS_ID, OLDEST_ID],
      probeErrors: [],
      issues: [],
    });
    expect(snapshot.generations[0]?.variants.map((variant) => variant.kind)).toEqual(["deleted", "live"]);
    expect(snapshot.generations[1]?.variants).toEqual([
      expect.objectContaining({
        kind: "reset",
        header: expect.objectContaining({ id: PREVIOUS_ID }),
      }),
    ]);
    expect(snapshot.generations[2]?.variants).toEqual([
      expect.objectContaining({
        kind: "reset",
        header: expect.objectContaining({ id: OLDEST_ID }),
      }),
    ]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.generations)).toBe(true);
    expect(Object.isFrozen(snapshot.generations[0]?.variants)).toBe(true);
  });

  it("records header identity mismatches instead of accepting the transcript", () => {
    writeTranscript(path.join(sessionsDir, `${CURRENT_ID}.jsonl`), PREVIOUS_ID, CURRENT_CREATED_AT);

    const snapshot = capture();

    expect(snapshot.lineageStatus).toBe("ambiguous");
    expect(snapshot.generations[0]?.variants).toEqual([]);
    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        code: "transcript_header_session_id_mismatch",
        sessionId: CURRENT_ID,
      }),
    ]);
  });

  it("accepts only the known gateway-restart duplicate-header race", () => {
    const transcriptPath = path.join(sessionsDir, `${CURRENT_ID}.jsonl`);
    writeRestartHeaderRaceTranscript(transcriptPath);

    const snapshot = capture();

    expect(snapshot.lineageStatus).toBe("complete");
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.generations[0]?.variants).toEqual([
      expect.objectContaining({
        path: fs.realpathSync(transcriptPath),
        header: expect.objectContaining({ id: CURRENT_ID }),
        headerAnomaly: {
          code: "gateway_restart_duplicate_header",
          leadingSessionId: "44444444-4444-4444-8444-444444444444",
        },
      }),
    ]);
  });

  it("accepts the restart-GUID form of the known duplicate-header race", () => {
    const transcriptPath = path.join(sessionsDir, `${CURRENT_ID}.jsonl`);
    writeRestartHeaderRaceTranscript(transcriptPath, "internal_system", "55555555-5555-4555-8555-555555555555");

    const snapshot = capture();

    expect(snapshot.lineageStatus).toBe("complete");
    expect(snapshot.issues).toEqual([]);
    expect(snapshot.generations[0]?.variants[0]).toEqual(
      expect.objectContaining({
        headerAnomaly: expect.objectContaining({ code: "gateway_restart_duplicate_header" }),
      }),
    );
  });

  it("does not accept user content between mismatched and expected headers", () => {
    writeRestartHeaderRaceTranscript(path.join(sessionsDir, `${CURRENT_ID}.jsonl`), "external_user");

    const snapshot = capture();

    expect(snapshot.lineageStatus).toBe("ambiguous");
    expect(snapshot.issues).toEqual([expect.objectContaining({ code: "transcript_header_session_id_mismatch" })]);
  });

  it("records malformed headers as proof issues rather than filesystem errors", () => {
    fs.writeFileSync(path.join(sessionsDir, `${CURRENT_ID}.jsonl`), "{not-json}\n", "utf8");

    const snapshot = capture();

    expect(snapshot.lineageStatus).toBe("ambiguous");
    expect(snapshot.probeErrors).toEqual([]);
    expect(snapshot.issues).toEqual([
      expect.objectContaining({
        code: "invalid_transcript_header",
        sessionId: CURRENT_ID,
      }),
    ]);
  });

  it("distinguishes an absent current transcript from a filesystem probe error", () => {
    const absent = capture();
    expect(absent.lineageStatus).toBe("current_absent");
    expect(absent.missing.length).toBeGreaterThan(0);
    expect(absent.probeErrors).toEqual([]);
    expect(verifyCapturedChatTrashGenerationsAbsent(absent)).toMatchObject({
      ok: true,
      capturedGenerationsAbsent: true,
      completeHistoryAbsent: false,
      lineageStatus: "current_absent",
    });

    const blockingPath = path.join(root, "not-a-directory");
    fs.writeFileSync(blockingPath, "file", "utf8");
    const failed = captureChatTrashProof({
      sessionKey: "agent:main:aa:probe-error",
      agentId: "main",
      currentSessionId: CURRENT_ID,
      storePath: path.join(blockingPath, "sessions.json"),
    });
    expect(failed.lineageStatus).toBe("probe_error");
    expect(failed.probeErrors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "ENOTDIR" })]));
  });

  it("rejects requested and runtime identity drift but accepts an already-absent store row", () => {
    const snapshot = capture();
    expect(
      verifyChatTrashProofIdentity({
        snapshot,
        requestedSessionKey: snapshot.sessionKey,
        requestedSessionId: snapshot.currentSessionId,
        runtime: null,
      }),
    ).toEqual({ ok: true, runtimeState: "already_absent" });

    expect(
      verifyChatTrashProofIdentity({
        snapshot,
        requestedSessionKey: snapshot.sessionKey,
        requestedSessionId: snapshot.currentSessionId,
        runtime: {
          sessionKey: snapshot.sessionKey,
          sessionId: PREVIOUS_ID,
          agentId: snapshot.agentId,
        },
      }),
    ).toMatchObject({ ok: false, code: "runtime_session_id_mismatch" });

    expect(
      verifyChatTrashProofIdentity({
        snapshot,
        requestedSessionKey: "agent:main:aa:different",
        requestedSessionId: snapshot.currentSessionId,
      }),
    ).toMatchObject({ ok: false, code: "requested_session_key_mismatch" });
  });

  it("proves every captured generation absent and detects a later archive", () => {
    seedThreeGenerationLineage();
    const snapshot = capture();
    for (const generation of snapshot.generations) {
      for (const variant of generation.variants) {
        fs.rmSync(variant.path);
      }
    }

    const absent = verifyCapturedChatTrashGenerationsAbsent(snapshot);
    expect(absent).toMatchObject({
      ok: true,
      capturedGenerationsAbsent: true,
      completeHistoryAbsent: true,
      lineageStatus: "complete",
      generationIds: [CURRENT_ID, PREVIOUS_ID, OLDEST_ID],
      remainingPaths: [],
      probeErrors: [],
    });

    const lateArchive = resetArchivePath(sessionsDir, PREVIOUS_ID, CURRENT_CREATED_AT);
    writeTranscript(lateArchive, PREVIOUS_ID, PREVIOUS_CREATED_AT);
    const present = verifyCapturedChatTrashGenerationsAbsent(snapshot);
    expect(present.ok).toBe(false);
    expect(present.completeHistoryAbsent).toBe(false);
    expect(present.remainingPaths).toContain(fs.realpathSync(lateArchive));
  });

  it("drops paging-index artifacts for every captured generation and reports failures", () => {
    seedThreeGenerationLineage();
    const snapshot = capture();
    const calls: string[] = [];

    const result = dropCapturedChatTrashHistoryIndexes(snapshot, (sessionId) => {
      calls.push(sessionId);
      if (sessionId === PREVIOUS_ID) {
        throw new Error("index busy");
      }
    });

    expect(calls).toEqual([CURRENT_ID, PREVIOUS_ID, OLDEST_ID]);
    expect(result).toEqual({
      ok: false,
      droppedSessionIds: [CURRENT_ID, OLDEST_ID],
      failures: [{ sessionId: PREVIOUS_ID, message: "index busy" }],
    });
  });

  it("restores only the proven deleted current generation and keeps reset lineage archived", () => {
    const deleted = deletedArchivePath(sessionsDir, CURRENT_ID);
    const reset = resetArchivePath(sessionsDir, PREVIOUS_ID, CURRENT_CREATED_AT);
    writeTranscript(deleted, CURRENT_ID, CURRENT_CREATED_AT);
    writeTranscript(reset, PREVIOUS_ID, PREVIOUS_CREATED_AT);
    const snapshot = capture();

    const result = restoreCapturedDeletedChatTranscript({ snapshot, storePath });

    expect(result.archivePath).toBe(snapshot.generations[0]?.variants[0]?.path);
    expect(path.basename(result.livePath)).toBe(`${CURRENT_ID}.jsonl`);
    expect(fs.existsSync(deleted)).toBe(false);
    expect(fs.existsSync(result.livePath)).toBe(true);
    expect(fs.existsSync(reset)).toBe(true);
    expect(result.snapshot.generations[0]?.variants).toEqual([
      expect.objectContaining({ kind: "live", path: result.livePath }),
    ]);
    expect(result.snapshot.generations[1]?.variants).toEqual([expect.objectContaining({ kind: "reset" })]);
  });

  it("does not overwrite a live transcript created after the archive proof", () => {
    const deleted = deletedArchivePath(sessionsDir, CURRENT_ID);
    const live = path.join(sessionsDir, `${CURRENT_ID}.jsonl`);
    writeTranscript(deleted, CURRENT_ID, CURRENT_CREATED_AT);
    const snapshot = capture();
    writeTranscript(live, CURRENT_ID, CURRENT_CREATED_AT);

    expect(() => restoreCapturedDeletedChatTranscript({ snapshot, storePath })).toThrow();
    expect(fs.existsSync(deleted)).toBe(true);
    expect(fs.existsSync(live)).toBe(true);
  });

  it("restores the newest valid deleted archive and retains older copies as Trash evidence", () => {
    const older = path.join(
      sessionsDir,
      `${CURRENT_ID}.jsonl.deleted.${formatSessionArchiveTimestamp(Date.parse("2026-07-18T12:30:00.000Z"))}`,
    );
    const newer = deletedArchivePath(sessionsDir, CURRENT_ID);
    writeTranscript(older, CURRENT_ID, CURRENT_CREATED_AT);
    writeTranscript(newer, CURRENT_ID, CURRENT_CREATED_AT);
    const snapshot = capture();

    const result = restoreCapturedDeletedChatTranscript({ snapshot, storePath });

    expect(result.archivePath).toBe(
      snapshot.generations[0]?.variants.find(
        (variant) => variant.archiveTimestampMs === Date.parse("2026-07-18T13:00:00.000Z"),
      )?.path,
    );
    expect(fs.existsSync(newer)).toBe(false);
    expect(fs.existsSync(older)).toBe(true);
    expect(result.snapshot.generations[0]?.variants.map((variant) => variant.kind).toSorted()).toEqual([
      "deleted",
      "live",
    ]);
  });

  it("indexes a large transcript directory once per shared migration capture pass", () => {
    const sessionIds = Array.from(
      { length: 200 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    );
    for (const sessionId of sessionIds) {
      writeTranscript(path.join(sessionsDir, `${sessionId}.jsonl`), sessionId, CURRENT_CREATED_AT);
    }
    const readdir = vi.spyOn(fs, "readdirSync");
    const captureContext = createChatTrashProofCaptureContext();

    for (const sessionId of sessionIds) {
      captureChatTrashProof({
        sessionKey: `agent:main:${sessionId}`,
        agentId: "main",
        currentSessionId: sessionId,
        storePath,
        captureContext,
      });
    }

    const sessionDirectoryScans = readdir.mock.calls.filter(
      ([directory]) => path.resolve(String(directory)) === path.resolve(sessionsDir),
    );
    expect(sessionDirectoryScans).toHaveLength(1);
    expect(captureContext.stats.indexedNames).toBeGreaterThanOrEqual(sessionIds.length);
    expect(captureContext.stats.candidateNameLookups).toBeLessThanOrEqual(sessionIds.length * 2);
    readdir.mockRestore();
  });

  it("records a directory probe failure in the capture that met it, and lists the directory again for the next", () => {
    writeTranscript(path.join(sessionsDir, `${CURRENT_ID}.jsonl`), CURRENT_ID, CURRENT_CREATED_AT);
    const originalReaddir = fs.readdirSync;
    let denied = true;
    const readdir = vi.spyOn(fs, "readdirSync").mockImplementation(((directory: fs.PathLike, options?: unknown) => {
      if (denied && path.resolve(String(directory)) === path.resolve(sessionsDir)) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return originalReaddir(directory, options as never);
    }) as typeof fs.readdirSync);
    const captureContext = createChatTrashProofCaptureContext();
    const capture = (sessionKey: string) =>
      captureChatTrashProof({ sessionKey, agentId: "main", currentSessionId: CURRENT_ID, storePath, captureContext });

    const first = capture("agent:main:first-probe");
    const second = capture("agent:main:second-probe");
    denied = false;
    const third = capture("agent:main:third-probe");
    const fourth = capture("agent:main:fourth-probe");

    // Each capture that met the failure records it, and none hands it on: a
    // transient failure must not leave the rest of a pass unproven (#10).
    expect(first.lineageStatus).toBe("probe_error");
    expect(second.lineageStatus).toBe("probe_error");
    expect(first.probeErrors.map((error) => error.code)).toContain("EACCES");
    expect(second.probeErrors.map((error) => error.code)).toContain("EACCES");
    expect(third.lineageStatus).toBe("complete");
    expect(third.probeErrors).toEqual([]);
    expect(fourth.lineageStatus).toBe("complete");
    // A listing that succeeded is still reused for the rest of the pass.
    expect(
      readdir.mock.calls.filter(([directory]) => path.resolve(String(directory)) === path.resolve(sessionsDir)),
    ).toHaveLength(3);
  });

  it("keeps shared capture inventories scoped to each agent's candidate directories", () => {
    const workerSessionsDir = path.join(stateDir, "agents", "worker", "sessions");
    const workerStorePath = path.join(workerSessionsDir, "sessions.json");
    const mainLive = path.join(sessionsDir, `${CURRENT_ID}.jsonl`);
    const workerDeleted = deletedArchivePath(workerSessionsDir, CURRENT_ID);
    writeTranscript(mainLive, CURRENT_ID, CURRENT_CREATED_AT);
    writeTranscript(workerDeleted, CURRENT_ID, CURRENT_CREATED_AT);
    const captureContext = createChatTrashProofCaptureContext();

    captureChatTrashProof({
      sessionKey: "agent:worker:shared-id",
      agentId: "worker",
      currentSessionId: CURRENT_ID,
      storePath: workerStorePath,
      captureContext,
    });
    const main = captureChatTrashProof({
      sessionKey: "agent:main:shared-id",
      agentId: "main",
      currentSessionId: CURRENT_ID,
      storePath,
      captureContext,
    });

    expect(main.generations[0]?.variants).toEqual([
      expect.objectContaining({ kind: "live", path: fs.realpathSync(mainLive) }),
    ]);
  });
});
