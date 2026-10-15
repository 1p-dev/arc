/**
 * The assembled adapter, against the REAL instance transfer component.
 *
 * Nothing between this test and the component is a double: the ports are the
 * production ports, the database is the instance's own, and "the other
 * instance" is a loopback listener reached through the production signed fetch
 * under the two-instance test switch. That listener answers every manifest
 * request `busy`, which the component reads as retryable, so an accepted set
 * PARKS as open: exactly the state the cap counts and the timer exists for.
 *
 * What this cannot show is a set that completes. That is the two-instance
 * journey, which needs a second real instance to serve a real manifest.
 */

import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { dispatchInstanceTransfer } from "../../instance-transfer/index.js";
import { getPlayerOneDb, resolvePlayerOneDbPath } from "../../player-one-db/database.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aLocalChat } from "../conversation/local-chat.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { resolveA2aIdentityPath } from "../identity.js";
import { signA2aRequest } from "../request-auth.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { getSelfA2aPeer, upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import {
  A2A_TRANSFER_MAX_OPEN_INBOUND_SETS_PER_PEER,
  A2A_TRANSFER_TOUCH_INTERVAL_MS,
  createA2aInstanceTransferAdapter,
  getA2aInstanceTransfer,
  installA2aInstanceTransfer,
  resetA2aInstanceTransferForTests,
  type A2aInstanceTransferAdapter,
} from "./instance-transfer-adapter.js";
import { createA2aTransferNoticeQueue } from "./transfer-notice.js";
import { readA2aTransferNotices } from "./transfer-notice.test-helpers.js";

const HOST_AGENT = "transfer-adapter-host";
const PEERS = [createA2aTestKeys(), createA2aTestKeys()];
const ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_PUBLIC_URL",
  A2A_TWO_INSTANCE_TEST_ENV,
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
] as const;

let env: A2aTestEnvironment;
let peerServer: Server;
let origin: string;
let manifestRequests: string[];
let adapters: A2aInstanceTransferAdapter[];
let offerNumber = 0;
let chatNumber = 0;
const previousEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-transfer-adapter-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: HOST_AGENT }]);
  getPlayerOneDb();
  manifestRequests = [];
  adapters = [];
  peerServer = createServer((req, res) => {
    manifestRequests.push(req.url ?? "");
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
  vi.useRealTimers();
  for (const adapter of adapters) {
    adapter.stop();
    // `cancel` waits for the set's background job, so nothing outlives the database.
    for (const set of adapter.component.list({ active: true })) {
      await adapter.component.cancel(set.setId);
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
  const made = createA2aInstanceTransferAdapter({
    localPeerId: await selfPeerId(),
    // A cancelled set is terminal news, and the waking door behind it is a
    // running gateway's queue. There is none here, so it says so and the notice
    // is appended passively, which is the production fallback.
    notices: createA2aTransferNoticeQueue({
      deliver: async () => {
        throw new Error("no gateway in a unit test");
      },
    }),
  });
  adapters.push(made);
  return made;
}

/** A conversation this instance hosts for one paired peer, whose return address is the loopback listener. */
async function hostedConversation(peerKeys = PEERS[0]) {
  chatNumber += 1;
  const peer = await upsertA2aPeer({ publicKey: peerKeys.publicKey, label: `importer ${chatNumber}` });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: await selfPeerId(), hostAgentId: HOST_AGENT });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    returnOrigin: origin,
  });
  const sessionKey = `agent:${HOST_AGENT}:a2a:adapter-${chatNumber}`;
  await ensureA2aLocalChat({ sessionKey, agentId: HOST_AGENT });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: `their-context-${chatNumber}`,
    localSessionKey: sessionKey,
    localAgentId: HOST_AGENT,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
  return { fromPeerId: peer.peerId, contextKey: context.contextKey, sessionKey };
}

