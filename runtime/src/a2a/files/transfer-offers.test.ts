/**
 * Offers going out and coming in, against the REAL instance transfer component.
 *
 * The same ground as `instance-transfer-adapter.test.ts`: production ports, the
 * instance's own database, and a loopback "peer" that answers every manifest
 * `busy`, so an accepted set parks open. What this file adds is who may be
 * offered to, who may be accepted from, where the sending peer is read from,
 * and what a hosted conversation's next reply stream is handed.
 *
 * A set that COMPLETES is the two-instance journey's to show.
 */

import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aLocalChat } from "../conversation/local-chat.js";
import {
  clearA2aConversationObservers,
  notifyA2aArtifact,
  type A2aArtifactNotice,
} from "../conversation/native-state.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { A2A_OPEN_GRANTEE_PEER_ID } from "../open/types.js";
import { signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { loadA2aSdk } from "../transport/sdk-load.js";
import { a2aSdkFileParts } from "../transport/sdk-mapping.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import {
  A2A_TRANSFER_MAX_UNANSWERED_OFFERS_PER_CONVERSATION,
  acceptA2aOfferedArtifact,
  createA2aInstanceTransferAdapter,
  getA2aInstanceTransfer,
  installA2aInstanceTransfer,
  resetA2aInstanceTransferForTests,
  type A2aInstanceTransferAdapter,
} from "./instance-transfer-adapter.js";
import { createA2aTransferNoticeQueue } from "./transfer-notice.js";
import { readA2aTransferNotices } from "./transfer-notice.test-helpers.js";
import { encodeA2aTransferSourceRef } from "./transfer-storage.js";

const HOST_AGENT = "transfer-offers-host";
const PEERS = [createA2aTestKeys(), createA2aTestKeys()];
const ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_PUBLIC_URL",
  A2A_TWO_INSTANCE_TEST_ENV,
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
] as const;

