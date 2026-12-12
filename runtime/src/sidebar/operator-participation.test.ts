import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionIndexMarkAllRead } from "../chat-catalog/session-index.js";
import { importChats } from "../chat-catalog/store.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import {
  extractOperatorTurnTimestamp,
  OPERATOR_BACKFILL_CURSOR_META_KEY,
  OPERATOR_BACKFILL_DONE_META_KEY,
  runOperatorParticipationBackfillBatch,
  seedOperatorParticipationFromIndex,
  SKIP_OPERATOR_BACKFILL_ENV,
  startOperatorParticipationBackfill,
  stopOperatorParticipationBackfill,
} from "./operator-participation-backfill.js";
import {
  getOperatorLastAt,
  OWNER_FALLBACK_OPERATOR_ID,
  PRIMARY_OWNER_META_KEY,
  recordOperatorParticipation,
  resolveOperatorIdForClient,
  resolveSidebarOperatorId,
} from "./operator-participation.js";
import { listSidebarChats } from "./store.js";

const OTHER_PROJECT = "20181ba8-ffd3-4c3b-ac5a-bdce297b45f6";

function makeClient(deviceId: string, opts?: { softwareActor?: string; platformSubject?: string }): GatewayClient {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      client: { id: "player-one-web", version: "1.0.0", platform: "web", mode: "ui" },
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      device: { id: deviceId, publicKey: "pk", signature: "sig", signedAt: Date.now() },
    },
    ...(opts?.softwareActor
      ? { internal: { platformCaller: { actor: opts.softwareActor } as never } }
      : opts?.platformSubject
        ? { internal: { platformToken: { subject: opts.platformSubject, deviceId } as never } }
        : {}),
  };
}

function installFakeAuth(deviceUsers: Record<string, PlayerOneAuthUser>, allUsers?: PlayerOneAuthUser[]): void {
  const users = allUsers ?? Object.values(deviceUsers);
  const byId = new Map(users.map((u) => [u.id, u]));
  const fake = {
    getUser: (id: string) => byId.get(id) ?? null,
    getUserByDeviceId: (deviceId: string) => deviceUsers[deviceId] ?? null,
    listUsers: () => users,
  } as unknown as PlayerOneAuthService;
  setProcessPlayerOneAuthServiceForTest(fake);
}

