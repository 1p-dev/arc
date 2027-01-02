import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionIndexMarkAllRead } from "../chat-catalog/session-index.js";
import { importChats } from "../chat-catalog/store.js";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "../gateway/player-one-auth-service.js";
import { sessionIndexHandlers } from "../gateway/server-methods/session-index.js";
import { sidebarHandlers } from "../gateway/server-methods/sidebar.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { subscribeDomainEvents } from "../infra/domain-events/bus.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { buildVoiceCallStartedEntry, endVoiceSession, startVoiceSession } from "../voice/sessions.js";
import {
  extractOperatorTurnTimestamp,
  isOperatorAaSessionKey,
  OPERATOR_BACKFILL_CURSOR_META_KEY,
  OPERATOR_BACKFILL_DONE_META_KEY,
  recordVoiceCallStartEntry,
  runOperatorParticipationBackfillBatch,
  seedOperatorParticipationFromIndex,
  SKIP_OPERATOR_BACKFILL_ENV,
  startOperatorParticipationBackfill,
  stopOperatorParticipationBackfill,
} from "./operator-participation-backfill.js";
import {
  ensurePrimaryOwnerAdoptedForClient,
  getOperatorLastAt,
  OWNER_FALLBACK_OPERATOR_ID,
  PRIMARY_OWNER_META_KEY,
  recordOperatorParticipation,
  resolveInboundParticipationChannel,
  resolveOperatorIdForClient,
  resolvePrimaryOwnerOperatorId,
  resolveSidebarOperatorId,
  shouldRecordAgentParticipation,
  shouldRecordChatSendParticipation,
  shouldRecordFastVoiceParticipation,
  shouldRecordHostedChatAppendParticipation,
  shouldRecordInboundChannelParticipation,
  shouldRecordQueuedPersonParticipation,
  shouldRecordStandardVoiceParticipation,
} from "./operator-participation.js";
import { listSidebarChats } from "./store.js";

const OTHER_PROJECT = "20181ba8-ffd3-4c3b-ac5a-bdce297b45f6";