let env: A2aTestEnvironment;
let peerServer: Server;
let origin: string;
let adapters: A2aInstanceTransferAdapter[];
let workspace: { id: string; localPath: string };
let chatNumber = 0;
let offerNumber = 0;
const previousEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-transfer-offers-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: HOST_AGENT }]);
  getPlayerOneDb();
  adapters = [];
  // A workspace is PROVISIONED below. Refuse unless it falls inside the throwaway home.
  const workspaces = path.resolve(resolvePlayerOneWorkspacesDir());
  const tempRoots = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];
  if (!tempRoots.some((temp) => workspaces.startsWith(`${temp}${path.sep}`))) {
    throw new Error("the workspaces root is not under the temp directory; refusing to provision anything here");
  }
  const made = await workspaceCreate({
    name: `${HOST_AGENT} workspace`,
    localPath: path.join(env.directory, "workspaces", HOST_AGENT),
    agentId: HOST_AGENT,
    projectLinkMode: "owner-managed",
  });
  workspace = { id: made.id, localPath: made.localPath };
  peerServer = createServer((_req, res) => {
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"error":"busy"}');
  });
  await new Promise<void>((resolve) => peerServer.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(peerServer.address() as AddressInfo).port}`;
  for (const name of ENV_NAMES) {
    previousEnv.set(name, process.env[name]);
  }
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = origin;
  process.env[A2A_TWO_INSTANCE_TEST_ENV] = "1000";
  process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
});

afterEach(async () => {
  clearA2aConversationObservers();
  for (const adapter of adapters) {
    adapter.stop();
    for (const set of adapter.component.list({ active: true })) {
      if (set.direction === "inbound") {
        await adapter.component.cancel(set.setId);
      }
    }
    await adapter.notices.idle();
  }
  await resetA2aInstanceTransferForTests();
  await new Promise<void>((resolve) => peerServer.close(() => resolve()));
  for (const [name, value] of previousEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  env.dispose();
});

async function selfPeerId(): Promise<string> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error(`self peer unavailable: ${self.reason}`);
  }
  return self.peer.peerId;
}

async function adapter(): Promise<A2aInstanceTransferAdapter> {
  const made: A2aInstanceTransferAdapter = createA2aInstanceTransferAdapter({
    localPeerId: await selfPeerId(),
    // The waking door behind terminal news is a running gateway's queue. There is none here, so
    // it says so and the entry stands alone, which is the production fallback.
    notices: createA2aTransferNoticeQueue({
      namesOf: (setId) => made.namesOf(setId),
      deliver: async () => {
        throw new Error("no gateway in a unit test");
      },
    }),
  });
  adapters.push(made);
  return made;
}

/** A conversation this instance hosts. `granteePeerId` overrides the paired peer, for a public link. */
async function hostedConversation(options: { peerKeys?: (typeof PEERS)[number]; granteePeerId?: string } = {}) {
  chatNumber += 1;
  const peer = await upsertA2aPeer({
    publicKey: (options.peerKeys ?? PEERS[0]).publicKey,
    label: `importer ${chatNumber}`,
  });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: await selfPeerId(), hostAgentId: HOST_AGENT });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: options.granteePeerId ?? peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    returnOrigin: origin,
  });
  const sessionKey = `agent:${HOST_AGENT}:a2a:offers-${chatNumber}`;
  await ensureA2aLocalChat({ sessionKey, agentId: HOST_AGENT });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: `their-context-${chatNumber}`,
    localSessionKey: sessionKey,
    localAgentId: HOST_AGENT,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { peerId: peer.peerId, grantId: grant.grantId, contextKey: context.contextKey, sessionKey };
}

function shared(relativePath: string, bytes: string): { sourceRef: string; relativePath: string } {
  const absolute = path.join(workspace.localPath, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
  return {
    sourceRef: encodeA2aTransferSourceRef({ workspaceId: workspace.id, path: relativePath, actorAgentId: HOST_AGENT }),
    relativePath,
  };
}

function peerOffer() {
  offerNumber += 1;
  const setId = offerNumber.toString(16).padStart(64, "0");
  return {
    v: 1,
    setId,
    manifestUrl: `${origin}/__files__/xfer_${setId}/manifest`,
    manifestSha256: "a".repeat(64),
    fileCount: 2,
    totalBytes: 2048,
  };
}

function notice(conversation: Awaited<ReturnType<typeof hostedConversation>>, offer: unknown): A2aArtifactNotice {
  return {
    grantId: conversation.grantId,
    contextKey: conversation.contextKey,
    taskKey: `${conversation.grantId}:task-1`,
    localSessionKey: conversation.sessionKey,
    atMs: 1,
    artifactId: "message-1:0",
    ...(offer === undefined ? {} : { offer }),
  };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("offering a set out of a conversation", () => {
  it("offers to the one peer on the other end, and tells the sending chat with the person's own names", async () => {
    const conversation = await hostedConversation();
    const transfer = await adapter();
    const made = await transfer.offer({
      contextKey: conversation.contextKey,
      files: [shared("kb/readme.txt", "hello"), shared("kb/deep/notes.md", "# notes")],
      names: ["Read me.txt", "notes.md"],
    });
    if (!made.ok) {
      throw new Error(`refused: ${made.reason}`);
    }
    expect(made.offer).toMatchObject({ v: 1, fileCount: 2, totalBytes: 12 });
    expect(made.offer.manifestUrl).toBe(`${origin}/__files__/xfer_${made.offer.setId}/manifest`);
    const status = transfer.component.status(made.offer.setId);
    expect(status).toMatchObject({ direction: "outbound", state: "offered", filesTotal: 2 });

    await transfer.notices.idle();
    const said = readA2aTransferNotices(conversation.sessionKey);
    expect(said.map((row) => row.data)).toEqual([
      expect.objectContaining({ state: "offered", side: "sender", filesTotal: 2, names: ["Read me.txt", "notes.md"] }),
    ]);
    // A count and a size in the words a model reads. Never a name.
    expect(said[0].text).toContain("2 files");
    expect(said[0].text).not.toContain("Read me");
    expect(said[0].text).not.toContain("notes");
  });

  it("refuses a public link's conversation and a conversation that is gone, and makes no set", async () => {
    const open = await hostedConversation({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID });
    const transfer = await adapter();
    const files = [shared("kb/a.txt", "a")];
    expect(await transfer.offer({ contextKey: open.contextKey, files })).toEqual({ ok: false, reason: "unauthorized" });
    expect(await transfer.offer({ contextKey: "no-such:context", files })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(transfer.component.list({})).toEqual([]);
  });

  it("hands a hosted conversation's next reply stream ONE standard file part per unanswered set", async () => {
    const conversation = await hostedConversation();
    const other = await hostedConversation({ peerKeys: PEERS[1] });
    const transfer = await adapter();
    const made = await transfer.offer({ contextKey: conversation.contextKey, files: [shared("kb/a.txt", "a")] });
    if (!made.ok) {
      throw new Error(`refused: ${made.reason}`);
    }
    const sets = transfer.unansweredOffers(conversation.contextKey);
    expect(sets).toHaveLength(1);
    expect(sets[0].artifactId).toBe(made.offer.setId);
    expect(sets[0].part).toEqual({
      filename: "player-one-transfer-manifest.json",
      mediaType: "application/json",
      url: made.offer.manifestUrl,
      metadata: { "player-one.a2a": { transfer: made.offer } },
    });
    // Asked again, it is offered again: a reconnect and the late pull are handed the same set.
    expect(transfer.unansweredOffers(conversation.contextKey)).toHaveLength(1);
    // Another conversation's stream is handed nothing of this one's.
    expect(transfer.unansweredOffers(other.contextKey)).toEqual([]);

    // THE SDK READS IT AS AN ORDINARY URL PART, and the reader on the far side finds the offer whole.
    const sdk = await loadA2aSdk();
    const part = sdk.Part.fromJSON(sets[0].part);
    expect(part.content).toEqual({ $case: "url", value: made.offer.manifestUrl });
    expect(a2aSdkFileParts([part])).toEqual([
      {
        name: "player-one-transfer-manifest.json",
        mediaType: "application/json",
        uri: made.offer.manifestUrl,
        offer: made.offer,
      },
    ]);

    // A set that has left `offered` is nobody's to offer again.
    await transfer.component.revoke({ purpose: { kind: "a2a-conversation", ref: conversation.contextKey } });
    expect(transfer.unansweredOffers(conversation.contextKey)).toEqual([]);
  });

  it("hands on no set the peer has begun to fetch, although the set is still open", async () => {
    // `offered` IS THE ONE STATE IN WHICH THE PEER HAS NOT ASKED FOR ANYTHING YET (`unansweredOffers`). A revoked
    // set is closed and the component lists it as nothing; a set the peer is FETCHING is still open, so only its
    // state keeps its answered offer off the next reply stream.
    const conversation = await hostedConversation();
    const transfer = await adapter();
    const route = createServer((req, res) => {
      void transfer.component.handleRequest(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => route.listen(0, "127.0.0.1", resolve));
    try {
      const routeOrigin = `http://127.0.0.1:${(route.address() as AddressInfo).port}`;
      // The origin a peer's signature is checked against is the one this route answers on.
      process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = routeOrigin;
      const made = await transfer.offer({ contextKey: conversation.contextKey, files: [shared("kb/a.txt", "a")] });
      if (!made.ok) {
        throw new Error(`refused: ${made.reason}`);
      }
      expect(transfer.unansweredOffers(conversation.contextKey)).toHaveLength(1);

      // The conversation's own peer asks for the first file, signed, as its fetch would.
      const url = `${routeOrigin}/__files__/xfer_${made.offer.setId}/f/0`;
      const headers = await signA2aRequest({
        method: "GET",
        url,
        body: "",
        keyId: PEERS[0].keyId,
        privateKeyPem: PEERS[0].privateKeyPem,
      });
      const response = await fetch(url, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("a");

      // THE CONTROL: the set is open, and fetching.
      expect(
        transfer.component.list({
          purpose: { kind: "a2a-conversation", ref: conversation.contextKey },
          direction: "outbound",
          active: true,
        }),
      ).toMatchObject([{ setId: made.offer.setId, state: "fetching" }]);
      expect(transfer.unansweredOffers(conversation.contextKey)).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => route.close(() => resolve()));
    }
  });

  it("keeps a bounded number of unanswered offers for one conversation", async () => {
    const conversation = await hostedConversation();
    const transfer = await adapter();
    const file = shared("kb/a.txt", "a");
    const setIds: string[] = [];
    for (let index = 0; index <= A2A_TRANSFER_MAX_UNANSWERED_OFFERS_PER_CONVERSATION; index += 1) {
      const made = await transfer.offer({ contextKey: conversation.contextKey, files: [file] });
      if (!made.ok) {
        throw new Error(`refused: ${made.reason}`);
      }
      setIds.push(made.offer.setId);
    }
    const sets = transfer.unansweredOffers(conversation.contextKey);
    expect(sets).toHaveLength(A2A_TRANSFER_MAX_UNANSWERED_OFFERS_PER_CONVERSATION);
    expect(sets.every((set) => setIds.includes(set.artifactId))).toBe(true);
  });

  it("offers an unanswered set again after a restart, from the component's own record", async () => {
    const conversation = await hostedConversation();
    const before = await adapter();
    const made = await before.offer({ contextKey: conversation.contextKey, files: [shared("kb/a.txt", "a")] });
    if (!made.ok) {
      throw new Error(`refused: ${made.reason}`);
    }
    before.stop();
    // A second adapter over the same database is what a restart leaves: nothing of the first one's memory.
    const after = await adapter();
    const sets = after.unansweredOffers(conversation.contextKey);
    expect(sets.map((set) => set.artifactId)).toEqual([made.offer.setId]);
    expect(sets[0].part).toEqual(before.unansweredOffers(conversation.contextKey)[0].part);
    expect(sets[0].part).toMatchObject({ metadata: { "player-one.a2a": { transfer: made.offer } } });
  });
});