function offer() {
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

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("the assembled adapter", () => {
  it("reaches the right peer through a port built before the component existed, and asks whose set it is once", async () => {
    const made = await adapter();
    const status = vi.spyOn(made.component, "status");
    const chat = await hostedConversation();
    const offered = offer();

    expect(await made.accept({ ...chat, offer: offered })).toEqual({ ok: true, setId: offered.setId });
    // The manifest request LEFT: `signedFetch` found the set's conversation through the late-bound `purposeOf`.
    await until(() => manifestRequests.length > 0, "the manifest request");
    expect(manifestRequests[0]).toBe(`/__files__/xfer_${offered.setId}/manifest`);

    const asked = () => status.mock.calls.filter(([setId]) => setId === offered.setId).length;
    const before = asked();
    for (let time = 0; time < 5; time += 1) {
      expect(made.purposeOf(offered.setId)).toEqual({ kind: "a2a-conversation", ref: chat.contextKey });
    }
    expect(asked()).toBe(before);
    expect(made.purposeOf("f".repeat(64))).toBeNull();

    // And the chat heard about it through the assembled `onEvent`, in the real transcript.
    await made.notices.idle();
    expect(readA2aTransferNotices(chat.sessionKey).map((notice) => notice.state)).toContain("offered");
  });

  it("holds one peer to eight open sets, exactly, across a restart and two offers at once", async () => {
    const made = await adapter();
    const chat = await hostedConversation();
    const first = offer();
    expect(await made.accept({ ...chat, offer: first })).toEqual({ ok: true, setId: first.setId });
    for (let set = 2; set < A2A_TRANSFER_MAX_OPEN_INBOUND_SETS_PER_PEER; set += 1) {
      expect((await made.accept({ ...chat, offer: offer() })).ok).toBe(true);
    }

    // TWO AT ONCE, with room for one, WHILE ANOTHER WRITER HOLDS THE DATABASE.
    // With the write lock free the component's insert runs inside `accept`'s
    // synchronous prefix and the two cannot race; held, both inserts are
    // deferred, and only taking accepts one at a time keeps the second from
    // counting before the first has landed.
    const otherWriter = new DatabaseSync(resolvePlayerOneDbPath());
    otherWriter.exec("BEGIN IMMEDIATE");
    const pending = Promise.all([made.accept({ ...chat, offer: offer() }), made.accept({ ...chat, offer: offer() })]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    otherWriter.exec("ROLLBACK");
    otherWriter.close();
    const together = await pending;
    expect(together.map((result) => (result.ok ? "accepted" : result.reason)).toSorted()).toEqual(["accepted", "busy"]);

    expect(await made.accept({ ...chat, offer: offer() })).toEqual({ ok: false, reason: "busy" });
    // A repeat of an offer already accepted is the same set, not a ninth.
    expect(await made.accept({ ...chat, offer: first })).toEqual({ ok: true, setId: first.setId });
    // Another peer has its own eight.
    const other = await hostedConversation(PEERS[1]);
    expect((await made.accept({ ...other, offer: offer() })).ok).toBe(true);

    // AFTER A RESTART the count comes from the component's rows, not from memory.
    const restarted = await adapter();
    expect(await restarted.accept({ ...chat, offer: offer() })).toEqual({ ok: false, reason: "busy" });

    // A set that ends makes room.
    await made.component.cancel(first.setId);
    expect((await restarted.accept({ ...chat, offer: offer() })).ok).toBe(true);
  });

  it("refuses an offer with no set id before anything is counted or stored", async () => {
    const made = await adapter();
    const chat = await hostedConversation();
    expect(await made.accept({ ...chat, offer: { v: 1 } })).toEqual({ ok: false, reason: "invalid_offer" });
    expect(await made.accept({ ...chat, offer: null })).toEqual({ ok: false, reason: "invalid_offer" });
    expect(made.component.list()).toEqual([]);
  });

  it("accepts a loopback http offer ONLY under the two-instance test switch", async () => {
    const chat = await hostedConversation();
    delete process.env[A2A_TWO_INSTANCE_TEST_ENV];
    const production = await adapter();
    expect(await production.accept({ ...chat, offer: offer() })).toEqual({ ok: false, reason: "invalid_offer" });
    expect(production.component.list()).toEqual([]);
  });

  it("touches about once a minute while something is active, and stops when nothing is", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const made = await adapter();
    const touch = vi.spyOn(made.component, "touch");

    made.start();
    expect(touch).toHaveBeenCalledTimes(1);
    expect(made.timerArmed()).toBe(true);
    // Nothing is active: the first tick touches once more and the timer stops.
    vi.advanceTimersByTime(A2A_TRANSFER_TOUCH_INTERVAL_MS);
    expect(touch).toHaveBeenCalledTimes(2);
    expect(made.timerArmed()).toBe(false);
    vi.advanceTimersByTime(5 * A2A_TRANSFER_TOUCH_INTERVAL_MS);
    expect(touch).toHaveBeenCalledTimes(2);

    // An EVENT arms it again, and it keeps going while the set is open.
    const chat = await hostedConversation();
    const offered = offer();
    expect((await made.accept({ ...chat, offer: offered })).ok).toBe(true);
    expect(made.timerArmed()).toBe(true);
    await until(() => manifestRequests.length > 0, "the manifest request");
    vi.advanceTimersByTime(3 * A2A_TRANSFER_TOUCH_INTERVAL_MS);
    expect(touch).toHaveBeenCalledTimes(5);
    expect(made.timerArmed()).toBe(true);

    // The set ends: one more tick, which finds nothing active.
    await made.component.cancel(offered.setId);
    vi.advanceTimersByTime(A2A_TRANSFER_TOUCH_INTERVAL_MS);
    expect(made.timerArmed()).toBe(false);
  });
});

describe("boot", () => {
  let route: Server;
  let routeOrigin: string;

  beforeEach(async () => {
    route = createServer((req, res) => {
      void dispatchInstanceTransfer(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((resolve) => route.listen(0, "127.0.0.1", resolve));
    routeOrigin = `http://127.0.0.1:${(route.address() as AddressInfo).port}`;
    // The origin a peer's signature is checked against is the one this route answers on.
    process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = routeOrigin;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => route.close(() => resolve()));
  });

  async function manifestOf(setId: string, signer?: (typeof PEERS)[number]) {
    const url = `${routeOrigin}/__files__/xfer_${setId}/manifest`;
    const headers = signer
      ? await signA2aRequest({ method: "GET", url, body: "", keyId: signer.keyId, privateKeyPem: signer.privateKeyPem })
      : {};
    const response = await fetch(url, { headers });
    return { status: response.status, body: await response.text() };
  }

  it("returns at once, builds the component only after this instance has an identity, and registers once", async () => {
    expect(getSelfA2aPeer()).toBeNull();
    expect((await manifestOf("1".repeat(64))).status).toBe(503);

    // Synchronous and void: the gateway's start waits for nothing here.
    expect(installA2aInstanceTransfer()).toBeUndefined();
    const booted = await getA2aInstanceTransfer();
    if (!booted) {
      throw new Error("the adapter did not boot");
    }
    adapters.push(booted);

    const self = getSelfA2aPeer();
    expect(self).not.toBeNull();
    // The identity was there AT CONSTRUCTION: the component knows its own peer id.
    const chat = await hostedConversation();
    expect(
      await booted.component.offer({
        toPeerId: self?.peerId ?? "",
        purpose: { kind: "a2a-conversation", ref: chat.contextKey },
        files: [{ sourceRef: "never opened", relativePath: "a.txt" }],
      }),
    ).toEqual({ ok: false, reason: "self_transfer" });
    // And the adapter never lets this instance's own id reach the component as a sender: it is
    // not the peer on the other end of any conversation.
    expect(await booted.accept({ ...chat, fromPeerId: self?.peerId ?? "", offer: offer() })).toEqual({
      ok: false,
      reason: "unauthorized",
    });
    expect(booted.timerArmed()).toBe(true);

    // THE ROUTE IS LIVE FROM HERE, and each caller gets ITS refusal, never the empty slot's 503.
    // A stranger, and a signer nobody paired with: not authenticated.
    const unsigned = await manifestOf("1".repeat(64));
    const unpaired = await manifestOf("1".repeat(64), PEERS[1]);
    expect([unsigned.status, unpaired.status]).toEqual([401, 401]);
    // A PAIRED peer asking for a set nobody offered: authenticated, and told only that there is no such set.
    const paired = await manifestOf("1".repeat(64), PEERS[0]);
    expect(paired.status).not.toBe(503);
    expect(paired.status).not.toBe(401);
    expect(JSON.parse(paired.body)).toEqual({ error: "unknown_set" });

    // AN IN-PROCESS GATEWAY RESTART: the same adapter, and no second registration to throw.
    expect(() => installA2aInstanceTransfer()).not.toThrow();
    expect(await getA2aInstanceTransfer()).toBe(booted);
  });

  it("fails closed when this instance has no identity, and boots on the next call once it has one", async () => {
    const identityPath = resolveA2aIdentityPath();
    fs.mkdirSync(path.dirname(identityPath), { recursive: true });
    fs.writeFileSync(identityPath, "not an identity");

    expect(await getA2aInstanceTransfer()).toBeNull();
    expect((await manifestOf("1".repeat(64))).status).toBe(503);

    // A person repairs it. Nothing restarts: the failed boot was forgotten.
    fs.rmSync(identityPath);
    const booted = await getA2aInstanceTransfer();
    expect(booted).not.toBeNull();
    if (booted) {
      adapters.push(booted);
    }
    expect((await manifestOf("1".repeat(64))).status).toBe(401);
  });
});
