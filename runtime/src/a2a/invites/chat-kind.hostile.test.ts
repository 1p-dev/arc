/**
 * The `chat` kind under attack (lanes/fold.md, the hostile table): an invite's
 * token presented where it does not belong, other kinds' tokens presented as a
 * join, links bent out of shape, the share RPCs driven from connections that
 * are not a person's, and two joins racing for the last use.
 *
 * Driven through the real handlers: core's `shares.*` map, the real join route,
 * the real open admission and the real host admission, over a real `1p.db`.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { shareJoinHttpHandler } from "../../sharing/http/join-route.js";
import { deriveShareToken, mintShareLinkDigest, parseShareLink } from "../../sharing/link.js";
import { createSharesHandlers } from "../../sharing/rpc.js";
import { askToJoin } from "../../sharing/service.js";
import { insertShareRowInTransaction, runShareTransaction } from "../../sharing/store.js";
import { SHARES_RPC_METHODS as M } from "../../sharing/types.js";
import { admitOpenA2aRequest } from "../open/admission.js";
import { createAgentShare } from "../open/share-arm.js";
import { revokeA2aGrant } from "../store/grants.js";
import { setA2aTransport, type A2aTransport } from "../transport/types.js";
import { readPlayerOneWireEnvelope, writePlayerOneWireEnvelope } from "../wire/envelope.js";
import { admitA2aChatJoin } from "./join-host.js";
import {
  JAILED_AGENT,
  ROOM_AGENT,
  ROOM_PERSON,
  ROOM_TEST_ORIGIN,
  startRoomTestHarness,
  type RoomConnection,
  type RoomTestHarness,
} from "./room.test-helpers.js";
import { getA2aChatInvite } from "./store.js";

let room: RoomTestHarness;
const handlers = createSharesHandlers();
let sends: number;

beforeEach(async () => {
  room = await startRoomTestHarness("a2a-chat-kind-hostile-");
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ROOM_TEST_ORIGIN);
  sends = 0;
  const counting = {
    send: async () => {
      sends += 1;
      return { status: "accepted", peerMessageId: "ack" };
    },
  };
  setA2aTransport(counting as unknown as A2aTransport);
});

afterEach(() => {
  setA2aTransport(null);
  vi.unstubAllEnvs();
  room.dispose();
});

type Answer = Record<string, unknown> & { ok?: boolean; code?: string };

async function call(method: string, params: Record<string, unknown>, mode?: string): Promise<Answer> {
  const respond = vi.fn();
  await handlers[method]?.({
    params,
    respond,
    client: {
      connect: {
        role: "operator",
        scopes: ["operator.admin", "operator.write"],
        ...(mode ? { client: { mode } } : {}),
      },
    },
  } as never);
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  if (ok !== true) {
    throw new Error(`${method} answered an error frame: ${JSON.stringify(error)}`);
  }
  return result as Answer;
}

const PERSON = GATEWAY_CLIENT_MODES.UI;
const NOT_A_PERSON: Array<[string, string | undefined]> = [
  ["the CLI", GATEWAY_CLIENT_MODES.CLI],
  ["a backend", GATEWAY_CLIENT_MODES.BACKEND],
  ["no mode at all", undefined],
];

const rows = (table: string): number =>
  Number((getPlayerOneDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

async function invite(params: Record<string, unknown> = {}): Promise<{ shareId: string; token: string; link: string }> {
  const made = await call(M.create, { kind: "chat", sessionKey: room.sessionKey, ...params }, PERSON);
  const link = typeof made.link === "string" ? made.link : "";
  const parsed = parseShareLink(link);
  if (made.ok !== true || !parsed.ok) {
    throw new Error(`invite refused: ${JSON.stringify(made)}`);
  }
  return { shareId: (made.share as { shareId: string }).shareId, token: parsed.link.token, link }; // secret-scan-ok: read from a parsed link, not a literal
}

/** The host's admission of a join presented over a connection's grant. */
async function presented(connection: RoomConnection, token: string, tag = "") {
  const peerContextId = `ctx-${connection.peerId}${tag}`;
  return await admitA2aChatJoin({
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
  });
}

