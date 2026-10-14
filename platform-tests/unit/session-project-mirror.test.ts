import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  closePlayerOneDb,
  getPlayerOneDb,
  setPlayerOneDbPathForTests,
} from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  createProject,
  DEFAULT_PROJECT_ID,
  getSessionProjectIds,
  setSessionProjectId,
} from "player-one/plugin-sdk/projects";
import { sessionIndexReconcileProjectMirror } from "../../runtime/src/chat-catalog/session-index.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "session-project-mirror-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function insertIndexRow(
  sessionKey: string,
  projectId: string,
  updatedAt = "2026-07-01T12:00:00.000Z",
) {
  const db = getPlayerOneDb();
  db.prepare(
    `INSERT INTO session_index
         (sessionKey, sessionId, agentId, projectId, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sessionKey, `id:${sessionKey}`, "main", projectId, updatedAt, updatedAt);
  // The runtime-owned schema now repairs Project scope on INSERT. Corrupt the
  // mirror explicitly to preserve this boot-reconciliation regression shape.
  db.prepare("UPDATE session_index SET projectId = ? WHERE sessionKey = ?").run(
    projectId,
    sessionKey,
  );
}

function readIndexRow(sessionKey: string): { projectId: string; updatedAt: string } | undefined {
  return getPlayerOneDb()
    .prepare("SELECT projectId, updatedAt FROM session_index WHERE sessionKey = ?")
    .get(sessionKey) as { projectId: string; updatedAt: string } | undefined;
}

describe("sessionIndexReconcileProjectMirror", () => {
  it("repairs a stale non-default Project mirror", () => {
    const authoritative = createProject({ name: "Authoritative" });
    const stale = createProject({ name: "Stale" });
    const sessionKey = "agent:main:aa:stale-project";
    setSessionProjectId(sessionKey, authoritative.id);
    insertIndexRow(sessionKey, stale.id);

    expect(sessionIndexReconcileProjectMirror()).toEqual({ scanned: 1, updated: 1 });
    expect(readIndexRow(sessionKey)?.projectId).toBe(authoritative.id);
  });

  it("restores Default Project when no authoritative row exists", () => {
    const stale = createProject({ name: "Implicit default" });
    const sessionKey = "agent:main:aa:missing-authority";
    insertIndexRow(sessionKey, stale.id);

    expect(getSessionProjectIds([sessionKey]).get(sessionKey)).toBe(DEFAULT_PROJECT_ID);
    expect(sessionIndexReconcileProjectMirror()).toEqual({ scanned: 1, updated: 1 });
    expect(readIndexRow(sessionKey)?.projectId).toBe(DEFAULT_PROJECT_ID);
  });

  it("is idempotent on a second pass", () => {
    const authoritative = createProject({ name: "Idempotent" });
    const stale = createProject({ name: "Old assignment" });
    const sessionKey = "agent:main:aa:idempotent";
    setSessionProjectId(sessionKey, authoritative.id);
    insertIndexRow(sessionKey, stale.id);

    expect(sessionIndexReconcileProjectMirror()).toEqual({ scanned: 1, updated: 1 });
    expect(sessionIndexReconcileProjectMirror()).toEqual({ scanned: 1, updated: 0 });
  });

  it("preserves updatedAt while repairing Project scope", () => {
    const authoritative = createProject({ name: "Keep recency" });
    const stale = createProject({ name: "Wrong recency" });
    const sessionKey = "agent:main:aa:keep-recency";
    const updatedAt = "2025-01-02T03:04:05.000Z";
    setSessionProjectId(sessionKey, authoritative.id);
    insertIndexRow(sessionKey, stale.id, updatedAt);

    sessionIndexReconcileProjectMirror();

    expect(readIndexRow(sessionKey)).toEqual({ projectId: authoritative.id, updatedAt });
  });

  it("does not invent a session_index row for an authoritative-only session", () => {
    const authoritative = createProject({ name: "No index row" });
    const sessionKey = "agent:main:aa:not-indexed";
    setSessionProjectId(sessionKey, authoritative.id);

    expect(sessionIndexReconcileProjectMirror()).toEqual({ scanned: 0, updated: 0 });
    expect(readIndexRow(sessionKey)).toBeUndefined();
  });
});
