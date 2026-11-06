/**
 * A chat invite managed as a share of kind `chat` (private-repo/1p/plans/shared-documents/
 * D8, D13, D29; lanes/fold.md F4, F6, F12), over the real stores and the real
 * host admission.
 *
 * The authority is the rule under test: making an invite and joining with one
 * take a person's own connection or an approved card; rotating and ending also
 * take any operator connection and the hosted chat's own agent. Each end of the
 * invite keeps today's answer: an ended invite says `join_revoked`, a run-out
 * one `join_expired`, and a rotated one's old token `join_invalid`, with the
 * uses kept.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { deriveShareLink, parseShareLink } from "../../sharing/link.js";
import { getShareByLocalId } from "../../sharing/store.js";
import { foldedShareAddress } from "../open/share-address.js";
import { setA2aTransport, type A2aTransport } from "../transport/types.js";
import { readPlayerOneWireEnvelope, writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { admitA2aChatJoin } from "./join-host.js";
import {
  ROOM_AGENT,
  ROOM_CARD,
  ROOM_CLI,
  ROOM_PERSON,
  ROOM_TEST_ORIGIN,
  roomAgentAuthority,
  startRoomTestHarness,
  type RoomConnection,
  type RoomTestHarness,
} from "./room.test-helpers.js";
import { createChatShare, endChatShare, joinChatShare, rotateChatShare } from "./share-arm.js";
import { getA2aChatInvite } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

let room: RoomTestHarness;

beforeEach(async () => {
  room = await startRoomTestHarness("a2a-chat-share-arm-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ROOM_TEST_ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  room.dispose();
});

const chatShareCount = (): number =>
  Number((getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM shares WHERE kind = 'chat'").get() as { n: number }).n);

function tokenOf(link: string | null): string {
  const parsed = parseShareLink(link ?? "");
  if (!parsed.ok) {
    throw new Error(`not a share link: ${link}`);
  }
  return parsed.link.token;
}

async function made(input: { expiresInDays?: number; maxUses?: number } = {}) {
  const created = await createChatShare(ROOM_PERSON, { sessionKey: room.sessionKey, ...input });
  if (!created.ok || !created.link) {
    throw new Error(`invite refused: ${created.ok ? "no link" : created.code}`);
  }
  return { share: created.share, link: created.link, token: tokenOf(created.link) }; // secret-scan-ok: read from a parsed link, not a literal
}

/** The host's admission of a join on a connection's grant, as its transport would call it. */
async function hostAnswers(connection: RoomConnection, token: string, now: number = Date.now()) {
  const peerContextId = `ctx-${connection.peerId}-${now}`;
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
        writePlayerOneWireEnvelope({
          author: { kind: "human", displayName: "Rae" },
          contextId: peerContextId,
          join: token,
        }),
      ),
    },
    { now: () => now },
  );
}

describe("making a chat invite", () => {
  it("only a hosted chat holding paired conversations of a local publication can get a chat share", async () => {
    const { share, link } = await made({ maxUses: 2 });
    expect(share).toMatchObject({ kind: "chat", role: "owner", state: "active", localSessionKey: room.sessionKey });
    expect(parseShareLink(link)).toEqual({
      ok: true,
      link: { origin: ROOM_TEST_ORIGIN, token: expect.any(String), hostAgentId: ROOM_AGENT }, // secret-scan-ok: read from a parsed link, not a literal
    });
    expect(getA2aChatInvite(share.localId)).toMatchObject({ maxUses: 2, uses: 0, publicationId: room.publicationId });

    const visitorChat = await room.hostedChat(await room.connect({ open: true }));
    for (const sessionKey of [`agent:${ROOM_AGENT}:main`, visitorChat]) {
      expect(await createChatShare(ROOM_PERSON, { sessionKey }), sessionKey).toMatchObject({
        ok: false,
        code: "not_hosted_chat",
      });
    }
    expect(chatShareCount()).toBe(1);
  });

  it("a decision makes the invite its card approved, and the owner's person reads the same link again", async () => {
    const created = await createChatShare(ROOM_CARD, { sessionKey: room.sessionKey, expiresInDays: 2 });
    if (!created.ok) {
      throw new Error(created.code);
    }
    const again = deriveShareLink(created.share, ROOM_PERSON, ROOM_TEST_ORIGIN, foldedShareAddress(created.share));
    expect(again).toEqual({ ok: true, link: created.link });
    expect(created.chat).toMatchObject({ state: "live", expiresAtMs: created.share.createdAt + 2 * DAY_MS });
  });

  it("an agent authority cannot make one or join with one", async () => {
    const agent = roomAgentAuthority(room.sessionKey);
    for (const authority of [agent, ROOM_CLI]) {
      expect(await createChatShare(authority, { sessionKey: room.sessionKey })).toMatchObject({
        ok: false,
        code: "authority_refused",
      });
    }
    expect(chatShareCount()).toBe(0);

    const sends: unknown[] = [];
    const counting = {
      send: async (message: unknown) => {
        sends.push(message);
        return { status: "accepted" };
      },
    };
    setA2aTransport(counting as unknown as A2aTransport);
    const link = { origin: ROOM_TEST_ORIGIN, token: "t".repeat(43), hostAgentId: ROOM_AGENT };
    for (const authority of [agent, ROOM_CLI]) {
      expect(await joinChatShare(authority, { link })).toMatchObject({ ok: false, code: "authority_refused" });
    }
    expect(sends).toHaveLength(0);
  });

  it("refuses limits out of range in the kind's own words", async () => {
    for (const bad of [{ expiresInDays: 0 }, { expiresInDays: 91 }, { maxUses: 0 }]) {
      expect(await createChatShare(ROOM_PERSON, { sessionKey: room.sessionKey, ...bad })).toMatchObject({
        ok: false,
        code: "invalid_invite",
      });
    }
    expect(chatShareCount()).toBe(0);
  });
});

