/**
 * A join arriving at the host, over the real store, the real chat and the real
 * contacts directory.
 *
 * THE CASE THAT BITES is `refuses a grant for another agent`: an invite must
 * never give anybody the agent. The holder of a live grant for ANOTHER agent
 * here, with a valid token for this chat, gets nothing, and nothing is written.
 *
 * Every refusal is checked for the same four absences: no conversation row, no
 * use taken, no line in the chat, no participant.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../../agents/session-input/types.js";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { receiveA2aPeerMessage } from "../conversation/ingress.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { findA2aContext, listA2aContextsForSession, openA2aContext } from "../store/contexts.js";
import { revokeA2aGrant } from "../store/grants.js";
import { readPlayerOneWireEnvelope, writePlayerOneWireEnvelope, type A2aWireAuthor } from "../wire/envelope.js";
import { createA2aChatInvite } from "./invites.js";
import { admitA2aChatJoin, A2A_CHAT_JOINED_ENTRY_TYPE } from "./join-host.js";
import { parseA2aChatJoinUrl } from "./link.js";
import {
  ROOM_AGENT,
  ROOM_OPERATOR,
  ROOM_TEST_ORIGIN,
  startRoomTestHarness,
  type RoomConnection,
  type RoomTestHarness,
  testChatShareRow,
} from "./room.test-helpers.js";
import { getA2aChatInvite, insertA2aChatInvite, revokeA2aChatInvite } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const RAE: A2aWireAuthor = { kind: "agent", displayName: "Rae", subjectId: "r".repeat(43) };
const DANA: A2aWireAuthor = { kind: "human", displayName: "Dana", subjectId: "d".repeat(43) };

let room: RoomTestHarness;

const records: string[] = [];
let logDirectory: string;
let unregisterLog: () => void;

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-join-host-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

beforeEach(async () => {
  records.length = 0;
  room = await startRoomTestHarness("a2a-join-host-");
});

afterEach(() => {
  room.dispose();
});

/** A fresh invite for the room, and its token. */
async function invite(params: { maxUses?: number; expiresInDays?: number } = {}) {
  const made = await createA2aChatInvite({
    sessionKey: room.sessionKey,
    ...params,
    origin: ROOM_TEST_ORIGIN,
    caller: ROOM_OPERATOR,
    now: () => NOW,
  });
  if (!made.ok) {
    throw new Error(made.reason);
  }
  return { inviteId: made.invite.inviteId, token: parseA2aChatJoinUrl(made.url)?.token ?? "" };
}

async function join(
  connection: RoomConnection,
  token: string,
  options: { peerContextId?: string; author?: A2aWireAuthor; now?: number } = {},
) {
  const peerContextId = options.peerContextId ?? `ctx-${connection.peerId}`;
  return await admitA2aChatJoin(
    {
      call: {
        grantId: connection.grantId,
        localAgentId: ROOM_AGENT,
        publishedAgentName: "Advisor",
        peerId: connection.peerId,
      },
      peerContextId,
      peerMessageId: `join-${peerContextId}`,
      joinToken: token,
      envelope: readPlayerOneWireEnvelope(
        writePlayerOneWireEnvelope({ author: options.author ?? RAE, contextId: peerContextId, join: token }),
      ),
    },
    { now: () => options.now ?? NOW + 1 },
  );
}

/** Every `a2a-chat-joined` line in the room, oldest first. */
function joinedLines(): Array<{ text: string; data: Record<string, unknown> }> {
  const { entry, storePath } = loadSessionEntry(room.sessionKey);
  const transcriptPath = entry?.sessionId
    ? resolveTranscriptPath({ sessionId: entry.sessionId, storePath, sessionFile: entry.sessionFile })
    : undefined;
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const lines: Array<{ text: string; data: Record<string, unknown> }> = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const message = (JSON.parse(line) as { message?: Record<string, unknown> }).message;
    const system = message?.playerOneSystem as { type?: string; data?: Record<string, unknown> } | undefined;
    if (system?.type !== A2A_CHAT_JOINED_ENTRY_TYPE) {
      continue;
    }
    const content = message?.content;
    const text = Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? "").join("")
      : typeof content === "string"
        ? content
        : "";
    lines.push({ text, data: system.data ?? {} });
  }
  return lines;
}

function contextCount(): number {
  return Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM a2a_contexts").get() as { n: number }).n);
}

/** The four absences every refusal owes. */
function expectNothingWritten(inviteId: string, before: number): void {
  expect(contextCount()).toBe(before);
  expect(getA2aChatInvite(inviteId)?.uses).toBe(0);
  expect(joinedLines()).toEqual([]);
  expect(loadSessionEntry(room.sessionKey).entry?.participants ?? []).toEqual([]);
}