describe("session_operator_last: per-person participation, fallback adoption, and triggers", () => {
  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
    setProcessPlayerOneAuthServiceForTest(undefined);
    const db = getPlayerOneDb();
    const now = new Date().toISOString();
    db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, 'Other', ?, ?)").run(
      OTHER_PROJECT,
      now,
      now,
    );
  });

  afterEach(() => {
    stopOperatorParticipationBackfill();
    setProcessPlayerOneAuthServiceForTest(undefined);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
  });

  it("isolates each person's My chats list and sorts by their own last message", async () => {
    const alice: PlayerOneAuthUser = {
      id: "user-alice",
      username: "alice",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    const bob: PlayerOneAuthUser = {
      id: "user-bob",
      username: "bob",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-alice": alice, "dev-bob": bob });

    importChats([
      {
        sessionKey: "agent:main:aa:chat-1",
        sessionId: "s1",
        agentId: "main",
        title: "Chat 1",
        messageCount: 3,
        lastTextAt: "2026-12-12T20:00:00.000Z",
        createdAt: "2026-12-12T10:00:00.000Z",
        updatedAt: "2026-12-12T20:00:00.000Z",
      },
      {
        sessionKey: "agent:coder:aa:chat-2",
        sessionId: "s2",
        agentId: "coder",
        title: "Chat 2",
        messageCount: 2,
        lastTextAt: "2026-12-12T18:00:00.000Z",
        createdAt: "2026-12-12T10:00:00.000Z",
        updatedAt: "2026-12-12T18:00:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:agent-opened",
        sessionId: "s3",
        agentId: "main",
        title: "Agent opened",
        messageCount: 2,
        lastTextAt: "2026-12-12T21:00:00.000Z",
        createdAt: "2026-12-12T21:00:00.000Z",
        updatedAt: "2026-12-12T21:00:00.000Z",
      },
    ]);

    const aliceClient = makeClient("dev-alice");
    const bobClient = makeClient("dev-bob");
    const softwareClient = makeClient("dev-sw", { softwareActor: "sw-1" });

    // Alice writes in chat-1 at 12:00, then chat-2 at 14:00 (even though chat-1 had an agent reply at 20:00).
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:chat-1",
      agentId: "main",
      client: aliceClient,
      activityAtMs: Date.parse("2026-12-12T12:00:00.000Z"),
      emitEvent: false,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:coder:aa:chat-2",
      agentId: "coder",
      client: aliceClient,
      activityAtMs: Date.parse("2026-12-12T14:00:00.000Z"),
      emitEvent: false,
    });

    // Bob writes only in chat-1 at 19:00; software writes are refused (null).
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:chat-1",
      agentId: "main",
      client: bobClient,
      activityAtMs: Date.parse("2026-12-12T19:00:00.000Z"),
      emitEvent: false,
    });
    expect(resolveOperatorIdForClient(softwareClient)).toBeNull();
    await expect(
      recordOperatorParticipation({
        sessionKey: "agent:main:aa:agent-opened",
        agentId: "main",
        client: softwareClient,
        activityAtMs: Date.parse("2026-12-12T21:05:00.000Z"),
        emitEvent: false,
      }),
    ).resolves.toBeNull();

    // Alice sees chat-2 before chat-1 (her own last write order), and NOT agent-opened.
    const alicePage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient),
    });
    expect(alicePage.sessions.map((s) => s.sessionKey)).toEqual(["agent:coder:aa:chat-2", "agent:main:aa:chat-1"]);
    expect(alicePage.sessions[0].lastOperatorAt).toBe("2026-12-12T14:00:00.000Z");

    // Narrowing to agent main returns only Alice's main chat.
    const aliceMain = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      agentId: "main",
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient),
    });
    expect(aliceMain.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:chat-1"]);

    // Bob sees ONLY chat-1 (his own write), not Alice's chat-2.
    const bobPage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      participatedByOperatorId: resolveSidebarOperatorId(bobClient),
    });
    expect(bobPage.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:chat-1"]);
    expect(bobPage.sessions[0].lastOperatorAt).toBe("2026-12-12T19:00:00.000Z");
  });

  it("adopts __owner__ fallback rows once into the primary admin and never leaks them to non-admins or a second admin", async () => {
    importChats([
      {
        sessionKey: "agent:main:aa:legacy-1",
        sessionId: "l1",
        agentId: "main",
        title: "Legacy 1",
        messageCount: 2,
        createdAt: "2026-10-01T10:00:00.000Z",
        updatedAt: "2026-10-01T10:00:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:legacy-2",
        sessionId: "l2",
        agentId: "main",
        title: "Legacy 2",
        messageCount: 2,
        createdAt: "2026-10-02T10:00:00.000Z",
        updatedAt: "2026-10-02T10:00:00.000Z",
      },
    ]);

    // Before any auth user exists, writes land under OWNER_FALLBACK_OPERATOR_ID.
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-1",
      agentId: "main",
      activityAtMs: Date.parse("2026-10-01T10:00:00.000Z"),
      emitEvent: false,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-2",
      agentId: "main",
      activityAtMs: Date.parse("2026-10-02T10:00:00.000Z"),
      emitEvent: false,
    });
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");

    const admin1: PlayerOneAuthUser = {
      id: "admin-1",
      username: "frank",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    const admin2: PlayerOneAuthUser = {
      id: "admin-2",
      username: "co-admin",
      role: "admin",
      createdAt: "2026-01-02T00:00:00.000Z",
      isSeedUser: false,
    };
    const member: PlayerOneAuthUser = {
      id: "member-1",
      username: "teammate",
      role: "user",
      createdAt: "2026-01-03T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-a1": admin1, "dev-a2": admin2, "dev-m1": member });

    // Non-admin connects FIRST: must NOT adopt __owner__ rows!
    expect(resolveSidebarOperatorId(makeClient("dev-m1"))).toBe("member-1");
    expect(getOperatorLastAt("member-1", "agent:main:aa:legacy-1")).toBeNull();
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");

    // Pre-seed a newer timestamp for admin-1 on legacy-2 so conflict merge preserves MAX(last_at).
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-2",
      agentId: "main",
      operatorId: "admin-1",
      activityAtMs: Date.parse("2026-12-10T10:00:00.000Z"),
      emitEvent: false,
    });

    // Primary admin connects: adopts __owner__ rows once and records PRIMARY_OWNER_META_KEY.
    expect(resolveSidebarOperatorId(makeClient("dev-a1"))).toBe("admin-1");
    expect(getOperatorLastAt("admin-1", "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");
    expect(getOperatorLastAt("admin-1", "agent:main:aa:legacy-2")).toBe("2026-12-10T10:00:00.000Z");
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBeNull();
    const meta = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(PRIMARY_OWNER_META_KEY) as { value: string };
    expect(meta.value).toBe("admin-1");

    // Second admin connects: sees neither admin-1's rows nor any future __owner__ rows.
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-1",
      agentId: "main",
      operatorId: OWNER_FALLBACK_OPERATOR_ID,
      activityAtMs: Date.parse("2026-12-11T10:00:00.000Z"),
      emitEvent: false,
    });
    expect(resolveSidebarOperatorId(makeClient("dev-a2"))).toBe("admin-2");
    expect(getOperatorLastAt("admin-2", "agent:main:aa:legacy-1")).toBeNull();
  });

  it("keeps project_id in sync when a chat moves projects and scopes mark_all_read to participated chats", async () => {
    importChats([
      {
        sessionKey: "agent:main:aa:moved",
        sessionId: "m1",
        agentId: "main",
        title: "Moved",
        messageCount: 2,
        unreadAgentCount: 2,
        createdAt: "2026-12-12T10:00:00.000Z",
        updatedAt: "2026-12-12T10:00:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:unwritten",
        sessionId: "u1",
        agentId: "main",
        title: "Unwritten",
        messageCount: 2,
        unreadAgentCount: 3,
        createdAt: "2026-12-12T11:00:00.000Z",
        updatedAt: "2026-12-12T11:00:00.000Z",
      },
    ]);
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:moved",
      agentId: "main",
      operatorId: "op-1",
      activityAtMs: Date.parse("2026-12-12T10:05:00.000Z"),
      emitEvent: false,
    });

    // Move chat to OTHER_PROJECT -> trigger updates session_operator_last.project_id.
    setSessionProjectId("agent:main:aa:moved", OTHER_PROJECT);
    const inDefault = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      participatedByOperatorId: "op-1",
    });
    const inOther = listSidebarChats({
      projectId: OTHER_PROJECT,
      folder: null,
      participatedByOperatorId: "op-1",
    });
    expect(inDefault.sessions).toHaveLength(0);
    expect(inOther.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:moved"]);

    // mark_all_read with participatedByOperatorId clears only participated chats, leaving unwritten unread.
    const dryRun = sessionIndexMarkAllRead({ participatedByOperatorId: "op-1", dryRun: true });
    expect(dryRun.count).toBe(1);
    const cleared = sessionIndexMarkAllRead({ participatedByOperatorId: "op-1" });
    expect(cleared.sessionKeys).toEqual(["agent:main:aa:moved"]);
    const remaining = sessionIndexMarkAllRead({ dryRun: true });
    expect(remaining.count).toBe(1);
  });

  it("backfills resumably in bounded idempotent batches and respects skip", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "p1-backfill-"));
    try {
      const db = getPlayerOneDb();
      const writeTranscript = (
        name: string,
        lines: unknown[],
      ): { filePath: string; offsets: Array<{ seq: number; byteStart: number; byteLen: number; ts: number }> } => {
        const filePath = path.join(dir, `${name}.jsonl`);
        let offset = 0;
        const chunks: string[] = [];
        const offsets: Array<{ seq: number; byteStart: number; byteLen: number; ts: number }> = [];
        lines.forEach((line, idx) => {
          const text = `${JSON.stringify(line)}\n`;
          const byteLen = Buffer.byteLength(text, "utf8");
          chunks.push(text);
          offsets.push({
            seq: idx + 1,
            byteStart: offset,
            byteLen,
            ts: Date.parse("2026-12-01T12:00:00.000Z") + idx * 1000,
          });
          offset += byteLen;
        });
        writeFileSync(filePath, chunks.join(""), "utf8");
        return { filePath, offsets };
      };

      const tVoice = writeTranscript("voice", [
        {
          message: {
            role: "user",
            content: "Hello voice",
            timestamp: Date.parse("2026-12-09T13:00:00.000Z"),
            remoteLiveVoice: { speaker: "operator" },
          },
        },
        {
          message: {
            role: "user",
            content: "[system] Remote live voice call ended",
            timestamp: Date.parse("2026-12-09T13:05:00.000Z"),
            provenance: { kind: "internal_system" },
          },
        },
      ]);
      const tAcp = writeTranscript("acp", [
        {
          message: {
            role: "user",
            content: "Worker brief from lead",
            timestamp: Date.parse("2026-12-10T10:00:00.000Z"),
            provenance: { kind: "inter_session", origin: "operator" },
          },
        },
      ]);
      const tOldAa = writeTranscript("oldaa", [
        { message: { role: "user", content: "Ship the release", timestamp: Date.parse("2026-06-15T09:00:00.000Z") } },
      ]);
      const tContactTg = writeTranscript("tg", [
        { message: { role: "user", content: "nice its sam", timestamp: Date.parse("2026-10-30T09:00:00.000Z") } },
      ]);

      importChats([
        {
          sessionKey: "agent:main:aa:01-old",
          sessionId: "s-old",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-06-15T09:00:00.000Z",
          updatedAt: "2026-06-15T09:00:00.000Z",
        },
        {
          sessionKey: "agent:main:acp:02-worker",
          sessionId: "s-acp",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:00:00.000Z",
        },
        {
          sessionKey: "agent:main:telegram:03-contact",
          sessionId: "s-tg",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-10-30T09:00:00.000Z",
          updatedAt: "2026-10-30T09:00:00.000Z",
        },
        {
          sessionKey: "agent:main:voice:04-call",
          sessionId: "s-voice",
          agentId: "main",
          messageCount: 2,
          createdAt: "2026-12-09T13:00:00.000Z",
          updatedAt: "2026-12-09T13:05:00.000Z",
        },
        {
          sessionKey: "agent:main:a2a:05-stranger",
          sessionId: "s-a2a",
          agentId: "main",
          messageCount: 1,
          lastExternalUserAt: "2026-12-11T10:00:00.000Z",
          createdAt: "2026-12-11T10:00:00.000Z",
          updatedAt: "2026-12-11T10:00:00.000Z",
        },
      ]);

      const insertIdx = db.prepare(
        `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
         VALUES (?, ?, 1, 100, 1000, '2026-12-12T00:00:00.000Z')`,
      );
      const insertOff = db.prepare(
        `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
         VALUES (?, ?, ?, ?, 'message', 'user', ?)`,
      );
      for (const [sid, t] of [
        ["s-old", tOldAa],
        ["s-acp", tAcp],
        ["s-tg", tContactTg],
        ["s-voice", tVoice],
      ] as const) {
        insertIdx.run(sid, t.filePath);
        for (const o of t.offsets) {
          insertOff.run(sid, o.seq, o.byteStart, o.byteLen, o.ts);
        }
      }

      // Fast seed skips a2a stranger chat.
      expect(seedOperatorParticipationFromIndex(db, "op-1")).toBe(0);

      // Batch 1 (size 2): processes 01-old and 02-worker, leaves cursor set and done UNSET (resumable after restart).
      const b1 = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 2 });
      expect(b1.done).toBe(false);
      expect(b1.scanned).toBe(2);
      expect(b1.recorded).toBe(1);
      expect(b1.cursor).toBe("agent:main:acp:02-worker");
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY),
      ).toBeUndefined();
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_CURSOR_META_KEY),
      ).toEqual({
        value: "agent:main:acp:02-worker",
      });

      // Batch 2 (size 2): resumes from cursor -> processes 03-contact (excluded) and 04-call (voice, included).
      const b2 = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 2 });
      expect(b2.done).toBe(false);
      expect(b2.scanned).toBe(2);
      expect(b2.recorded).toBe(1);

      // Batch 3: hits end -> sets done flag and clears cursor.
      const b3 = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 2 });
      expect(b3.done).toBe(true);
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY),
      ).toBeDefined();
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_CURSOR_META_KEY),
      ).toBeUndefined();

      expect(getOperatorLastAt("op-1", "agent:main:aa:01-old")).toBe("2026-06-15T09:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:voice:04-call")).toBe("2026-12-09T13:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:acp:02-worker")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:telegram:03-contact")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:a2a:05-stranger")).toBeNull();

      // Re-running after done is a no-op.
      const b4 = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 2 });
      expect(b4).toEqual({ done: true, scanned: 0, recorded: 0, cursor: null });

      // Skip option prevents starting backfill.
      vi.stubEnv(SKIP_OPERATOR_BACKFILL_ENV, "1");
      startOperatorParticipationBackfill();
      vi.unstubAllEnvs();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies transcript lines conservatively", () => {
    const ts = Date.parse("2026-12-12T15:00:00.000Z");
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "hi",
            timestamp: ts,
            provenance: { kind: "external_user", origin: "operator" },
          },
        },
        ts,
      ),
    ).toBe("2026-12-12T15:00:00.000Z");
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "hi",
            timestamp: ts,
            provenance: { kind: "external_user", origin: "direct" },
          },
        },
        ts,
      ),
    ).toBeNull();
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "hi",
            timestamp: ts,
            provenance: { kind: "remote_peer", origin: "operator" },
          },
        },
        ts,
      ),
    ).toBeNull();
  });
});