describe("ending and rotating a chat invite", () => {
  it("an ended chat share still answers join_revoked, an expired one join_expired", async () => {
    const ended = await made();
    const connection = await room.connect();
    const answer = await endChatShare(roomAgentAuthority(room.sessionKey), { shareId: ended.share.shareId });
    expect(answer).toMatchObject({ ok: true, share: { state: "ended" } });
    // The row stays, so the token keeps its answer.
    expect(getShareByLocalId(ended.share.localId)?.state).toBe("ended");
    expect(await hostAnswers(connection, ended.token)).toMatchObject({ ok: false, reason: "join_revoked" });

    const running = await made({ expiresInDays: 1 });
    expect(await hostAnswers(connection, running.token, Date.now() + 2 * DAY_MS)).toMatchObject({
      ok: false,
      reason: "join_expired",
    });
    // Core's sweep writing `expired` does not change the answer.
    getPlayerOneDb()
      .prepare("UPDATE shares SET state = 'expired', expires_at = ? WHERE local_id = ?")
      .run(Date.now() - 1, running.share.localId);
    expect(await hostAnswers(connection, running.token)).toMatchObject({ ok: false, reason: "join_expired" });
  });

  it("rotating a chat share keeps its use count and the old token answers join_invalid", async () => {
    const { share, token } = await made({ maxUses: 3 });
    const first = await room.connect();
    expect(await hostAnswers(first, token)).toMatchObject({ ok: true, joined: true });
    expect(getA2aChatInvite(share.localId)?.uses).toBe(1);

    const rotated = await rotateChatShare(ROOM_PERSON, { shareId: share.shareId });
    if (!rotated.ok || !rotated.link) {
      throw new Error(`rotate refused: ${rotated.ok ? "no link" : rotated.code}`);
    }
    expect(rotated.share.linkGeneration).toBe(share.linkGeneration + 1);
    const fresh = tokenOf(rotated.link);
    expect(fresh).not.toBe(token);
    expect(getA2aChatInvite(share.localId)?.uses).toBe(1);

    const second = await room.connect();
    expect(await hostAnswers(second, token)).toMatchObject({ ok: false, reason: "join_invalid" });
    expect(await hostAnswers(second, fresh)).toMatchObject({ ok: true, joined: true });
    expect(getA2aChatInvite(share.localId)?.uses).toBe(2);
  });

  it("narrowing takes any operator connection and the hosted chat's own agent, never another chat's", async () => {
    const { share } = await made();
    const elsewhere = { kind: "agent" as const, agentId: ROOM_AGENT, sessionKey: `agent:${ROOM_AGENT}:main` };
    expect(await rotateChatShare(elsewhere, { shareId: share.shareId })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
    expect(await endChatShare(elsewhere, { shareId: share.shareId })).toMatchObject({
      ok: false,
      code: "authority_refused",
    });
    // A CLI may rotate, and is not handed the new link.
    const byCli = await rotateChatShare(ROOM_CLI, { shareId: share.shareId });
    expect(byCli).toMatchObject({ ok: true, link: null });
    expect((await endChatShare(ROOM_CLI, { shareId: share.shareId })).ok).toBe(true);
    expect(await rotateChatShare(ROOM_PERSON, { shareId: share.shareId })).toMatchObject({
      ok: false,
      code: "share_not_live",
    });
  });

  it("answers share_not_found for a share that is not a chat invite owned here", async () => {
    for (const shareId of ["no-such-share", room.sessionKey]) {
      expect(await endChatShare(ROOM_PERSON, { shareId })).toMatchObject({ ok: false, code: "share_not_found" });
      expect(await rotateChatShare(ROOM_PERSON, { shareId })).toMatchObject({ ok: false, code: "share_not_found" });
    }
  });
});