describe("a join with a valid invite", () => {
  it("maps the new conversation onto the invited chat, writes the joined line and records the joiner", async () => {
    const { inviteId, token } = await invite();
    const second = await room.connect();
    const joined = await join(second, token);
    expect(joined).toMatchObject({ ok: true, joined: true });

    const context = findA2aContext({ grantId: second.grantId, peerContextId: `ctx-${second.peerId}` });
    expect(context).toMatchObject({ role: "server", state: "active", localSessionKey: room.sessionKey });
    // No hosted chat of its own: the room now holds two conversations.
    expect(listA2aContextsForSession(room.sessionKey)).toHaveLength(2);
    expect(getA2aChatInvite(inviteId)?.uses).toBe(1);

    const participants = loadSessionEntry(room.sessionKey).entry?.participants ?? [];
    expect(participants).toEqual([
      expect.objectContaining({ id: context?.contextKey, kind: "agent", displayName: "Rae", peerId: second.peerId }),
    ]);
    const contactId = participants[0]?.contactId;
    expect(contactId).toBeTruthy();

    const lines = joinedLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toMatch(/Rae \(.+\) joined$/);
    expect(lines[0]?.data).toMatchObject({
      a2aChatJoined: { contextKey: context?.contextKey, contactId, handle: expect.stringMatching(/^c-/) },
    });

    const logged = records.filter((record) => record.includes("evt=a2a_chat_join"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("outcome=joined");
    expect(logged[0]).toContain(`invite=${inviteId}`);
    expect(records.join("\n")).not.toContain(token);
  });

  it("answers a retried join again and takes, writes and records nothing more", async () => {
    const { inviteId, token } = await invite();
    const second = await room.connect();
    expect(await join(second, token)).toMatchObject({ ok: true, joined: true });
    expect(await join(second, token)).toMatchObject({ ok: true, joined: false });
    expect(getA2aChatInvite(inviteId)?.uses).toBe(1);
    expect(joinedLines()).toHaveLength(1);
  });

  it("lands a second participant's messages in the same chat, each with their own contact", async () => {
    const { token } = await invite();
    const second = await room.connect();
    const third = await room.connect();
    await join(second, token, { author: RAE });
    await join(third, token, { author: DANA });

    const delivered: DeliverSessionInputParams[] = [];
    const deliverSessionInput = vi.fn(async (params: DeliverSessionInputParams) => {
      delivered.push(params);
      return { status: "accepted" as const, deliveryId: `d-${delivered.length}` };
    });
    for (const [connection, author, text] of [
      [second, RAE, "hello from Rae"],
      [third, DANA, "hello from Dana"],
    ] as const) {
      const peerContextId = `ctx-${connection.peerId}`;
      const outcome = await receiveA2aPeerMessage(
        {
          grantId: connection.grantId,
          event: {
            kind: "message",
            peerMessageId: `m-${connection.peerId}`,
            peerContextId,
            text,
            envelope: readPlayerOneWireEnvelope(writePlayerOneWireEnvelope({ author, contextId: peerContextId })),
          },
          publishedAgentName: "Advisor",
          signedRequest: true,
        },
        { deliverSessionInput: deliverSessionInput as never, now: () => NOW + 2 },
      );
      expect(outcome.state.status, text).toBe("delivered");
    }
    expect(delivered.map((params) => params.sessionKey)).toEqual([room.sessionKey, room.sessionKey]);
    expect(
      delivered.map((params) =>
        params.input.kind === "user" ? params.input.inputProvenance?.remoteAuthor?.displayName : undefined,
      ),
    ).toEqual(["Rae", "Dana"]);
    const participants = loadSessionEntry(room.sessionKey).entry?.participants ?? [];
    expect(participants.map((row) => row.displayName).toSorted()).toEqual(["Dana", "Rae"]);
    const contacts = new Set(participants.map((row) => row.contactId));
    expect(contacts.size).toBe(2);
    expect(contacts.has(undefined)).toBe(false);
  });
});

describe("a join that is refused", () => {
  // THE ONE THAT BITES.
  it("refuses a grant for another agent, whatever the token, and writes nothing", async () => {
    const { inviteId, token } = await invite();
    const otherPublication = await room.publishOther("bookkeeper");
    const elsewhere = await room.connect({ publicationId: otherPublication });
    const before = contextCount();
    expect(await join(elsewhere, token)).toMatchObject({ ok: false, reason: "join_invalid" });
    expectNothingWritten(inviteId, before);
  });

  it("refuses an unknown token, and one that is not a token at all", async () => {
    const { inviteId } = await invite();
    const second = await room.connect();
    const before = contextCount();
    expect(await join(second, "u".repeat(43))).toMatchObject({ ok: false, reason: "join_invalid" });
    expect(await join(second, "not a token!")).toMatchObject({ ok: false, reason: "join_invalid" });
    expectNothingWritten(inviteId, before);
  });

  it("refuses an expired invite and a revoked one, by name", async () => {
    const expired = await invite({ expiresInDays: 1 });
    const second = await room.connect();
    const before = contextCount();
    expect(await join(second, expired.token, { now: NOW + 2 * DAY_MS })).toMatchObject({
      ok: false,
      reason: "join_expired",
    });
    expectNothingWritten(expired.inviteId, before);

    const revoked = await invite();
    await revokeA2aChatInvite(revoked.inviteId, NOW);
    expect(await join(second, revoked.token)).toMatchObject({ ok: false, reason: "join_revoked" });
    expect(contextCount()).toBe(before);
  });

  it("admits up to the use limit and refuses the next, by name", async () => {
    const { inviteId, token } = await invite({ maxUses: 1 });
    expect(await join(await room.connect(), token)).toMatchObject({ ok: true });
    const before = contextCount();
    expect(await join(await room.connect(), token)).toMatchObject({ ok: false, reason: "join_used_up" });
    expect(contextCount()).toBe(before);
    expect(getA2aChatInvite(inviteId)?.uses).toBe(1);
  });

  it("refuses a public link's grant, and a room that has come to hold a public link's conversation", async () => {
    const { inviteId, token } = await invite();
    const visitor = await room.connect({ open: true });
    const before = contextCount();
    expect(await join(visitor, token)).toMatchObject({ ok: false, reason: "join_invalid" });
    expectNothingWritten(inviteId, before);

    await openA2aContext({
      grantId: visitor.grantId,
      role: "server",
      peerContextId: "visitor-in-room",
      localSessionKey: room.sessionKey,
      localAgentId: ROOM_AGENT,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    const after = contextCount();
    expect(await join(await room.connect(), token)).toMatchObject({ ok: false, reason: "join_invalid" });
    expect(contextCount()).toBe(after);
    expect(getA2aChatInvite(inviteId)?.uses).toBe(0);
  });

  it("refuses a join over a revoked grant without taking a use", async () => {
    const { inviteId, token } = await invite();
    const second = await room.connect();
    await revokeA2aGrant(second.grantId);
    const before = contextCount();
    expect(await join(second, token)).toMatchObject({ ok: false, reason: "join_invalid" });
    expectNothingWritten(inviteId, before);
  });

  it("refuses a join on a conversation the peer holds in another chat", async () => {
    const { inviteId, token } = await invite();
    const elsewhere = await room.hostedChat(room.first);
    const theirs = listA2aContextsForSession(elsewhere)[0];
    const before = contextCount();
    expect(await join(room.first, token, { peerContextId: theirs?.peerContextId })).toMatchObject({
      ok: false,
      reason: "join_invalid",
    });
    expectNothingWritten(inviteId, before);
  });

  it("changes nothing for a join on a conversation already in the room", async () => {
    const { inviteId, token } = await invite();
    const own = listA2aContextsForSession(room.sessionKey)[0];
    const before = contextCount();
    expect(await join(room.first, token, { peerContextId: own?.peerContextId })).toMatchObject({
      ok: true,
      joined: false,
    });
    expectNothingWritten(inviteId, before);
  });

  it("refuses when the invited chat is gone, and does not make it again", async () => {
    const gone = `agent:${ROOM_AGENT}:a2a:00000000deadbeef`;
    const token = "g".repeat(43);
    await insertA2aChatInvite(
      {
        inviteId: "inv_gone",
        tokenDigest: createHash("sha256").update(token).digest("hex"),
        localSessionKey: gone,
        publicationId: room.publicationId,
        uses: 0,
        expiresAtMs: NOW + DAY_MS,
        createdAtMs: NOW,
        updatedAtMs: NOW,
      },
      testChatShareRow(),
    );
    const before = contextCount();
    expect(await join(await room.connect(), token)).toMatchObject({ ok: false, reason: "join_chat_gone" });
    expect(contextCount()).toBe(before);
    expect(loadSessionEntry(gone).entry).toBeUndefined();
    expect(getA2aChatInvite("inv_gone")?.uses).toBe(0);
  });

  it("logs one line per refusal, with the reason and never the token", async () => {
    const { token } = await invite();
    const elsewhere = await room.connect({ publicationId: await room.publishOther("bookkeeper") });
    await join(elsewhere, token);
    const logged = records.filter((record) => record.includes("evt=a2a_chat_join"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("outcome=refused");
    expect(logged[0]).toContain("reason=join_invalid");
    expect(records.join("\n")).not.toContain(token);
  });
});