describe("taking a set another instance offered", () => {
  it("refuses, in its own right, a public link, a conversation that is another peer's, and makes no row", async () => {
    const conversation = await hostedConversation();
    const open = await hostedConversation({ granteePeerId: A2A_OPEN_GRANTEE_PEER_ID });
    const stranger = await upsertA2aPeer({ publicKey: PEERS[1].publicKey, label: "another paired peer" });
    const transfer = await adapter();
    expect(
      await transfer.accept({
        fromPeerId: A2A_OPEN_GRANTEE_PEER_ID,
        offer: peerOffer(),
        contextKey: open.contextKey,
        sessionKey: open.sessionKey,
      }),
    ).toEqual({ ok: false, reason: "unauthorized" });
    expect(
      await transfer.accept({
        fromPeerId: stranger.peerId,
        offer: peerOffer(),
        contextKey: conversation.contextKey,
        sessionKey: conversation.sessionKey,
      }),
    ).toEqual({ ok: false, reason: "unauthorized" });
    expect(transfer.component.list({})).toEqual([]);
    // The control: the conversation's own peer is taken.
    const taken = await transfer.accept({
      fromPeerId: conversation.peerId,
      offer: peerOffer(),
      contextKey: conversation.contextKey,
      sessionKey: conversation.sessionKey,
    });
    expect(taken.ok).toBe(true);
  });

  it("reads the sending peer off the notice's GRANT, and takes nothing from a notice with no offer or no chat", async () => {
    const conversation = await hostedConversation();
    const calls: unknown[] = [];
    const double = async () => ({
      accept: async (p: unknown) => {
        calls.push(p);
        return { ok: true as const, setId: "x" };
      },
    });
    const offer = { ...peerOffer(), peerId: "somebody-else", fromPeerId: "somebody-else" };
    await acceptA2aOfferedArtifact(notice(conversation, offer), double);
    expect(calls).toEqual([
      {
        fromPeerId: conversation.peerId,
        offer,
        contextKey: conversation.contextKey,
        sessionKey: conversation.sessionKey,
      },
    ]);
    await acceptA2aOfferedArtifact(notice(conversation, undefined), double);
    await acceptA2aOfferedArtifact({ ...notice(conversation, offer), localSessionKey: undefined }, double);
    await acceptA2aOfferedArtifact({ ...notice(conversation, offer), grantId: "no-such-grant" }, double);
    expect(calls).toHaveLength(1);
  });

  it("names the message a NEW set came with BEFORE it accepts, and names none for a wordless one or a repeat", async () => {
    const conversation = await hostedConversation();
    const transfer = await adapter();
    const order: string[] = [];
    const held: unknown[] = [];
    const watching = async () => ({
      accept: async (p: Parameters<A2aInstanceTransferAdapter["accept"]>[0]) => {
        order.push("accept");
        return await transfer.accept(p);
      },
      component: transfer.component,
      notices: {
        ...transfer.notices,
        holdForMessage: (setId: string, message: unknown) => {
          order.push("hold");
          held.push({ setId, message });
        },
      },
    });
    const withWords = peerOffer();
    await acceptA2aOfferedArtifact(
      { ...notice(conversation, withWords), deliveredMessageKey: "a2a:message:g:c:m-1" },
      watching,
    );
    // BEFORE the accept: the component says `offered` from inside it, and the entry must already know to wait.
    expect(order).toEqual(["hold", "accept"]);
    expect(held).toEqual([
      {
        setId: withWords.setId,
        message: { sessionKey: conversation.sessionKey, clientMessageId: "a2a:message:g:c:m-1" },
      },
    ]);

    // Files with no words delivered no turn: the notice names no message and nothing is held.
    await acceptA2aOfferedArtifact(notice(conversation, peerOffer()), watching);
    // A redelivered message offers a set this instance already holds: its entries have been said, nothing waits.
    await acceptA2aOfferedArtifact(
      { ...notice(conversation, withWords), deliveredMessageKey: "a2a:message:g:c:m-1" },
      watching,
    );
    expect(held).toHaveLength(1);
    expect(order).toEqual(["hold", "accept", "accept", "accept"]);
  });

  it("says a refused offer ONCE in the chat it was for, and never speaks over a real set", async () => {
    const conversation = await hostedConversation();
    const transfer = await adapter();
    const refusing = async () => ({
      accept: async () => ({ ok: false as const, reason: "busy" as const }),
      component: transfer.component,
      notices: transfer.notices,
    });
    const refused = peerOffer();
    await acceptA2aOfferedArtifact(notice(conversation, refused), refusing);
    await acceptA2aOfferedArtifact(notice(conversation, refused), refusing);
    await transfer.notices.idle();
    expect(readA2aTransferNotices(conversation.sessionKey).map((row) => row.data)).toEqual([
      expect.objectContaining({
        state: "failed",
        side: "receiver",
        filesTotal: 2,
        bytesTotal: 2048,
        filesDone: 0,
        reason: "busy",
      }),
    ]);

    // A claim nobody can read is a log line and nothing else.
    await acceptA2aOfferedArtifact(notice(conversation, { ...peerOffer(), fileCount: "many" }), refusing);
    // A conversation that may carry no files is told nothing about them.
    await acceptA2aOfferedArtifact(notice(conversation, peerOffer()), async () => ({
      ...(await refusing()),
      accept: async () => ({ ok: false as const, reason: "unauthorized" as const }),
    }));
    // A set this instance really holds says its own news: a refusal of a REPEAT is not spoken over it.
    const held = peerOffer();
    expect((await transfer.accept({ ...conversation, fromPeerId: conversation.peerId, offer: held })).ok).toBe(true);
    await acceptA2aOfferedArtifact(notice(conversation, held), refusing);
    await transfer.notices.idle();
    expect(readA2aTransferNotices(conversation.sessionKey).filter((row) => row.state === "failed")).toHaveLength(1);
  });

  it("is the ONE observer, registered when the component is installed and gone when it is reset", async () => {
    const conversation = await hostedConversation();
    installA2aInstanceTransfer();
    const installed = await getA2aInstanceTransfer();
    if (!installed) {
      throw new Error("the adapter did not boot");
    }
    const offer = peerOffer();
    notifyA2aArtifact(notice(conversation, offer));
    // PARKED, not cancelled: the production queue's waking door is a gateway's, and a parked set
    // has no job running, so nothing outlives the database.
    await until(() => (installed.component.status(offer.setId)?.retryAt ?? null) !== null, "the accepted set to park");
    expect(installed.component.status(offer.setId)).toMatchObject({
      direction: "inbound",
      purpose: { kind: "a2a-conversation", ref: conversation.contextKey },
    });
    await installed.notices.idle();
    await resetA2aInstanceTransferForTests();
    const fresh = await adapter();
    const second = peerOffer();
    notifyA2aArtifact(notice(conversation, second));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fresh.component.status(second.setId)).toBeNull();
  });
});
