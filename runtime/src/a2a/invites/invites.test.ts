/**
 * Chat invites, over the real store: for which chat one may be made, and what
 * the row keeps. Who may make one is the share arm's question
 * (`share-arm.test.ts`).
 *
 * THE CASE THAT BITES is `keeps the token's digest and never the token`. The
 * link is the only place the token exists, so the test reads every column of
 * the row back raw and looks for it, beside the positive control that the
 * digest there is the token's.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { parseShareLink } from "../../sharing/link.js";
import { isA2aHostedChat } from "../conversation/admission.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { listA2aContextsForSession, markA2aContextDeleted, openA2aContext } from "../store/contexts.js";
import { A2A_CHAT_INVITE_DEFAULT_DAYS, createA2aChatInvite } from "./invites.js";
import {
  JAILED_AGENT,
  ROOM_AGENT,
  ROOM_TEST_ORIGIN,
  startRoomTestHarness,
  type RoomTestHarness,
} from "./room.test-helpers.js";
import {
  findA2aChatInviteByDigest,
  getA2aChatInvite,
  listA2aChatInvites,
  revokeA2aChatInvite,
  takeA2aChatInviteUse,
} from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

let room: RoomTestHarness;

beforeEach(async () => {
  room = await startRoomTestHarness("a2a-invites-");
});

afterEach(() => {
  room.dispose();
});

async function invite(params: { sessionKey?: string; expiresInDays?: unknown; maxUses?: unknown } = {}) {
  return await createA2aChatInvite({
    sessionKey: params.sessionKey ?? room.sessionKey,
    ...(params.expiresInDays === undefined ? {} : { expiresInDays: params.expiresInDays }),
    ...(params.maxUses === undefined ? {} : { maxUses: params.maxUses }),
    origin: ROOM_TEST_ORIGIN,
    now: () => NOW,
  });
}

function tokenOf(url: string): string {
  const parsed = parseShareLink(url);
  if (!parsed.ok) {
    throw new Error(`not a share link: ${url}`);
  }
  return parsed.link.token;
}

describe("making an invite", () => {
  it("answers a share link on this instance's origin, naming the published agent", async () => {
    const made = await invite();
    if (!made.ok) {
      throw new Error(made.reason);
    }
    const parsed = parseShareLink(made.url);
    expect(parsed).toEqual({
      ok: true,
      link: { origin: ROOM_TEST_ORIGIN, hostAgentId: ROOM_AGENT, token: expect.any(String) }, // secret-scan-ok: read from a parsed link, not a literal
    });
    expect(tokenOf(made.url)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(made.invite).toMatchObject({
      sessionKey: room.sessionKey,
      publicationId: room.publicationId,
      hostAgentId: ROOM_AGENT,
      state: "live",
      uses: 0,
      expiresAtMs: NOW + A2A_CHAT_INVITE_DEFAULT_DAYS * DAY_MS,
    });
    expect(made.invite).not.toHaveProperty("maxUses");
    // The view a page and a tool are given carries neither the token nor its digest.
    expect(JSON.stringify(made.invite)).not.toContain(tokenOf(made.url));
    expect(Object.keys(made.invite)).not.toContain("tokenDigest");
  });

  // THE ONE THAT BITES.
  it("keeps the token's digest and never the token", async () => {
    const made = await invite({ maxUses: 3, expiresInDays: 2 });
    if (!made.ok) {
      throw new Error(made.reason);
    }
    const token = tokenOf(made.url);
    const row = getPlayerOneDb()
      .prepare("SELECT s.*, r.* FROM shares s JOIN share_rooms r ON r.share_local_id = s.local_id")
      .get() as Record<string, unknown>;
    for (const [column, value] of Object.entries(row)) {
      expect(String(value), `${column} holds the token`).not.toContain(token);
    }
    // Positive control: the digest IS the token's, so a join can find it.
    const digest = createHash("sha256").update(token).digest("hex");
    expect(row.link_digest).toBe(digest);
    expect(findA2aChatInviteByDigest(digest)?.inviteId).toBe(made.invite.inviteId);
    expect(row).toMatchObject({ max_uses: 3, uses: 0, expires_at: NOW + 2 * DAY_MS });
  });

  it("derives a different token for every invite, each its own share's", async () => {
    const one = await invite();
    const two = await invite();
    if (!one.ok || !two.ok) {
      throw new Error("refused");
    }
    expect(tokenOf(one.url)).not.toBe(tokenOf(two.url));
  });

  it("refuses a chat nobody on another installation started, and makes nothing", async () => {
    for (const sessionKey of [`agent:${ROOM_AGENT}:main`, `agent:${ROOM_AGENT}:a2a:0123456789abcdef`]) {
      const made = await invite({ sessionKey });
      expect(made).toMatchObject({ ok: false, reason: "not_hosted_chat" });
    }
    expect(getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_rooms").get()).toEqual({ n: 0 });
  });

  it("refuses a public link's chat, and a chat holding a public link's conversation", async () => {
    // A visitor's chat is a sandboxed agent's, and a chat of several
    // conversations sends its replies to every party: never a room.
    const visitor = await room.connect({ open: true });
    const visitorChat = await room.hostedChat(visitor);
    expect(await invite({ sessionKey: visitorChat })).toMatchObject({ ok: false, reason: "not_hosted_chat" });
    // The paired chat, once a public link's conversation is in it too.
    await openA2aContext({
      grantId: visitor.grantId,
      role: "server",
      peerContextId: "visitor-in-room",
      localSessionKey: room.sessionKey,
      localAgentId: ROOM_AGENT,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    expect(await invite()).toMatchObject({ ok: false, reason: "not_hosted_chat" });
    expect(getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_rooms").get()).toEqual({ n: 0 });
  });

  it("refuses an expiry or a use limit out of range, and a missing origin", async () => {
    for (const bad of [{ expiresInDays: 0 }, { expiresInDays: 91 }, { expiresInDays: 1.5 }, { maxUses: 0 }]) {
      expect(await invite(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "invalid_invite" });
    }
    const noOrigin = await createA2aChatInvite({ sessionKey: room.sessionKey, origin: null });
    expect(noOrigin).toMatchObject({ ok: false, reason: "no_origin" });
  });

  it("lets the operator open a jailed agent's hosted chat too: only the jailed agent itself is refused, by the tool", async () => {
    // The jailed agent never holds the tool (the jail floor); its operator may
    // still open the chat to another connection from the page.
    const jailedPublication = await room.publishOther(JAILED_AGENT);
    const connection = await room.connect({ publicationId: jailedPublication });
    const chat = await room.hostedChat(connection, JAILED_AGENT);
    expect((await invite({ sessionKey: chat })).ok).toBe(true);
  });
});

describe("a room's facts are asked of every conversation in it, never the oldest", () => {
  // The team room's audit (`lanes/tr3.md`): a fact about the CHAT may use any
  // conversation, and must not depend on which one is first.
  async function joinRoom(connection: { grantId: string }, peerContextId: string) {
    return await openA2aContext({
      grantId: connection.grantId,
      role: "server",
      peerContextId,
      localSessionKey: room.sessionKey,
      localAgentId: ROOM_AGENT,
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
  }

  it("is a hosted chat while anybody from another installation is still in it", async () => {
    const second = await joinRoom(await room.connect(), "second-in-room");
    const firstContext = listA2aContextsForSession(room.sessionKey).find(
      (context) => context.grantId === room.first.grantId,
    );
    expect(isA2aHostedChat(room.sessionKey)).toBe(true);

    // The one who opened the room is gone; the one who joined is not.
    expect(firstContext).toBeDefined();
    await markA2aContextDeleted(firstContext?.contextKey ?? "");
    expect(isA2aHostedChat(room.sessionKey)).toBe(true);
    expect((await invite()).ok).toBe(true);

    await markA2aContextDeleted(second.contextKey);
    expect(isA2aHostedChat(room.sessionKey)).toBe(false);
    expect(isA2aHostedChat(`agent:${ROOM_AGENT}:main`)).toBe(false);
  });

  it("refuses an invite into a room whose conversations do not name one publication", async () => {
    // A join is admitted only on the invite's publication, so this is a room the
    // product never makes; the oldest conversation must not answer for it.
    const otherPublication = await room.publishOther(JAILED_AGENT);
    await joinRoom(await room.connect({ publicationId: otherPublication }), "other-publication-in-room");
    expect(await invite()).toMatchObject({ ok: false, reason: "not_hosted_chat" });
    expect(getPlayerOneDb().prepare("SELECT COUNT(*) AS n FROM share_rooms").get()).toEqual({ n: 0 });
  });
});

describe("listing and ending", () => {
  it("lists every invite, or one chat's, newest first, with its state", async () => {
    const other = await room.hostedChat(await room.connect());
    const first = await invite();
    const second = await createA2aChatInvite({ sessionKey: other, origin: ROOM_TEST_ORIGIN, now: () => NOW + 1 });
    if (!first.ok || !second.ok) {
      throw new Error("refused");
    }
    expect(listA2aChatInvites().map((row) => row.inviteId)).toEqual([second.invite.inviteId, first.invite.inviteId]);
    expect(listA2aChatInvites({ localSessionKey: room.sessionKey }).map((row) => row.inviteId)).toEqual([
      first.invite.inviteId,
    ]);
  });

  it("ends for good and idempotently, keeping the first time, and the row stays", async () => {
    const made = await invite();
    if (!made.ok) {
      throw new Error(made.reason);
    }
    const ended = await revokeA2aChatInvite(made.invite.inviteId, NOW + 5);
    expect(ended).toMatchObject({ revokedAtMs: NOW + 5 });
    const again = await revokeA2aChatInvite(made.invite.inviteId, NOW + 9);
    expect(again).toMatchObject({ revokedAtMs: NOW + 5 });
    expect(getPlayerOneDb().prepare("SELECT state FROM shares WHERE local_id = ?").get(made.invite.inviteId)).toEqual({
      state: "ended",
    });
    expect(await revokeA2aChatInvite("no-such-invite", NOW)).toBeNull();
  });
});

describe("taking a use", () => {
  it("counts up to the limit and no further, and never on a revoked or expired invite", async () => {
    const made = await invite({ maxUses: 2 });
    if (!made.ok) {
      throw new Error(made.reason);
    }
    const id = made.invite.inviteId;
    expect(await takeA2aChatInviteUse(id, NOW + 1)).toBe(true);
    expect(await takeA2aChatInviteUse(id, NOW + 2)).toBe(true);
    expect(await takeA2aChatInviteUse(id, NOW + 3)).toBe(false);
    expect(getA2aChatInvite(id)?.uses).toBe(2);

    const unlimited = await invite();
    if (!unlimited.ok) {
      throw new Error(unlimited.reason);
    }
    expect(await takeA2aChatInviteUse(unlimited.invite.inviteId, NOW + 8 * DAY_MS)).toBe(false);
    await revokeA2aChatInvite(unlimited.invite.inviteId, NOW);
    expect(await takeA2aChatInviteUse(unlimited.invite.inviteId, NOW + 1)).toBe(false);
  });
});