function makeClient(
  deviceId: string | null,
  opts?: { softwareActor?: string; platformSubject?: string; scopes?: string[]; role?: string },
): GatewayClient {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      client: { id: "webchat-ui", version: "1.0.0", platform: "web", mode: "ui" },
      role: opts?.role ?? "operator",
      scopes: opts?.scopes ?? ["operator.admin", "operator.read", "operator.write"],
      ...(deviceId
        ? { device: { id: deviceId, publicKey: "pk", signature: "sig", signedAt: Date.now(), nonce: "n1" } }
        : {}),
    },
    ...(opts?.softwareActor
      ? { internal: { platformCaller: { actor: opts.softwareActor } as never } }
      : opts?.platformSubject
        ? { internal: { platformToken: { subject: opts.platformSubject, deviceId: deviceId ?? "tok-dev" } as never } }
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

  it("isolates each person's My chats list, sorts by their own last message, and gives software callers an empty view", async () => {
    const alice: PlayerOneAuthUser = {
      id: "user-alice",
      username: "alice",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: true,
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
        unreadAgentCount: 2,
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

    // Seed an unadopted __owner__ row too so we prove software never reads it.
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:agent-opened",
      agentId: "main",
      operatorId: OWNER_FALLBACK_OPERATOR_ID,
      activityAtMs: Date.parse("2026-12-12T21:00:00.000Z"),
      emitEvent: false,
    });

    // Software callers resolve to null on both write and read paths and get an empty My chats view.
    expect(resolveOperatorIdForClient(softwareClient)).toBeNull();
    expect(resolveSidebarOperatorId(softwareClient)).toBeNull();
    await expect(
      recordOperatorParticipation({
        sessionKey: "agent:main:aa:agent-opened",
        agentId: "main",
        client: softwareClient,
        activityAtMs: Date.parse("2026-12-12T21:05:00.000Z"),
        emitEvent: false,
      }),
    ).resolves.toBeNull();

    const softwareRespond = vi.fn();
    await sidebarHandlers["sidebar.chats.list"]({
      params: { projectId: DEFAULT_PROJECT_ID, folder: null, allProjects: true, participated: true },
      respond: softwareRespond,
      client: softwareClient,
    } as never);
    expect(softwareRespond).toHaveBeenCalledWith(true, { sessions: [], nextCursor: null });

    const softwareMarkRead = vi.fn();
    await sessionIndexHandlers["session_index.mark_all_read"]({
      params: { participated: true },
      respond: softwareMarkRead,
      client: softwareClient,
    } as never);
    expect(softwareMarkRead).toHaveBeenCalledWith(false, expect.objectContaining({ error: "owner_only" }));

    // Remove the __owner__ row so Alice's list reflects only her explicit writes below.
    getPlayerOneDb().prepare("DELETE FROM session_operator_last WHERE operator_id = ?").run(OWNER_FALLBACK_OPERATOR_ID);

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

    // Bob writes only in chat-1 at 19:00.
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:chat-1",
      agentId: "main",
      client: bobClient,
      activityAtMs: Date.parse("2026-12-12T19:00:00.000Z"),
      emitEvent: false,
    });

    // Alice sees chat-2 before chat-1 (her own last write order), and NOT agent-opened.
    const alicePage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient)!,
    });
    expect(alicePage.sessions.map((s) => s.sessionKey)).toEqual(["agent:coder:aa:chat-2", "agent:main:aa:chat-1"]);
    expect(alicePage.sessions[0].lastOperatorAt).toBe("2026-12-12T14:00:00.000Z");

    // Narrowing to agent main returns only Alice's main chat.
    const aliceMain = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      agentId: "main",
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient)!,
    });
    expect(aliceMain.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:chat-1"]);

    // Bob sees ONLY chat-1 (his own write), not Alice's chat-2.
    const bobPage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      participatedByOperatorId: resolveSidebarOperatorId(bobClient)!,
    });
    expect(bobPage.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:chat-1"]);
    expect(bobPage.sessions[0].lastOperatorAt).toBe("2026-12-12T19:00:00.000Z");
  });

  it("adopts __owner__ fallback rows ONLY for the seed user or sole admin, never for a co-admin connecting first", async () => {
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

    const seedAdmin: PlayerOneAuthUser = {
      id: "seed-user",
      username: "frank",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: true,
    };
    const coAdmin: PlayerOneAuthUser = {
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
    installFakeAuth({ "dev-seed": seedAdmin, "dev-a2": coAdmin, "dev-m1": member });

    // 1. Non-admin connects FIRST: must NOT adopt __owner__ rows!
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-m1"))).toBe(false);
    expect(resolveSidebarOperatorId(makeClient("dev-m1"))).toBe("member-1");
    expect(getOperatorLastAt("member-1", "agent:main:aa:legacy-1")).toBeNull();
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");

    // 2. Co-admin (isSeedUser: false) connects BEFORE the seed user: must NOT steal __owner__!
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-a2"))).toBe(false);
    expect(resolveSidebarOperatorId(makeClient("dev-a2"))).toBe("admin-2");
    expect(getOperatorLastAt("admin-2", "agent:main:aa:legacy-1")).toBeNull();
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");
    expect(
      getPlayerOneDb().prepare("SELECT value FROM player_one_meta WHERE key = ?").get(PRIMARY_OWNER_META_KEY),
    ).toBeUndefined();

    // Pre-seed a newer timestamp for seed-user on legacy-2 so conflict merge preserves MAX(last_at).
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-2",
      agentId: "main",
      operatorId: "seed-user",
      activityAtMs: Date.parse("2026-12-10T10:00:00.000Z"),
      emitEvent: false,
    });

    // 3. Seed user connects: adopts __owner__ rows once and records PRIMARY_OWNER_META_KEY.
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-seed"))).toBe(true);
    expect(resolveSidebarOperatorId(makeClient("dev-seed"))).toBe("seed-user");
    expect(getOperatorLastAt("seed-user", "agent:main:aa:legacy-1")).toBe("2026-10-01T10:00:00.000Z");
    expect(getOperatorLastAt("seed-user", "agent:main:aa:legacy-2")).toBe("2026-12-10T10:00:00.000Z");
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-1")).toBeNull();
    const meta = getPlayerOneDb()
      .prepare("SELECT value FROM player_one_meta WHERE key = ?")
      .get(PRIMARY_OWNER_META_KEY) as { value: string };
    expect(meta.value).toBe("seed-user");
  });

  it("leaves __owner__ rows unadopted on a multi-admin install with no seed user, but adopts for a sole admin", async () => {
    importChats([
      {
        sessionKey: "agent:main:aa:legacy-multi",
        sessionId: "lm1",
        agentId: "main",
        messageCount: 1,
        createdAt: "2026-10-01T10:00:00.000Z",
        updatedAt: "2026-10-01T10:00:00.000Z",
      },
    ]);
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:legacy-multi",
      agentId: "main",
      operatorId: OWNER_FALLBACK_OPERATOR_ID,
      activityAtMs: Date.parse("2026-10-01T10:00:00.000Z"),
      emitEvent: false,
    });

    const adminA: PlayerOneAuthUser = {
      id: "admin-a",
      username: "a",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    const adminB: PlayerOneAuthUser = {
      id: "admin-b",
      username: "b",
      role: "admin",
      createdAt: "2026-01-02T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-a": adminA, "dev-b": adminB });

    // Multi-admin without a seed user: ambiguous, so neither auto-claims __owner__.
    expect(resolvePrimaryOwnerOperatorId()).toBe(OWNER_FALLBACK_OPERATOR_ID);
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-a"))).toBe(false);
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-b"))).toBe(false);
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-multi")).toBe(
      "2026-10-01T10:00:00.000Z",
    );

    // When only one admin exists (sole admin), adoption succeeds.
    installFakeAuth({ "dev-a": adminA });
    expect(resolvePrimaryOwnerOperatorId()).toBe("admin-a");
    expect(await ensurePrimaryOwnerAdoptedForClient(makeClient("dev-a"))).toBe(true);
    expect(getOperatorLastAt("admin-a", "agent:main:aa:legacy-multi")).toBe("2026-10-01T10:00:00.000Z");
    expect(getOperatorLastAt(OWNER_FALLBACK_OPERATOR_ID, "agent:main:aa:legacy-multi")).toBeNull();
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

    // Delete-cascade trigger removes `session_operator_last` rows when `session_index` deletes the chat (M13).
    getPlayerOneDb().prepare("DELETE FROM session_index WHERE sessionKey = ?").run("agent:main:aa:moved");
    expect(getOperatorLastAt("op-1", "agent:main:aa:moved")).toBeNull();

    // Key-fragment hiding (`excludeSessionKeyContains`) applies to normal views, but is lifted in My chats (M12).
    importChats([
      {
        sessionKey: "agent:main:acp:participated-worker",
        sessionId: "acp-p1",
        agentId: "main",
        title: "Worker chat",
        messageCount: 2,
        createdAt: "2026-12-12T12:00:00.000Z",
        updatedAt: "2026-12-12T12:00:00.000Z",
      },
    ]);
    await recordOperatorParticipation({
      sessionKey: "agent:main:acp:participated-worker",
      agentId: "main",
      operatorId: "op-1",
      activityAtMs: Date.parse("2026-12-12T12:05:00.000Z"),
      emitEvent: false,
    });
    const normalHidden = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      excludeSessionKeyContains: [":acp:"],
    });
    expect(normalHidden.sessions.some((s) => s.sessionKey === "agent:main:acp:participated-worker")).toBe(false);
    const myChatsVisible = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      excludeSessionKeyContains: [":acp:"],
      participatedByOperatorId: "op-1",
    });
    expect(myChatsVisible.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:acp:participated-worker"]);
  });

  it("enforces fail-closed allowlist on index seed and transcript backfill (excluding email, share, openai, telephony, and CLI probes)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "p1-backfill-"));
    try {
      const db = getPlayerOneDb();
      const writeTranscript = (
        name: string,
        lines: Array<{ role: "user" | "system"; entry: unknown }>,
      ): {
        filePath: string;
        offsets: Array<{ seq: number; byteStart: number; byteLen: number; role: "user" | "system"; ts: number }>;
      } => {
        const filePath = path.join(dir, `${name}.jsonl`);
        let offset = 0;
        const chunks: string[] = [];
        const offsets: Array<{
          seq: number;
          byteStart: number;
          byteLen: number;
          role: "user" | "system";
          ts: number;
        }> = [];
        lines.forEach((line, idx) => {
          const text = `${JSON.stringify(line.entry)}\n`;
          const byteLen = Buffer.byteLength(text, "utf8");
          chunks.push(text);
          offsets.push({
            seq: idx + 1,
            byteStart: offset,
            byteLen,
            role: line.role,
            ts: Date.parse("2026-12-01T12:00:00.000Z") + idx * 1000,
          });
          offset += byteLen;
        });
        writeFileSync(filePath, chunks.join(""), "utf8");
        return { filePath, offsets };
      };

      // 1. Browser fast-voice call with non-telephony call-started entry -> MUST be admitted.
      const tBrowserVoice = writeTranscript("browser-voice", [
        {
          role: "system",
          entry: {
            type: "custom",
            data: { event: "call-started", surface: "voice", callId: "c-browser", transport: "pipecat" },
          },
        },
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Hello browser voice",
              timestamp: Date.parse("2026-12-09T13:00:00.000Z"),
              remoteLiveVoice: { speaker: "operator", callId: "c-browser", provider: "openai" },
            },
          },
        },
      ]);

      // 2. Telephony voice call with transport: "telephony" -> MUST be rejected even though speaker is "operator"!
      const tTelephonyVoice = writeTranscript("telephony-voice", [
        {
          role: "system",
          entry: {
            type: "custom",
            data: { event: "call-started", surface: "voice", callId: "c-phone", transport: "telephony" },
          },
        },
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Hi I am calling from outside",
              timestamp: Date.parse("2026-12-09T14:00:00.000Z"),
              remoteLiveVoice: { speaker: "operator", callId: "c-phone", provider: "openai" },
            },
          },
        },
      ]);

      // 3. :voice: chat with NO call-started marker -> fails closed (rejected).
      const tUnknownVoice = writeTranscript("unknown-voice", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Unverified voice",
              timestamp: Date.parse("2026-12-09T15:00:00.000Z"),
              remoteLiveVoice: { speaker: "operator", callId: "c-unknown", provider: "openai" },
            },
          },
        },
      ]);

      // 4. Legacy pre-provenance :aa: webchat -> admitted.
      const tOldAa = writeTranscript("oldaa", [
        {
          role: "user",
          entry: {
            message: { role: "user", content: "Ship the release", timestamp: Date.parse("2026-06-15T09:00:00.000Z") },
          },
        },
      ]);

      // 5. :main with explicit origin: "operator" -> admitted.
      const tMainOp = writeTranscript("main-op", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Hey main",
              timestamp: Date.parse("2026-12-10T11:00:00.000Z"),
              provenance: { kind: "external_user", origin: "operator" },
            },
          },
        },
      ]);

      // 6. :main WITHOUT origin (could be channel-pinned outsider) -> rejected.
      const tMainPreOrigin = writeTranscript("main-pre", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Pre-origin message on main",
              timestamp: Date.parse("2026-10-10T11:00:00.000Z"),
              provenance: { kind: "external_user" },
            },
          },
        },
      ]);

      // 7. Member share (:dashboard:), email, openai, and CLI probe keys -> ALL rejected!
      const tDashboard = writeTranscript("dash", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Share member hello",
              timestamp: Date.parse("2026-11-10T11:00:00.000Z"),
              provenance: { kind: "external_user" },
            },
          },
        },
      ]);
      const tEmail = writeTranscript("email", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Inbound email",
              timestamp: Date.parse("2026-11-11T11:00:00.000Z"),
              provenance: { kind: "external_user", origin: "operator" },
            },
          },
        },
      ]);
      const tOpenAi = writeTranscript("openai", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "API call",
              timestamp: Date.parse("2026-11-12T11:00:00.000Z"),
              provenance: { kind: "external_user" },
            },
          },
        },
      ]);
      const tCliProbe = writeTranscript("probe", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "roll123 sanity",
              timestamp: Date.parse("2026-11-13T11:00:00.000Z"),
              provenance: { kind: "external_user" },
            },
          },
        },
      ]);
      // 8. inter_session on :aa: (M4), :direct: channel seed (M5), and :group: chat (M6) -> ALL rejected!
      const tInterSession = writeTranscript("intersession", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Relayed agent message",
              timestamp: Date.parse("2026-11-14T11:00:00.000Z"),
              provenance: { kind: "inter_session", origin: "operator" },
            },
          },
        },
      ]);
      const tGroup = writeTranscript("group", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "Group message",
              timestamp: Date.parse("2026-11-15T11:00:00.000Z"),
              provenance: { kind: "external_user", origin: "operator" },
            },
          },
        },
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
          sessionKey: "agent:main:aa:02-seeded",
          sessionId: "s-seed",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-12-11T10:00:00.000Z",
          updatedAt: "2026-12-11T10:00:00.000Z",
        },
        {
          sessionKey: "agent:main:dashboard:03-share",
          sessionId: "s-dash",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-10T11:00:00.000Z",
          updatedAt: "2026-11-10T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:email:04-mail",
          sessionId: "s-email",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-11T11:00:00.000Z",
          updatedAt: "2026-11-11T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:main",
          sessionId: "s-main-op",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-12-10T11:00:00.000Z",
          updatedAt: "2026-12-10T11:00:00.000Z",
        },
        {
          sessionKey: "agent:other:main",
          sessionId: "s-main-pre",
          agentId: "other",
          messageCount: 1,
          createdAt: "2026-10-10T11:00:00.000Z",
          updatedAt: "2026-10-10T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:openai:05-api",
          sessionId: "s-openai",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-12T11:00:00.000Z",
          updatedAt: "2026-11-12T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:roll123-sanity",
          sessionId: "s-probe",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-13T11:00:00.000Z",
          updatedAt: "2026-11-13T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:voice:06-browser",
          sessionId: "s-v-browser",
          agentId: "main",
          messageCount: 2,
          createdAt: "2026-12-09T13:00:00.000Z",
          updatedAt: "2026-12-09T13:00:00.000Z",
        },
        {
          sessionKey: "agent:main:voice:07-telephony",
          sessionId: "s-v-phone",
          agentId: "main",
          messageCount: 2,
          createdAt: "2026-12-09T14:00:00.000Z",
          updatedAt: "2026-12-09T14:00:00.000Z",
        },
        {
          sessionKey: "agent:main:voice:08-unknown",
          sessionId: "s-v-unknown",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-12-09T15:00:00.000Z",
          updatedAt: "2026-12-09T15:00:00.000Z",
        },
        {
          sessionKey: "agent:main:aa:09-intersession",
          sessionId: "s-intersession",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-14T11:00:00.000Z",
          updatedAt: "2026-11-14T11:00:00.000Z",
        },
        {
          sessionKey: "agent:main:telegram:direct:10-dm",
          sessionId: "s-direct",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-14T12:00:00.000Z",
          updatedAt: "2026-11-14T12:00:00.000Z",
        },
        {
          sessionKey: "agent:main:telegram:group:11-grp",
          sessionId: "s-group",
          agentId: "main",
          messageCount: 1,
          createdAt: "2026-11-15T11:00:00.000Z",
          updatedAt: "2026-11-15T11:00:00.000Z",
        },
      ]);

      const insertIdx = db.prepare(
        `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
         VALUES (?, ?, 1, 100, 1000, '2026-12-12T00:00:00.000Z')`,
      );
      const insertOff = db.prepare(
        `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
         VALUES (?, ?, ?, ?, 'message', ?, ?)`,
      );
      for (const [sid, t] of [
        ["s-old", tOldAa],
        ["s-dash", tDashboard],
        ["s-email", tEmail],
        ["s-main-op", tMainOp],
        ["s-main-pre", tMainPreOrigin],
        ["s-openai", tOpenAi],
        ["s-probe", tCliProbe],
        ["s-v-browser", tBrowserVoice],
        ["s-v-phone", tTelephonyVoice],
        ["s-v-unknown", tUnknownVoice],
        ["s-intersession", tInterSession],
        ["s-group", tGroup],
      ] as const) {
        insertIdx.run(sid, t.filePath);
        for (const o of t.offsets) {
          insertOff.run(sid, o.seq, o.byteStart, o.byteLen, o.role, o.ts);
        }
      }

      // `importChats` does not populate `lastExternalUserAt`; stamp it explicitly
      // so `seedOperatorParticipationFromIndex` is exercised against all 10 rows.
      const stampExt = db.prepare("UPDATE session_index SET lastExternalUserAt = ? WHERE sessionKey = ?");
      for (const [key, ts] of [
        ["agent:main:aa:02-seeded", "2026-12-11T10:00:00.000Z"],
        ["agent:main:dashboard:03-share", "2026-11-10T11:00:00.000Z"],
        ["agent:main:email:04-mail", "2026-11-11T11:00:00.000Z"],
        ["agent:main:main", "2026-12-10T11:00:00.000Z"],
        ["agent:other:main", "2026-10-10T11:00:00.000Z"],
        ["agent:main:openai:05-api", "2026-11-12T11:00:00.000Z"],
        ["agent:main:roll123-sanity", "2026-11-13T11:00:00.000Z"],
        ["agent:main:voice:06-browser", "2026-12-09T13:00:00.000Z"],
        ["agent:main:voice:07-telephony", "2026-12-09T14:00:00.000Z"],
        ["agent:main:voice:08-unknown", "2026-12-09T15:00:00.000Z"],
        ["agent:main:telegram:direct:10-dm", "2026-11-14T12:00:00.000Z"],
        ["agent:main:telegram:group:11-grp", "2026-11-15T11:00:00.000Z"],
      ] as const) {
        stampExt.run(ts, key);
      }

      // Fast index seed MUST admit ONLY exact `agent:<id>:aa:<id>` (02-seeded), rejecting all 11 non-:aa: keys!
      expect(seedOperatorParticipationFromIndex(db, "op-1")).toBe(1);
      expect(getOperatorLastAt("op-1", "agent:main:aa:02-seeded")).toBe("2026-12-11T10:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:dashboard:03-share")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:email:04-mail")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:openai:05-api")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:roll123-sanity")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:07-telephony")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:telegram:direct:10-dm")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:telegram:group:11-grp")).toBeNull();

      // Run resumable transcript backfill in batches of 4 -> verifies cursor persistence & done-only-at-end.
      const b1 = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 4 });
      expect(b1.done).toBe(false);
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY),
      ).toBeUndefined();
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_CURSOR_META_KEY),
      ).toBeDefined();

      let done = false;
      for (let i = 0; i < 10 && !done; i += 1) {
        const res = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 4 });
        done = res.done;
      }
      expect(done).toBe(true);
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_DONE_META_KEY),
      ).toBeDefined();
      expect(
        db.prepare("SELECT value FROM player_one_meta WHERE key = ?").get(OPERATOR_BACKFILL_CURSOR_META_KEY),
      ).toBeUndefined();

      // Admitted: old :aa:, seeded :aa:, :main with origin:operator, browser :voice: with non-telephony call-started.
      expect(getOperatorLastAt("op-1", "agent:main:aa:01-old")).toBe("2026-06-15T09:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:aa:02-seeded")).toBe("2026-12-11T10:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:main")).toBe("2026-12-10T11:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:voice:06-browser")).toBe("2026-12-09T13:00:00.000Z");

      // Rejected: pre-origin :main, dashboard share, email, openai, CLI probe, telephony voice, unverified voice, inter_session, group.
      expect(getOperatorLastAt("op-1", "agent:other:main")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:dashboard:03-share")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:email:04-mail")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:openai:05-api")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:roll123-sanity")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:07-telephony")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:08-unknown")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:aa:09-intersession")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:telegram:direct:10-dm")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:telegram:group:11-grp")).toBeNull();

      // Re-running after done is a no-op.
      expect(await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 4 })).toEqual({
        done: true,
        scanned: 0,
        recorded: 0,
        cursor: null,
      });

      // Skip option prevents starting backfill.
      vi.stubEnv(SKIP_OPERATOR_BACKFILL_ENV, "1");
      startOperatorParticipationBackfill();
      vi.unstubAllEnvs();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies transcript lines and surface keys fail-closed", () => {
    expect(isOperatorAaSessionKey("agent:main:aa:1234")).toBe(true);
    expect(isOperatorAaSessionKey("agent:main:aa:1234:subagent:x")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:main")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:dashboard:1234")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:voice:call-1")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:email:1234")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:openai:1234")).toBe(false);
    expect(isOperatorAaSessionKey("agent:main:roll123-sanity")).toBe(false);

    const ts = Date.parse("2026-12-12T15:00:00.000Z");
    // Explicit operator origin admitted on :aa: and :main, rejected on :email:.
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
        "agent:main:email:thread-1",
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
    ).toBeNull();
    // Untrusted sender envelope on pre-origin :aa: is rejected.
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "Sender (untrusted metadata):\n```json\n{}\n```\nHello",
            timestamp: ts,
            provenance: { kind: "external_user" },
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
    // inter_session, group keys, and email/telephony sourceChannel are always rejected (M4, M6).
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "hi",
            timestamp: ts,
            provenance: { kind: "inter_session", origin: "operator" },
          },
        },
        ts,
      ),
    ).toBeNull();
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:telegram:group:123",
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
    ).toBeNull();
    expect(
      extractOperatorTurnTimestamp(
        "agent:main:aa:x",
        {
          message: {
            role: "user",
            content: "hi",
            timestamp: ts,
            provenance: { kind: "external_user", sourceChannel: "email" },
          },
        },
        ts,
      ),
    ).toBeNull();
  });

  it("enforces every writer gate predicate (chat.send, agent, chat.append, inbound channel, fast-voice)", () => {
    // 1. chat.send
    expect(
      shouldRecordChatSendParticipation({
        inputProvenanceKind: "external_user",
        turnOwnerAuthoritySource: "connection",
      }),
    ).toBe(true);
    expect(
      shouldRecordChatSendParticipation({
        inputProvenanceKind: "external_user",
        turnOwnerAuthoritySource: "session",
      }),
    ).toBe(false);
    expect(
      shouldRecordChatSendParticipation({
        inputProvenanceKind: "inter_session",
        turnOwnerAuthoritySource: "connection",
      }),
    ).toBe(false);

    // 2. agent (owner-turn MUST be excluded so chat.append owns hosted-chat attribution)
    expect(
      shouldRecordAgentParticipation({
        inputProvenanceKind: "external_user",
        ownerAuthoritySource: "connection",
      }),
    ).toBe(true);
    expect(
      shouldRecordAgentParticipation({
        inputProvenanceKind: "external_user",
        ownerAuthoritySource: "owner-turn",
      }),
    ).toBe(false);
    expect(
      shouldRecordAgentParticipation({
        inputProvenanceKind: "external_user",
        ownerAuthoritySource: "none",
      }),
    ).toBe(false);

    // 3. chat.append (hosted A2A chat)
    const humanUser: PlayerOneAuthUser = {
      id: "user-human",
      username: "human",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-human": humanUser });
    // Authenticated human with write scope -> allowed.
    expect(
      shouldRecordHostedChatAppendParticipation({
        hostedOwner: true,
        client: makeClient("dev-human", { scopes: ["operator.write"] }),
      }),
    ).toBe(true);
    // Unauthenticated CLI/admin operator connection with operator.admin -> allowed.
    expect(
      shouldRecordHostedChatAppendParticipation({
        hostedOwner: true,
        client: makeClient(null, { scopes: ["operator.admin", "operator.write"] }),
      }),
    ).toBe(true);
    // Write-only unauthenticated connection (no auth user, no operator.admin) -> REJECTED!
    expect(
      shouldRecordHostedChatAppendParticipation({
        hostedOwner: true,
        client: makeClient(null, { scopes: ["operator.write"] }),
      }),
    ).toBe(false);
    // Software caller -> REJECTED!
    expect(
      shouldRecordHostedChatAppendParticipation({
        hostedOwner: true,
        client: makeClient("dev-sw", { softwareActor: "sw-1" }),
      }),
    ).toBe(false);
    // Non-hosted chat -> REJECTED!
    expect(
      shouldRecordHostedChatAppendParticipation({
        hostedOwner: false,
        client: makeClient("dev-human"),
      }),
    ).toBe(false);

    // 4. Inbound external channel (get-reply-run)
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        provenanceKind: "external_user",
      }),
    ).toBe(true);
    for (const excludedChannel of [
      "email",
      "gmail",
      "telephony",
      "phone",
      "webchat",
      "cron-event",
      "exec-event",
      "heartbeat",
      "cron",
      "sentry",
    ]) {
      expect(
        shouldRecordInboundChannelParticipation({
          sessionKey: `agent:main:${excludedChannel}:123`,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          channel: excludedChannel,
          provenanceKind: "external_user",
        }),
      ).toBe(false);
    }
    // Cron/sentry/app/software flags always fail closed even if channel were non-excluded.
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        isSentry: true,
      }),
    ).toBe(false);
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        trustedRunAuthority: "owner",
      }),
    ).toBe(false);
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        surface: "cron-event",
      }),
    ).toBe(false);
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        senderIsApp: true,
      }),
    ).toBe(false);
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        senderIsSoftware: true,
      }),
    ).toBe(false);
    // resolveInboundParticipationChannel strictly reads Provider/Surface, never OriginatingChannel.
    expect(
      resolveInboundParticipationChannel({ Provider: "cron-event", Surface: "cron-event" }, { Provider: "telegram" }),
    ).toBe("cron-event");
    expect(resolveInboundParticipationChannel({ Provider: undefined, Surface: undefined })).toBeUndefined();
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: false,
        ownerAuthoritySource: "connection",
        channel: "telegram",
        provenanceKind: "external_user",
      }),
    ).toBe(false);
    expect(
      shouldRecordInboundChannelParticipation({
        sessionKey: "agent:main:telegram:direct:123",
        senderIsOwner: true,
        ownerAuthoritySource: "session",
        channel: "telegram",
        provenanceKind: "external_user",
      }),
    ).toBe(false);
    for (const badProv of ["inter_session", "internal_system", "remote_peer"]) {
      expect(
        shouldRecordInboundChannelParticipation({
          sessionKey: "agent:main:telegram:direct:123",
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          channel: "telegram",
          provenanceKind: badProv,
        }),
      ).toBe(false);
    }

    // 5. Fast-voice realtime transcript
    expect(
      shouldRecordFastVoiceParticipation({
        role: "user",
        transport: "pipecat",
        startedByOrigin: "operator",
      }),
    ).toBe(true);
    expect(
      shouldRecordFastVoiceParticipation({
        role: "user",
        transport: "telephony",
        startedByOrigin: "operator",
      }),
    ).toBe(false);
    expect(
      shouldRecordFastVoiceParticipation({
        role: "user",
        transport: "pipecat",
        startedByOrigin: "api",
      }),
    ).toBe(false);
    expect(
      shouldRecordFastVoiceParticipation({
        role: "assistant",
        transport: "pipecat",
        startedByOrigin: "operator",
      }),
    ).toBe(false);

    // 6. Standard (non-fast-voice) voice via openai-http
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: true,
        transport: "pipecat",
        startedByOrigin: "operator",
      }),
    ).toBe(true);
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: true,
        transport: "TELEPHONY",
        startedByOrigin: "operator",
      }),
    ).toBe(false);
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: true,
        transport: "pipecat",
        startedByOrigin: "operator",
        isTelephony: true,
      }),
    ).toBe(false);
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: true,
        transport: "pipecat",
        startedByOrigin: "operator",
        isVoiceResume: true,
      }),
    ).toBe(false);
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: true,
        transport: "pipecat",
        startedByOrigin: "api",
      }),
    ).toBe(false);
    expect(
      shouldRecordStandardVoiceParticipation({
        hasLiveVoiceCall: false,
        transport: "pipecat",
        startedByOrigin: "operator",
      }),
    ).toBe(false);
  });

  it("uses call-started startedByOrigin and startedByOperatorId during voice backfill and fails closed on non-operator, malformed, or conflicting starters (T-1214)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "p1-voice-starter-backfill-"));
    try {
      const db = getPlayerOneDb();
      const writeTranscript = (
        name: string,
        lines: Array<{ role: "user" | "system"; entry: unknown }>,
      ): {
        filePath: string;
        offsets: Array<{ seq: number; byteStart: number; byteLen: number; role: "user" | "system"; ts: number }>;
      } => {
        const filePath = path.join(dir, `${name}.jsonl`);
        let offset = 0;
        const chunks: string[] = [];
        const offsets: Array<{
          seq: number;
          byteStart: number;
          byteLen: number;
          role: "user" | "system";
          ts: number;
        }> = [];
        lines.forEach((line, idx) => {
          const text = `${JSON.stringify(line.entry)}\n`;
          const byteLen = Buffer.byteLength(text, "utf8");
          chunks.push(text);
          offsets.push({
            seq: idx + 1,
            byteStart: offset,
            byteLen,
            role: line.role,
            ts: Date.parse("2026-12-14T10:00:00.000Z") + idx * 1000,
          });
          offset += byteLen;
        });
        writeFileSync(filePath, chunks.join(""), "utf8");
        return { filePath, offsets };
      };

      const systemCallStarted = (data: Record<string, unknown>) => ({
        role: "user" as const,
        entry: {
          type: "message",
          message: {
            role: "user",
            content: "[system] Remote live voice call started",
            provenance: { kind: "internal_system" },
            playerOneSystem: {
              type: "mode-change",
              severity: "info",
              data: {
                source: "conversation-mode",
                surface: "voice",
                mode: "live-voice",
                enabled: true,
                event: "call-started",
                ...data,
              },
            },
          },
        },
      });

      const systemCallEnded = (callId: string, transport = "pipecat") => ({
        role: "user" as const,
        entry: {
          type: "message",
          message: {
            role: "user",
            content: "[system] Remote live voice call ended",
            provenance: { kind: "internal_system" },
            playerOneSystem: {
              type: "mode-change",
              severity: "info",
              data: {
                source: "conversation-mode",
                surface: "voice",
                mode: "live-voice",
                enabled: false,
                event: "call-ended",
                callId,
                transport,
              },
            },
          },
        },
      });

      const voiceUserLine = (callId: string, iso: string) => ({
        role: "user" as const,
        entry: {
          message: {
            role: "user",
            content: "Voice utterance",
            timestamp: Date.parse(iso),
            remoteLiveVoice: { speaker: "operator", callId, provider: "openai" },
          },
        },
      });

      // 1. Co-admin browser fast-voice call (with call-ended after) -> credits user-coadmin, NOT primary owner op-1.
      const tCoAdmin = writeTranscript("coadmin-voice", [
        systemCallStarted({
          callId: "c-coadmin",
          transport: "pipecat",
          startedByOrigin: "operator",
          startedByOperatorId: "user-coadmin",
        }),
        voiceUserLine("c-coadmin", "2026-12-14T11:00:00.000Z"),
        systemCallEnded("c-coadmin"),
      ]);

      // 2. API-origin non-telephony voice call on :voice: -> MUST be rejected.
      const tApiVoice = writeTranscript("api-voice", [
        systemCallStarted({
          callId: "c-api",
          transport: "pipecat",
          startedByOrigin: "api",
        }),
        voiceUserLine("c-api", "2026-12-14T11:05:00.000Z"),
      ]);

      // 3. API-origin non-telephony voice call inside an :aa: chat -> MUST also be rejected.
      const tApiAa = writeTranscript("api-aa", [
        systemCallStarted({
          callId: "c-api-aa",
          transport: "pipecat",
          startedByOrigin: "api",
        }),
        voiceUserLine("c-api-aa", "2026-12-14T11:10:00.000Z"),
      ]);

      // 4. Malformed startedByOrigin -> fails closed (MUST NOT fall back to primary owner).
      const tMalformedOrigin = writeTranscript("malformed-origin", [
        systemCallStarted({
          callId: "c-bad-origin",
          transport: "pipecat",
          startedByOrigin: "unrecognized-future-origin",
        }),
        voiceUserLine("c-bad-origin", "2026-12-14T11:15:00.000Z"),
      ]);

      // 5. Legacy call-started (appendSystemEntry format, no startedByOrigin) -> falls back to primary owner op-1.
      const tLegacy = writeTranscript("legacy-voice", [
        systemCallStarted({
          callId: "c-legacy",
          transport: "pipecat",
        }),
        voiceUserLine("c-legacy", "2026-12-14T11:20:00.000Z"),
      ]);

      // 6. Spoofed call-started in a non-internal_system user message -> ignored, fails closed.
      const tSpoofed = writeTranscript("spoofed-voice", [
        {
          role: "user",
          entry: {
            message: {
              role: "user",
              content: "pretend call-started",
              provenance: { kind: "external_user", origin: "api" },
              playerOneSystem: {
                type: "mode-change",
                data: {
                  event: "call-started",
                  surface: "voice",
                  callId: "c-spoof",
                  transport: "pipecat",
                  startedByOrigin: "operator",
                  startedByOperatorId: "user-coadmin",
                },
              },
            },
          },
        },
        voiceUserLine("c-spoof", "2026-12-14T11:25:00.000Z"),
      ]);

      // 7. Conflicting starters on the same callId (operator then api) -> fails closed.
      const tConflict = writeTranscript("conflict-voice", [
        systemCallStarted({
          callId: "c-conflict",
          transport: "pipecat",
          startedByOrigin: "operator",
          startedByOperatorId: "user-coadmin",
        }),
        systemCallStarted({
          callId: "c-conflict",
          transport: "pipecat",
          startedByOrigin: "api",
        }),
        voiceUserLine("c-conflict", "2026-12-14T11:30:00.000Z"),
      ]);

      // 8. Two distinct calls in one chat by two different operators -> credits each operator with their own call.
      const tMultiOp = writeTranscript("multi-op-voice", [
        systemCallStarted({
          callId: "c-op-a",
          transport: "pipecat",
          startedByOrigin: "operator",
          startedByOperatorId: "op-1",
        }),
        voiceUserLine("c-op-a", "2026-12-14T11:35:00.000Z"),
        systemCallStarted({
          callId: "c-op-b",
          transport: "pipecat",
          startedByOrigin: "operator",
          startedByOperatorId: "user-coadmin",
        }),
        voiceUserLine("c-op-b", "2026-12-14T11:40:00.000Z"),
      ]);

      // 9. Post-T-1214 session with NO recorded starter (e.g. unbacked tunnel control.start):
      // buildVoiceCallStartedEntry MUST stamp startedByOrigin: "api" so backfill refuses it
      // rather than falling through to the legacy pre-T-1214 fallback.
      const unbackedKey = "agent:main:voice:09-unbacked-tunnel";
      const unbackedSession = startVoiceSession({
        sessionKey: unbackedKey,
        callId: "c-unbacked",
        transport: "pipecat",
      });
      let unbackedStartData: Record<string, unknown>;
      try {
        unbackedStartData = buildVoiceCallStartedEntry(unbackedSession).data;
      } finally {
        endVoiceSession({ sessionKey: unbackedKey });
      }
      expect(unbackedStartData.startedByOrigin).toBe("api");
      expect(unbackedStartData).not.toHaveProperty("startedByOperatorId");
      const tUnbackedTunnel = writeTranscript("unbacked-tunnel-voice", [
        systemCallStarted(unbackedStartData),
        voiceUserLine("c-unbacked", "2026-12-14T11:45:00.000Z"),
      ]);

      const sessions = [
        ["agent:main:voice:01-coadmin", "sv-coadmin", tCoAdmin],
        ["agent:main:voice:02-api", "sv-api", tApiVoice],
        ["agent:main:aa:03-api-voice", "sv-api-aa", tApiAa],
        ["agent:main:voice:04-malformed", "sv-malformed", tMalformedOrigin],
        ["agent:main:voice:05-legacy", "sv-legacy", tLegacy],
        ["agent:main:voice:06-spoofed", "sv-spoofed", tSpoofed],
        ["agent:main:voice:07-conflict", "sv-conflict", tConflict],
        ["agent:main:voice:08-multi-op", "sv-multi-op", tMultiOp],
        [unbackedKey, "sv-unbacked", tUnbackedTunnel],
      ] as const;

      importChats(
        sessions.map(([sessionKey, sessionId, t]) => ({
          sessionKey,
          sessionId,
          agentId: "main",
          messageCount: t.offsets.length,
          createdAt: "2026-12-14T10:00:00.000Z",
          updatedAt: "2026-12-14T12:00:00.000Z",
        })),
      );

      const insertIdx = db.prepare(
        `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
         VALUES (?, ?, 1, 100, 1000, '2026-12-14T12:00:00.000Z')`,
      );
      const insertOff = db.prepare(
        `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role, timestampMs)
         VALUES (?, ?, ?, ?, 'message', ?, ?)`,
      );
      for (const [, sid, t] of sessions) {
        insertIdx.run(sid, t.filePath);
        for (const o of t.offsets) {
          insertOff.run(sid, o.seq, o.byteStart, o.byteLen, o.role, o.ts);
        }
      }

      const res = await runOperatorParticipationBackfillBatch({ db, operatorId: "op-1", batchSize: 20 });
      expect(res.done).toBe(true);

      // Co-admin's call credited to user-coadmin only, NOT primary owner op-1.
      expect(getOperatorLastAt("user-coadmin", "agent:main:voice:01-coadmin")).toBe("2026-12-14T11:00:00.000Z");
      expect(getOperatorLastAt("op-1", "agent:main:voice:01-coadmin")).toBeNull();

      // API-origin calls (on both :voice: and :aa:), malformed origin, spoofed entry, and conflicting callId all rejected.
      expect(getOperatorLastAt("op-1", "agent:main:voice:02-api")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:aa:03-api-voice")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:04-malformed")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:06-spoofed")).toBeNull();
      expect(getOperatorLastAt("user-coadmin", "agent:main:voice:06-spoofed")).toBeNull();
      expect(getOperatorLastAt("op-1", "agent:main:voice:07-conflict")).toBeNull();
      expect(getOperatorLastAt("user-coadmin", "agent:main:voice:07-conflict")).toBeNull();
      expect(getOperatorLastAt("op-1", unbackedKey)).toBeNull();

      // Legacy call-started with no startedByOrigin still falls back to primary owner op-1.
      expect(getOperatorLastAt("op-1", "agent:main:voice:05-legacy")).toBe("2026-12-14T11:20:00.000Z");

      // Multi-operator voice chat credits each operator with their own call.
      expect(getOperatorLastAt("op-1", "agent:main:voice:08-multi-op")).toBe("2026-12-14T11:35:00.000Z");
      expect(getOperatorLastAt("user-coadmin", "agent:main:voice:08-multi-op")).toBe("2026-12-14T11:40:00.000Z");

      // Direct reader check: extractOperatorTurnTimestamp rejects api-origin even on legacy context shape (as #1372 builds it).
      const legacyShapeCtx = {
        telephonyCallIds: new Set<string>(),
        nonTelephonyCallIds: new Set<string>(),
        hasTelephonyCall: false,
        hasNonTelephonyCall: false,
      };
      recordVoiceCallStartEntry(
        systemCallStarted({ callId: "c-direct-api", transport: "pipecat", startedByOrigin: "api" }).entry,
        legacyShapeCtx,
      );
      expect(
        extractOperatorTurnTimestamp(
          "agent:main:voice:direct-api",
          voiceUserLine("c-direct-api", "2026-12-14T11:50:00.000Z").entry,
          Date.parse("2026-12-14T11:50:00.000Z"),
          legacyShapeCtx,
        ),
      ).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes only participated pinned rows in My chats when includePinned is true, sorted by lastOperatorAt, with stale-folder guard and no double-counting", async () => {
    const alice: PlayerOneAuthUser = {
      id: "user-alice",
      username: "alice",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: true,
    };
    const bob: PlayerOneAuthUser = {
      id: "user-bob",
      username: "bob",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-alice": alice, "dev-bob": bob });
    const aliceClient = makeClient("dev-alice");
    const bobClient = makeClient("dev-bob");
    const softwareClient = makeClient(null, { softwareActor: "control-plane" });
    const { patchUiPrefs } = await import("../ui-prefs/store.js");

    importChats([
      {
        sessionKey: "agent:main:aa:pinned-written",
        sessionId: "pw",
        agentId: "main",
        title: "ACCOUNTS",
        isPinned: true,
        unreadAgentCount: 2,
        messageCount: 5,
        lastTextAt: "2026-12-15T09:00:00.000Z",
        createdAt: "2026-12-10T09:00:00.000Z",
        updatedAt: "2026-12-15T09:00:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:pinned-not-written",
        sessionId: "pnw",
        agentId: "main",
        title: "AGENT OPENED PIN",
        isPinned: true,
        unreadAgentCount: 3,
        messageCount: 5,
        lastTextAt: "2026-12-15T11:30:00.000Z",
        createdAt: "2026-12-10T09:00:00.000Z",
        updatedAt: "2026-12-15T11:30:00.000Z",
      },
      {
        sessionKey: "agent:main:aa:regular-written",
        sessionId: "rw",
        agentId: "main",
        title: "Weekly notes",
        isPinned: false,
        unreadAgentCount: 1,
        messageCount: 4,
        lastTextAt: "2026-12-15T10:30:00.000Z",
        createdAt: "2026-12-10T09:00:00.000Z",
        updatedAt: "2026-12-15T10:30:00.000Z",
      },
    ]);
    // Give the written pinned chat a stale folder assignment.
    patchUiPrefs({
      [`chatFolders:${DEFAULT_PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: { "agent:main:aa:pinned-written": "work" },
      },
    });
    getPlayerOneDb().prepare("DELETE FROM session_operator_last WHERE operator_id = ?").run(OWNER_FALLBACK_OPERATOR_ID);

    // Alice wrote in regular-written at 10:00 and pinned-written at 10:46.
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:regular-written",
      agentId: "main",
      client: aliceClient,
      activityAtMs: Date.parse("2026-12-15T10:00:00.000Z"),
      emitEvent: false,
    });
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:pinned-written",
      agentId: "main",
      client: aliceClient,
      activityAtMs: Date.parse("2026-12-15T10:46:00.000Z"),
      emitEvent: false,
    });

    // Without includePinned, Alice sees only the unpinned chat (existing behaviour).
    const defaultPage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient)!,
    });
    expect(defaultPage.sessions.map((s) => s.sessionKey)).toEqual(["agent:main:aa:regular-written"]);

    // With includePinned: true, Alice sees pinned-written FIRST (by lastOperatorAt),
    // once, with its stale folder ignored and not counted in folderStats, and NOT pinned-not-written.
    const optInPage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      includePinned: true,
      includeFolderStats: true,
      participatedByOperatorId: resolveSidebarOperatorId(aliceClient)!,
    });
    expect(
      optInPage.sessions.map((s) => ({ key: s.sessionKey, isPinned: s.isPinned, lastOperatorAt: s.lastOperatorAt })),
    ).toEqual([
      { key: "agent:main:aa:pinned-written", isPinned: true, lastOperatorAt: "2026-12-15T10:46:00.000Z" },
      { key: "agent:main:aa:regular-written", isPinned: false, lastOperatorAt: "2026-12-15T10:00:00.000Z" },
    ]);
    expect(optInPage.folderStats).toEqual([]);

    // Bob (who did not write in either) sees nothing even with includePinned: true.
    const bobPage = listSidebarChats({
      projectId: DEFAULT_PROJECT_ID,
      folder: null,
      allProjects: true,
      includePinned: true,
      participatedByOperatorId: resolveSidebarOperatorId(bobClient)!,
    });
    expect(bobPage.sessions).toEqual([]);

    // Software callers still get an empty My chats view even with includePinned: true.
    const softwareRespond = vi.fn();
    await sidebarHandlers["sidebar.chats.list"]({
      params: {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        participated: true,
        includePinned: true,
      },
      respond: softwareRespond,
      client: softwareClient,
    } as never);
    expect(softwareRespond).toHaveBeenCalledWith(true, { sessions: [], nextCursor: null });
  });

  it("gates queued person participation and writes or emits queue_visibility only for empty chats when onlyIfEmpty is set", async () => {
    const humanUser: PlayerOneAuthUser = {
      id: "user-human-q",
      username: "humanq",
      role: "user",
      createdAt: "2026-01-01T00:00:00.000Z",
      isSeedUser: false,
    };
    installFakeAuth({ "dev-human-q": humanUser });

    expect(
      shouldRecordQueuedPersonParticipation({ client: makeClient("dev-human-q", { scopes: ["operator.write"] }) }),
    ).toBe(true);
    expect(shouldRecordQueuedPersonParticipation({ client: makeClient(null, { scopes: ["operator.admin"] }) })).toBe(
      true,
    );
    expect(
      shouldRecordQueuedPersonParticipation({
        client: makeClient(null, { scopes: ["operator.write"] }),
        appIsOwner: true,
      }),
    ).toBe(true);
    expect(
      shouldRecordQueuedPersonParticipation({
        client: makeClient(null, { scopes: ["operator.write"] }),
        appIsOwner: false,
      }),
    ).toBe(false);
    expect(shouldRecordQueuedPersonParticipation({ client: makeClient(null, { scopes: ["operator.write"] }) })).toBe(
      false,
    );
    expect(shouldRecordQueuedPersonParticipation({ client: makeClient("dev-sw-q", { softwareActor: "sw-q" }) })).toBe(
      false,
    );
    expect(
      shouldRecordQueuedPersonParticipation({
        client: {
          ...makeClient(null, { scopes: ["operator.admin", "operator.write"] }),
          internal: { apiKeyCaller: { keyId: "k-1", label: "mcp" } as never },
        },
      }),
    ).toBe(false);
    expect(
      shouldRecordQueuedPersonParticipation({
        client: {
          ...makeClient(null, { scopes: ["operator.admin", "operator.write"] }),
          internal: { localRuntimeCapability: { kind: "tool" } as never },
        },
      }),
    ).toBe(false);
    expect(shouldRecordQueuedPersonParticipation({ client: null })).toBe(false);

    const earlier = "2026-12-29T00:00:00.000Z";
    const now = "2026-12-30T00:00:00.000Z";
    importChats([
      {
        sessionKey: "agent:main:aa:empty-q",
        sessionId: "s-empty",
        agentId: "main",
        messageCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      {
        sessionKey: "agent:main:aa:nonempty-q",
        sessionId: "s-nonempty",
        agentId: "main",
        messageCount: 1,
        lastTextAt: earlier,
        createdAt: earlier,
        updatedAt: earlier,
      },
      {
        sessionKey: "agent:main:aa:nonempty-none",
        sessionId: "s-nonempty-none",
        agentId: "main",
        messageCount: 2,
        lastTextAt: earlier,
        createdAt: earlier,
        updatedAt: earlier,
      },
    ]);
    await recordOperatorParticipation({
      sessionKey: "agent:main:aa:nonempty-q",
      agentId: "main",
      operatorId: "user-human-q",
      activityAtMs: Date.parse(earlier),
      emitEvent: false,
    });

    const actions: Array<{ entityId?: string; action?: unknown }> = [];
    const unsubscribe = subscribeDomainEvents((event) => {
      if (event.type === "session_index.updated") {
        actions.push({ entityId: event.entityId, action: event.payload?.action });
      }
    });
    try {
      const emptyResult = await recordOperatorParticipation({
        sessionKey: "agent:main:aa:empty-q",
        agentId: "main",
        operatorId: "user-human-q",
        activityAtMs: Date.parse(now),
        onlyIfEmpty: true,
      });
      const existingResult = await recordOperatorParticipation({
        sessionKey: "agent:main:aa:nonempty-q",
        agentId: "main",
        operatorId: "user-human-q",
        activityAtMs: Date.parse(now),
        onlyIfEmpty: true,
      });
      const absentResult = await recordOperatorParticipation({
        sessionKey: "agent:main:aa:nonempty-none",
        agentId: "main",
        operatorId: "user-human-q",
        activityAtMs: Date.parse(now),
        onlyIfEmpty: true,
      });
      expect(emptyResult?.lastAt).toBe(now);
      expect(existingResult).toBeNull();
      expect(absentResult).toBeNull();
    } finally {
      unsubscribe();
    }

    expect(getOperatorLastAt("user-human-q", "agent:main:aa:empty-q")).toBe(now);
    expect(getOperatorLastAt("user-human-q", "agent:main:aa:nonempty-q")).toBe(earlier);
    expect(getOperatorLastAt("user-human-q", "agent:main:aa:nonempty-none")).toBeNull();
    expect(actions).toEqual([
      { entityId: "agent:main:aa:empty-q", action: "operator_message" },
      { entityId: "agent:main:aa:empty-q", action: "queue_visibility" },
    ]);
  });
});