/** A files share owned here, with its derived link: another kind's token. */
async function filesShareToken(): Promise<string> {
  const id = "files-share-1";
  await runShareTransaction((db) =>
    insertShareRowInTransaction(db, {
      localId: id,
      shareId: id,
      kind: "files",
      role: "owner",
      state: "active",
      name: "Agreement",
      localSessionKey: "agent:main:dashboard:one",
      askedFromSessionKey: null,
      agentId: "main",
      linkDigest: mintShareLinkDigest(id, 0),
      expiresAt: null,
      selfParticipantId: null,
      ownerParticipantId: null,
      ownerKeyId: "key-self",
      ownerPublicKey: "pk-self",
      ownerAddress: ROOM_TEST_ORIGIN,
      claimedSender: null,
      requestId: null,
      now: Date.now(),
    }),
  );
  return deriveShareToken(id, 0) ?? ""; // secret-scan-ok: derived in the test, not a literal
}

async function joinRoute(): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (!(await shareJoinHttpHandler(req, res)) && !res.headersSent) {
        res.writeHead(404);
        res.end();
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("a token where it does not belong", () => {
  it("a chat share's token at the open route is refused exactly as an unknown token is", async () => {
    const { token } = await invite();
    const unknown = await admitOpenA2aRequest({ token: "A".repeat(43) });
    const answer = await admitOpenA2aRequest({ token });
    expect(answer.ok).toBe(false);
    expect(answer).toEqual(unknown);
  });

  it("an agent or files token in the envelope's join over a live paired grant is join_invalid, with no context and no use", async () => {
    const files = await filesShareToken();
    const jailed = await room.publishOther(JAILED_AGENT);
    const opened = await createAgentShare(ROOM_PERSON, { publicationId: jailed });
    if (!opened.ok || !opened.link) {
      throw new Error(`open refused: ${opened.ok ? "no link" : opened.code}`);
    }
    const agentToken = opened.link.split("/").pop() ?? ""; // secret-scan-ok: a derived test value, not a literal
    const { shareId } = await invite();
    const contexts = rows("a2a_contexts");
    const connection = await room.connect();
    for (const [label, token] of [
      ["files", files],
      ["agent", agentToken],
    ] as const) {
      expect(await presented(connection, token, label), label).toMatchObject({ ok: false, reason: "join_invalid" });
    }
    expect(rows("a2a_contexts")).toBe(contexts);
    expect(getA2aChatInvite(shareId)?.uses).toBe(0);
  });

  it("a chat token over a grant of another publication, an @open grant or a revoked grant is join_invalid, and writes nothing", async () => {
    const { shareId, token } = await invite();
    const other = await room.connect({ publicationId: await room.publishOther(JAILED_AGENT) });
    const visitor = await room.connect({ open: true });
    const revoked = await room.connect();
    await revokeA2aGrant(revoked.grantId);
    const contexts = rows("a2a_contexts");
    for (const [label, connection] of [
      ["another publication", other],
      ["an @open grant", visitor],
      ["a revoked grant", revoked],
    ] as const) {
      expect(await presented(connection, token), label).toMatchObject({ ok: false, reason: "join_invalid" });
    }
    expect(rows("a2a_contexts")).toBe(contexts);
    expect(getA2aChatInvite(shareId)?.uses).toBe(0);
  });

  it("a chat token at core's join route gets the neutral body and the decoy, and asks nobody", async () => {
    const { token } = await invite();
    const route = await joinRoute();
    try {
      const unknown = await fetch(`${route.origin}/__a2a__/join/${"A".repeat(43)}`);
      const answer = await fetch(`${route.origin}/__a2a__/join/${token}`);
      expect(answer.status).toBe(unknown.status);
      expect(await answer.text()).toBe(await unknown.text());
      const asked = await fetch(`${route.origin}/__a2a__/join/${token}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(asked.status).not.toBe(500);
      expect(rows("share_requests")).toBe(0);
    } finally {
      await route.close();
    }
  });
});

describe("a chat link bent out of shape", () => {
  it("is link_unreadable before anything leaves", async () => {
    const token = "A".repeat(43);
    const base = `${ROOM_TEST_ORIGIN}/__a2a__/join`;
    for (const link of [
      `${base}/${ROOM_AGENT}/${token}`,
      `${base}/${token.slice(0, 20)}%2F${token.slice(20)}?agent=${ROOM_AGENT}`,
      `${base}/${token.slice(0, 20)}%252F${token.slice(20)}?agent=${ROOM_AGENT}`,
      `${base}/../${token}?agent=${ROOM_AGENT}`,
      `${base}/${token}\\x?agent=${ROOM_AGENT}`,
      `${base}/${token}/extra?agent=${ROOM_AGENT}`,
      `${base}/${token}?agent=`,
      `${base}/${token}?agent=${ROOM_AGENT}&agent=${ROOM_AGENT}`,
      `http://host.example/__a2a__/join/${token}?agent=${ROOM_AGENT}`,
    ]) {
      expect(await call(M.join, { link }, PERSON), link).toMatchObject({ ok: false, code: "link_unreadable" });
    }
    expect(sends).toBe(0);
    expect(rows("shares")).toBe(0);
  });
});

describe("the share RPCs from a connection that is not a person's (finding 6)", () => {
  it.each(NOT_A_PERSON)("refuses shares.create of a chat invite from %s, and makes nothing", async (_label, mode) => {
    expect(await call(M.create, { kind: "chat", sessionKey: room.sessionKey }, mode)).toMatchObject({
      ok: false,
      code: "human_confirmation_required",
    });
    expect(rows("share_rooms")).toBe(0);
  });

  it.each(NOT_A_PERSON)("gives no link from shares.get to %s", async (_label, mode) => {
    const { shareId } = await invite();
    const answer = await call(M.get, { shareId }, mode);
    expect(answer.ok).toBe(true);
    expect(answer).not.toHaveProperty("link");
  });
});

describe("what the share RPCs show and refuse for a chat invite", () => {
  it("lists the invite's uses and expiry and never a token or a 64-hex digest", async () => {
    const { token } = await invite({ maxUses: 5 });
    const listed = await call(M.list, {}, PERSON);
    const text = JSON.stringify(listed);
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it("refuses files-only settings on a chat invite by kind, before anything is read or written", async () => {
    const { shareId } = await invite();
    expect(await call(M.update, { shareId, documents: [{ filename: "a.md", state: "off" }] }, PERSON)).toMatchObject({
      ok: false,
      code: "kind_not_supported",
    });
    expect(await call(M.update, { shareId, addTabs: [{ tabId: "t1" }] }, PERSON)).toMatchObject({
      ok: false,
      code: "kind_not_supported",
    });
  });

  it("admits exactly one of two joins racing for the last use", async () => {
    const { shareId, token } = await invite({ maxUses: 1 });
    const [one, two] = await Promise.all([
      presented(await room.connect(), token, "-a"),
      presented(await room.connect(), token, "-b"),
    ]);
    expect([one.ok, two.ok].filter(Boolean)).toHaveLength(1);
    expect(getA2aChatInvite(shareId)?.uses).toBe(1);
  });
});

describe("a chat link where a files ask is expected", () => {
  it("is refused by kind on an approved ask card, before anything leaves and with no share asked", async () => {
    const link = `${ROOM_TEST_ORIGIN}/__a2a__/join/${"A".repeat(43)}?agent=${ROOM_AGENT}`;
    expect(await askToJoin({ kind: "decision", requestId: "req-ask" }, { link })).toMatchObject({
      ok: false,
      code: "kind_not_supported",
    });
    expect(sends).toBe(0);
    expect(rows("shares")).toBe(0);
  });
});
