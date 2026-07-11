import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { closeDb, DEFAULT_PROJECT_ID, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import { createProject } from "../../plugin/src/projects.js";
import { registerSessionIndexRpcs } from "../../plugin/src/rpc/session-index.js";
import {
  sessionIndexCount,
  sessionIndexDelete,
  sessionIndexList,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexRepairSessionIds,
} from "../../plugin/src/session-index.js";

let tmpDir: string;

beforeEach(() => {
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
  messageCount?: number;
  projectId?: string;
  updatedAt?: string;
  lastTextAt?: string;
}) {
  getDb().prepare(
    `INSERT INTO session_index
       (sessionKey, sessionId, agentId, projectId, title, messageCount, createdAt, updatedAt, lastTextAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    params.sessionKey,
    params.sessionId ?? "",
    params.agentId ?? "main",
    params.projectId ?? DEFAULT_PROJECT_ID,
    params.title ?? null,
    params.messageCount ?? 1,
    "2026-05-01T00:00:00.000Z",
    params.updatedAt ?? "2026-05-01T00:00:00.000Z",
    params.lastTextAt ?? "2026-05-01T00:00:00.000Z",
  );
}

describe("sessionIndexList", () => {
  it("defaults legacy inserts to Default and keeps project filtering aligned with count", () => {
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
  });
});

describe("sessionIndexDelete", () => {
  it("returns true when a row matches and soft-deletes it", () => {
    insertRow({ sessionKey: "agent:main:aa:real-chat", sessionId: "sid-1" });

    expect(sessionIndexDelete("agent:main:aa:real-chat")).toBe(true);

    // The row is now hidden from the default (non-deleted) listing.
    const visible = sessionIndexList({ agentId: "main", includeDeleted: false });
    expect(visible.map((r) => r.sessionKey)).not.toContain("agent:main:aa:real-chat");
  });

  it("returns false for a key that matches nothing (e.g. a truncated key)", () => {
    insertRow({ sessionKey: "agent:main:aa:real-chat", sessionId: "sid-1" });

    // A truncated/wrong key matches no row -- the bug was this reading as "ok".
    expect(sessionIndexDelete("agent:main:aa:real-ch")).toBe(false);

    // The real row is untouched.
    const visible = sessionIndexList({ agentId: "main", includeDeleted: false });
    expect(visible.map((r) => r.sessionKey)).toContain("agent:main:aa:real-chat");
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
