/**
 * The `agent` kind under attack (lanes/fold.md, the hostile table): a public
 * link's token presented where it does not belong, another kind's token
 * presented at the open route, the share RPCs driven from connections that are
 * not a person's, and the link read by anyone but its owner's person.
 *
 * Driven through the real handlers: core's `shares.*` map, the real join route
 * and the real open admission, over a real `1p.db`.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { shareJoinHttpHandler } from "../../sharing/http/join-route.js";
import { deriveShareToken, mintShareLinkDigest } from "../../sharing/link.js";
import { createSharesHandlers } from "../../sharing/rpc.js";
import { insertShareRowInTransaction, runShareTransaction } from "../../sharing/store.js";
import { SHARES_RPC_METHODS } from "../../sharing/types.js";
import { listA2aGrants } from "../store/grants.js";
import { admitOpenA2aRequest } from "./admission.js";
import { OPEN_TEST_ORIGIN, startOpenTestHarness, type OpenTestHarness } from "./open.test-helpers.js";
import { getA2aOpenPublication } from "./store.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "./types.js";

let harness: OpenTestHarness;
const handlers = createSharesHandlers();

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-agent-kind-hostile-" });
  vi.stubEnv("PLAYER_ONE_GATEWAY_PUBLIC_URL", OPEN_TEST_ORIGIN);
});

afterEach(() => {
  harness.dispose();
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

async function openByPerson(): Promise<{ shareId: string; token: string; link: string }> {
  const made = await call(SHARES_RPC_METHODS.create, { kind: "agent", publicationId: harness.publicationId }, PERSON);
  const link = typeof made.link === "string" ? made.link : "";
  if (made.ok !== true || !link) {
    throw new Error(`open refused: ${JSON.stringify(made)}`);
  }
  const share = made.share as { shareId: string };
  return { shareId: share.shareId, token: link.split("/").pop() ?? "", link };
}

const rows = (table: string): number =>
  Number((getPlayerOneDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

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
      ownerAddress: OPEN_TEST_ORIGIN,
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
  it("a files share's token at the open route is refused exactly as an unknown token is", async () => {
    const files = await filesShareToken();
    const unknown = await admitOpenA2aRequest({ token: "A".repeat(43) });
    const presented = await admitOpenA2aRequest({ token: files });
    expect(presented.ok).toBe(false);
    expect(presented).toEqual(unknown);
  });

  it("an ended, a rotated-away and a suspended public link's token are refused and write nothing", async () => {
    const first = await openByPerson();
    await call(SHARES_RPC_METHODS.update, { shareId: first.shareId, agent: { suspended: true } }, PERSON);
    const counted = rows("share_agent_conversations");
    expect((await admitOpenA2aRequest({ token: first.token })).ok).toBe(false);
    await call(SHARES_RPC_METHODS.update, { shareId: first.shareId, agent: { suspended: false } }, PERSON);
    await call(SHARES_RPC_METHODS.rotate, { shareId: first.shareId }, PERSON);
    expect((await admitOpenA2aRequest({ token: first.token })).ok).toBe(false);
    const second = await call(SHARES_RPC_METHODS.get, { shareId: first.shareId }, PERSON);
    const rotatedToken = (typeof second.link === "string" ? second.link : "").split("/").pop() ?? "";
    await call(SHARES_RPC_METHODS.end, { shareId: first.shareId }, PERSON);
    expect((await admitOpenA2aRequest({ token: rotatedToken })).ok).toBe(false); // secret-scan-ok: a derived or random test value, not a literal
    expect(rows("share_agent_conversations")).toBe(counted);
  });

  it("a public link's token at the share join route gets the neutral body and the decoy, and asks nobody", async () => {
    const { token } = await openByPerson();
    const route = await joinRoute();
    try {
      const unknown = await fetch(`${route.origin}/__a2a__/join/${"A".repeat(43)}`);
      const presented = await fetch(`${route.origin}/__a2a__/join/${token}`);
      expect(presented.status).toBe(unknown.status);
      expect(await presented.text()).toBe(await unknown.text());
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

  it("refuses the same digest on two kinds", async () => {
    const { shareId } = await openByPerson();
    const digest = (
      getPlayerOneDb().prepare("SELECT link_digest FROM shares WHERE share_id = ?").get(shareId) as {
        link_digest: string;
      }
    ).link_digest;
    await expect(
      runShareTransaction((db) =>
        insertShareRowInTransaction(db, {
          localId: "files-2",
          shareId: "files-2",
          kind: "files",
          role: "owner",
          state: "active",
          name: "Copy",
          localSessionKey: "agent:main:dashboard:one",
          askedFromSessionKey: null,
          agentId: "main",
          linkDigest: digest,
          expiresAt: null,
          selfParticipantId: null,
          ownerParticipantId: null,
          ownerKeyId: "key-self",
          ownerPublicKey: "pk-self",
          ownerAddress: OPEN_TEST_ORIGIN,
          claimedSender: null,
          requestId: null,
          now: Date.now(),
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("the share RPCs from a connection that is not a person's (finding 6)", () => {
  it.each(NOT_A_PERSON)("refuses opening a public link from %s, with no row and no grant", async (_label, mode) => {
    expect(
      await call(SHARES_RPC_METHODS.create, { kind: "agent", publicationId: harness.publicationId }, mode),
    ).toMatchObject({ ok: false, code: "human_confirmation_required" });
    expect(rows("shares")).toBe(0);
    expect(listA2aGrants({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID })).toHaveLength(0);
  });

  it.each(NOT_A_PERSON)("refuses a widening change and a resume from %s, and lets it suspend", async (_label, mode) => {
    const { shareId } = await openByPerson();
    for (const agent of [{ dailyAllowance: null, turnsPerConversation: null }, { visitorNotice: "Hi." }]) {
      await call(SHARES_RPC_METHODS.update, { shareId, agent: { turnsPerConversation: 5 } }, PERSON);
      expect(await call(SHARES_RPC_METHODS.update, { shareId, agent }, mode)).toMatchObject({
        ok: false,
        code: "human_confirmation_required",
      });
    }
    expect(await call(SHARES_RPC_METHODS.update, { shareId, agent: { suspended: true } }, mode)).toMatchObject({
      ok: true,
    });
    expect(await call(SHARES_RPC_METHODS.update, { shareId, agent: { suspended: false } }, mode)).toMatchObject({
      ok: false,
      code: "human_confirmation_required",
    });
    expect(getA2aOpenPublication(harness.publicationId)?.state).toBe("suspended");
  });

  it("gives the public link again to the owner's person, and to nobody else", async () => {
    const { shareId, link } = await openByPerson();
    expect(await call(SHARES_RPC_METHODS.get, { shareId }, PERSON)).toMatchObject({ ok: true, link });
    for (const [, mode] of NOT_A_PERSON) {
      const got = await call(SHARES_RPC_METHODS.get, { shareId }, mode);
      expect(got.ok).toBe(true);
      expect(got.link).toBeUndefined();
    }
  });

  it("answers link_unavailable rather than a link whose digest is not the row's", async () => {
    const { shareId } = await openByPerson();
    getPlayerOneDb().prepare("UPDATE shares SET link_digest = ? WHERE share_id = ?").run("f".repeat(64), shareId);
    const got = await call(SHARES_RPC_METHODS.get, { shareId }, PERSON);
    expect(got.link).toBeUndefined();
    expect(got.linkUnavailable).toBe(true);
  });
});

describe("what the share RPCs show and refuse for a public link", () => {
  it("lists the link's terms and counters and never a token or a 64-hex digest", async () => {
    const { token } = await openByPerson();
    const listed = await call(SHARES_RPC_METHODS.list, {}, PERSON);
    const said = JSON.stringify(listed);
    expect(said).not.toContain(token);
    expect(said).not.toMatch(/[0-9a-f]{64}/);
    const [share] = listed.shares as Array<{ kind: string; agent?: { publicationId?: string; hasLink?: boolean } }>;
    expect(share).toMatchObject({ kind: "agent", agent: { publicationId: harness.publicationId, hasLink: true } });
  });

  it("refuses files-only settings on a public link by kind, before anything is read or written", async () => {
    const { shareId } = await openByPerson();
    expect(await call(SHARES_RPC_METHODS.update, { shareId, expiresInDays: 3 }, PERSON)).toMatchObject({
      ok: false,
      code: "kind_not_supported",
    });
    expect(
      await call(SHARES_RPC_METHODS.update, { shareId, documents: [{ filename: "a.md", state: "on" }] }, PERSON),
    ).toMatchObject({ ok: false, code: "kind_not_supported" });
    expect(rows("share_documents")).toBe(0);
    expect(rows("share_sends")).toBe(0);
  });

  it("carries today's tokens in code when the link refuses", async () => {
    harness.unjail();
    expect(
      await call(SHARES_RPC_METHODS.create, { kind: "agent", publicationId: harness.publicationId }, PERSON),
    ).toMatchObject({ ok: false, code: "not_sandboxed" });
    expect(
      await call(
        SHARES_RPC_METHODS.create,
        { kind: "agent", publicationId: harness.publicationId, terms: { dailyAllowance: "lots" } },
        PERSON,
      ),
    ).toMatchObject({ ok: false, code: "invalid_settings", field: "dailyAllowance" });
  });
});
