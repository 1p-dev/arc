/**
 * The chat kind through core's real `shares.*` handlers (lanes/fold.md F3,
 * F12, A34): a person makes, reads, rotates and ends an invite with the share
 * methods, and joins one with `shares.join`, which hands a link carrying its
 * host agent to the fold's arm and never to the files ask.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { parseShareLink } from "../../sharing/link.js";
import { createSharesHandlers } from "../../sharing/rpc.js";
import { SHARES_RPC_METHODS as M } from "../../sharing/types.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { a2aProtocolUrl } from "../pairing/peer-client.js";
import { ensureSelfA2aPeer } from "../service.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { setA2aTransport, type A2aOutboundMessage, type A2aTransport } from "../transport/types.js";
import { a2aChatShareUrl } from "./link.js";
import { ROOM_AGENT, ROOM_TEST_ORIGIN, startRoomTestHarness, type RoomTestHarness } from "./room.test-helpers.js";

const handlers = createSharesHandlers();

type Call = { ok: boolean; result?: Record<string, unknown>; error?: { code?: string } };

async function call(method: string, params: Record<string, unknown>, mode?: string): Promise<Call> {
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
  return { ok: ok === true, result, error };
}

const PERSON = GATEWAY_CLIENT_MODES.UI;

const count = (table: string): number =>
  Number((getPlayerOneDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

describe("a chat invite on the host, through shares.*", () => {
  let room: RoomTestHarness;

  beforeEach(async () => {
    room = await startRoomTestHarness("a2a-chat-shares-rpc-");
    vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", ROOM_TEST_ORIGIN);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    room.dispose();
  });

  it("a person makes one with shares.create, reads it in shares.list and its link in shares.get, rotates and ends it", async () => {
    const created = await call(M.create, { kind: "chat", sessionKey: room.sessionKey, maxUses: 2 }, PERSON);
    expect(created.result).toMatchObject({ ok: true, share: { kind: "chat", role: "owner", state: "active" } });
    const shareId = String((created.result?.share as { shareId?: string } | undefined)?.shareId);
    const link = String(created.result?.link);
    const parsed = parseShareLink(link);
    expect(parsed).toMatchObject({ ok: true, link: { hostAgentId: ROOM_AGENT } });
    const token = parsed.ok ? parsed.link.token : "unparsed";

    const listed = await call(M.list, {}, PERSON);
    const listedShares = (listed.result?.shares ?? []) as Array<Record<string, unknown>>;
    const row = listedShares.find((share) => share.shareId === shareId);
    expect(row?.chat).toMatchObject({ sessionKey: room.sessionKey, uses: 0, maxUses: 2, state: "live" });
    // Never a link or a digest on a row.
    expect(JSON.stringify(listed.result)).not.toContain(token);

    expect((await call(M.get, { shareId }, PERSON)).result).toMatchObject({ ok: true, link });

    const rotated = await call(M.rotate, { shareId }, PERSON);
    expect(rotated.result).toMatchObject({ ok: true });
    expect(rotated.result?.link).not.toBe(link);
    expect((await call(M.get, { shareId }, PERSON)).result).toMatchObject({ link: rotated.result?.link });

    expect((await call(M.end, { shareId }, GATEWAY_CLIENT_MODES.CLI)).result).toMatchObject({
      ok: true,
      share: { state: "ended" },
    });
  });

  it("refuses shares.create of a chat invite from a connection that is not a person's", async () => {
    expect(
      (await call(M.create, { kind: "chat", sessionKey: room.sessionKey }, GATEWAY_CLIENT_MODES.CLI)).result,
    ).toMatchObject({
      ok: false,
      code: "human_confirmation_required",
    });
    expect(count("share_rooms")).toBe(0);
  });
});

describe("joining with a chat link, through shares.join", () => {
  const HOST_ORIGIN = "https://host.example";
  const HOST_AGENT = "advisor";
  const IMPORTED = "acme-advisor";
  const TOKEN = "t".repeat(43); // secret-scan-ok: a fixed test value, not a secret
  let env: A2aTestEnvironment;
  let sent: A2aOutboundMessage[];

  beforeEach(async () => {
    env = createA2aTestEnvironment("a2a-chat-join-rpc-");
    vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", "https://joiner.example");
    sent = [];
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
    const publication = await upsertA2aPublishedAgent({
      hostPeerId: peer.peerId,
      hostAgentId: HOST_AGENT,
      displayName: "Acme advisor",
      cardUrl: a2aProtocolUrl({ origin: HOST_ORIGIN, hostAgentId: HOST_AGENT }),
    });
    const grant = await createA2aGrant({
      direction: "import",
      granteePeerId: self.peer.peerId,
      publicationId: publication.publicationId,
      state: "active",
    });
    await registerA2aImportedAgent({ localAgentId: IMPORTED, grantId: grant.grantId });
    env.writeAgentsConfig([{ id: IMPORTED, runtime: { type: "a2a" } }]);
    const recording = {
      send: async (message: A2aOutboundMessage) => {
        sent.push(message);
        return { status: "accepted", peerMessageId: "ack-1" };
      },
    };
    setA2aTransport(recording as unknown as A2aTransport);
  });

  afterEach(() => {
    setA2aTransport(null);
    vi.unstubAllEnvs();
    env.dispose();
  });

  it("a chat link given to shares.join opens the joined chat and writes no share request", async () => {
    const link = a2aChatShareUrl({ origin: HOST_ORIGIN, token: TOKEN, hostAgentId: HOST_AGENT });
    const joined = await call(M.join, { link }, PERSON);
    expect(joined.result).toMatchObject({
      ok: true,
      kind: "chat",
      importedAgentId: IMPORTED,
      agentName: "Acme advisor",
    });
    const sessionKey = String(joined.result?.sessionKey);
    expect(listA2aContextsForSession(sessionKey)).toEqual([
      expect.objectContaining({ role: "client", state: "active" }),
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.join).toBe(TOKEN);
    // The files ask was never taken: no share, no request, nothing to any owner.
    expect(count("shares")).toBe(0);
    expect(count("share_requests")).toBe(0);
  });

  it("refuses a chat link from a connection that is not a person's, and sends nothing", async () => {
    const link = a2aChatShareUrl({ origin: HOST_ORIGIN, token: TOKEN, hostAgentId: HOST_AGENT });
    expect((await call(M.join, { link }, GATEWAY_CLIENT_MODES.CLI)).result).toMatchObject({
      ok: false,
      code: "human_confirmation_required",
    });
    expect(sent).toHaveLength(0);
  });

  it("answers the kind's own refusal for a chat link naming no import here", async () => {
    const link = a2aChatShareUrl({ origin: "https://elsewhere.example", token: TOKEN, hostAgentId: HOST_AGENT });
    expect((await call(M.join, { link }, PERSON)).result).toMatchObject({ ok: false, code: "join_no_grant" });
    expect(sent).toHaveLength(0);
    expect(count("a2a_contexts")).toBe(0);
  });
});
