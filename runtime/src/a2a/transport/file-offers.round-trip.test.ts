/**
 * A file set's offer crossing the real wire, both ways, to the one observer.
 *
 * The real route, the real paired handler, the real SDK client and the real
 * signature between them, in one process (`reply-stream.round-trip.test.ts`'s
 * ground). The ingress and the reply watcher are scripted, because what is
 * under test is what the PROTOCOL carries: an importer's message takes its
 * offer to the host as a part, a hosted agent's reply takes its offer to the
 * importer as an artifact frame, and both arrive at `notifyA2aArtifact` with
 * the offer untouched and the conversation named by this instance's own row.
 *
 * What takes the offer from there is `files/transfer-offers.test.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_OUTGOING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import {
  A2A_TEST_HOST_AGENT,
  a2aTestEnvelope,
  startA2aRouteHarness,
  type A2aRouteHarness,
} from "../a2a-route.test-helpers.js";
import { type A2aTestKeys } from "../a2a.test-helpers.js";
import type { A2aIngressOutcome } from "../conversation/ingress.js";
import {
  clearA2aConversationObservers,
  registerA2aConversationObserver,
  type A2aArtifactNotice,
} from "../conversation/native-state.js";
import { absorbA2aInboundEvent } from "../conversation/reconcile.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { configureA2aProtocolRoute } from "../http/protocol-route.js";
import { findA2aContext, openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { a2aTransferOfferPartJson } from "../wire/transfer-offer.js";
import { createA2aSdkTransport, forgetA2aPeerCard } from "./client.js";
import type { A2aOfferedFiles, A2aOfferedFileSet } from "./reply-stream.js";
import type { A2aInboundEvent, A2aTransport } from "./types.js";

let harness: A2aRouteHarness;
let transport: A2aTransport;
let clientKeys: A2aTestKeys;
let outgoingGrantId: string;
let delivered: Array<{ text: string }>;
let artifacts: A2aArtifactNotice[];

const PEER_CONTEXT = "ctx-file-offers";
const LOCAL_SESSION = `agent:${A2A_TEST_HOST_AGENT}:a2a:hosted-files`;

const OFFER = {
  v: 1,
  setId: "c".repeat(64),
  manifestUrl: `https://importer.example/__files__/xfer_${"c".repeat(64)}/manifest`,
  manifestSha256: "d".repeat(64),
  fileCount: 3,
  totalBytes: 5 * 1024 * 1024,
  // A member this build does not know rides along untouched: nothing on the way reads the offer.
  somethingNewer: { kept: true },
};

const SET: A2aOfferedFileSet = { artifactId: OFFER.setId, name: "files", part: a2aTransferOfferPartJson(OFFER) };

const REPLY = (entryId: string, text: string): A2aConversationOutput => ({
  kind: "reply",
  reply: { entryId, parts: [{ kind: "text", text }] },
});
const SETTLED: A2aConversationOutput = { kind: "settled", reason: "turn_settled", rowsRead: 1 };

function configureWith(params: {
  outputs: readonly A2aConversationOutput[];
  offeredFiles?: (conversation: unknown, reply?: { entryId: string }) => A2aOfferedFiles;
  ingress?: A2aIngressOutcome["state"];
}): void {
  configureA2aProtocolRoute({
    admitContext: async ({ call, peerContextId }) =>
      await openA2aContext({
        grantId: call.grantId,
        role: "server",
        peerContextId,
        localSessionKey: LOCAL_SESSION,
        localAgentId: call.localAgentId,
        returnRoute: { delivery: { deliver: false } },
      }),
    receiveMessage: async (message): Promise<A2aIngressOutcome> => {
      delivered.push({ text: message.event.kind === "message" ? message.event.text : "" });
      return {
        state: params.ingress ?? { status: "delivered", deliveryId: "d-1" },
        correlation: {
          kind: "return_input",
          grantId: message.grantId,
          peerContextId: message.event.peerContextId,
          messageId: message.event.peerMessageId,
        },
        correlationKey: "k-1",
        contextKey: `${message.grantId}:${message.event.peerContextId}`,
        author: { kind: "agent", displayName: "peer" },
      };
    },
    watchReplies: async function* watch() {
      for (const output of params.outputs) {
        yield output;
      }
    },
    markLeaf: () => "entry-mark",
    ...(params.offeredFiles ? { offeredFiles: params.offeredFiles } : {}),
  });
}

async function streamAndCollect(text: string, files?: Array<{ offer: typeof OFFER }>) {
  const events: A2aInboundEvent[] = [];
  const result = await transport.stream(
    {
      correlation: {
        kind: "initiating_request",
        grantId: outgoingGrantId,
        peerContextId: PEER_CONTEXT,
        messageId: `m-${text.length}-${files?.length ?? 0}`,
      },
      text,
      author: { kind: "human", displayName: "Ada" },
      ...(files ? { files } : {}),
    },
    (event) => events.push(event),
  );
  return { events, result };
}

beforeEach(async () => {
  harness = await startA2aRouteHarness();
  clientKeys = harness.peerKeys;
  delivered = [];
  artifacts = [];
  const outgoing = await createA2aGrant({
    direction: A2A_OUTGOING_GRANT_DIRECTION,
    granteePeerId: harness.peerId,
    publicationId: harness.publicationId,
    state: "active",
  });
  outgoingGrantId = outgoing.grantId;
  await upsertA2aPublishedAgent({
    hostPeerId: harness.selfPeerId,
    hostAgentId: A2A_TEST_HOST_AGENT,
    cardUrl: harness.agentUrl(),
  });
  forgetA2aPeerCard();
  transport = createA2aSdkTransport({
    loadIdentity: () => ({
      ok: true,
      identity: {
        keyId: clientKeys.keyId,
        publicKey: clientKeys.publicKey,
        publicKeyPem: "",
        privateKeyPem: clientKeys.privateKeyPem,
        createdAtMs: 0,
      },
    }),
  });
  registerA2aConversationObserver({ id: "file-offers-test", onArtifact: (notice) => void artifacts.push(notice) });
});

afterEach(async () => {
  clearA2aConversationObservers();
  configureA2aProtocolRoute({});
  forgetA2aPeerCard();
  await harness?.dispose();
});

describe("a hosted agent's files, on the stream that carries its answer", () => {
  it("offers a set as an artifact frame BEFORE the reply, once per stream, with the offer untouched", async () => {
    configureWith({
      outputs: [REPLY("e-1", "Here they are."), REPLY("e-2", "And a note."), SETTLED],
      offeredFiles: () => ({ sets: [SET] }),
    });
    const { events, result } = await streamAndCollect("send me the files");
    expect(result).toMatchObject({ status: "accepted", taskState: "completed" });
    const kinds = events.map((event) => (event.kind === "message" ? `message:${event.text}` : event.kind));
    expect(kinds.filter((kind) => kind === "task_artifact")).toHaveLength(1);
    expect(kinds.indexOf("task_artifact")).toBeLessThan(kinds.indexOf("message:Here they are."));
    const artifact = events.find((event) => event.kind === "task_artifact");
    expect(artifact).toMatchObject({ artifactId: OFFER.setId, uri: OFFER.manifestUrl, mediaType: "application/json" });
    expect((artifact as { offer?: unknown }).offer).toEqual(OFFER);
  });

  it("offers before the terminal frame when the turn said nothing", async () => {
    configureWith({ outputs: [SETTLED], offeredFiles: () => ({ sets: [SET] }) });
    const { events } = await streamAndCollect("files only please");
    const artifactAt = events.findIndex((event) => event.kind === "task_artifact");
    const completedAt = events.findIndex((event) => event.kind === "task_status" && event.state === "completed");
    expect(artifactAt).toBeGreaterThan(-1);
    expect(artifactAt).toBeLessThan(completedAt);
  });

  it("sends the reply AS THE SOURCE SAYS IT MAY CROSS, for that row alone, and the agent's own words otherwise", async () => {
    configureWith({
      outputs: [
        REPLY("e-1", "See workspace://ws-1/kb/report.pdf for it."),
        REPLY("e-2", "Nothing local here."),
        SETTLED,
      ],
      offeredFiles: (_conversation, reply) => ({
        sets: [SET],
        ...(reply?.entryId === "e-1" ? { crossing: [{ kind: "text" as const, text: "See report.pdf for it." }] } : {}),
      }),
    });
    const { events } = await streamAndCollect("where is it?");
    expect(
      events.filter((event) => event.kind === "message").map((event) => (event.kind === "message" ? event.text : "")),
    ).toEqual(["See report.pdf for it.", "Nothing local here."]);
  });

  it("carries no file when the route was given no source, which is every route but the paired one", async () => {
    configureWith({ outputs: [REPLY("e-1", "No files here."), SETTLED] });
    const { events } = await streamAndCollect("anything?");
    expect(events.some((event) => event.kind === "task_artifact")).toBe(false);
    expect(events.some((event) => event.kind === "message")).toBe(true);
  });

  it("never loses the answer to a source that throws", async () => {
    configureWith({
      outputs: [REPLY("e-1", "The answer."), SETTLED],
      offeredFiles: () => {
        throw new Error("the transfer component is not up");
      },
    });
    const { events, result } = await streamAndCollect("and the files?");
    expect(result).toMatchObject({ status: "accepted", taskState: "completed" });
    expect(events.some((event) => event.kind === "message" && event.text === "The answer.")).toBe(true);
  });

  it("never lets a local link cross raw, when the source threw or left the row alone", async () => {
    configureWith({
      outputs: [
        REPLY("e-1", "See workspace://ws-1/kb/report.pdf for it."),
        REPLY("e-2", "And [the notes](workspace://ws-1/kb/notes.md)."),
        SETTLED,
      ],
      offeredFiles: (_conversation, reply) => {
        if (reply?.entryId === "e-1") {
          throw new Error("the transfer component is not up");
        }
        return { sets: [] };
      },
    });
    const { events } = await streamAndCollect("where are they?");
    expect(
      events.filter((event) => event.kind === "message").map((event) => (event.kind === "message" ? event.text : "")),
    ).toEqual(["See report.pdf (not sent) for it.", "And the notes (notes.md, not sent)."]);
  });

  it("names neither the offers source nor the observer in the open handler, and both in the paired one", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const open = fs.readFileSync(path.join(here, "../open/request-handler.ts"), "utf8");
    const paired = fs.readFileSync(path.join(here, "server-handler.ts"), "utf8");
    for (const name of ["offeredFiles", "notifyA2aArtifact"]) {
      // The control first: a name that was renamed would make the absence below mean nothing.
      expect(paired.includes(name), `server-handler.ts names ${name}`).toBe(true);
      expect(open.includes(name), `open/request-handler.ts names ${name}`).toBe(false);
    }
  });
});

describe("an importer's files, on the message that carries them", () => {
  it("hands the offer to the observers under the AUTHENTICATED grant, after the ingress took the message", async () => {
    configureWith({ outputs: [SETTLED] });
    await streamAndCollect("please read these", [{ offer: OFFER }]);
    const hosted = findA2aContext({ grantId: harness.grantId, peerContextId: PEER_CONTEXT });
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toMatchObject({
      grantId: harness.grantId,
      contextKey: hosted?.contextKey,
      localSessionKey: LOCAL_SESSION,
    });
    expect(artifacts[0].offer).toEqual(OFFER);
    // THE MESSAGE WAS DELIVERED AT ONCE, AND IT IS THE PEER'S OWN TEXT, UNCHANGED: nothing of ours is written
    // inside somebody else's words. That files are following is the set's own entry, once the offer is taken.
    expect(delivered).toEqual([{ text: "please read these" }]);
    // AND THE OBSERVER IS TOLD WHICH DELIVERED TURN THE FILES CAME WITH, by the ingress's own key for it, so the
    // set's entries can land beneath that message's row.
    expect(artifacts[0].deliveredMessageKey).toBe("k-1");
  });

  it("delivers NO turn for files with no words, and still hands the offer on under a task the peer can ask after", async () => {
    configureWith({ outputs: [SETTLED] });
    const { result } = await streamAndCollect("", [{ offer: OFFER }]);
    expect(result).toMatchObject({ status: "accepted", taskState: "completed" });
    // No words are invented for a peer, and an empty user turn is a blank bubble with nothing to answer.
    expect(delivered).toEqual([]);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].offer).toEqual(OFFER);
    // No turn was delivered, so no message is named and nothing will wait for one.
    expect(artifacts[0]).not.toHaveProperty("deliveredMessageKey");
    expect(findA2aContext({ grantId: harness.grantId, peerContextId: PEER_CONTEXT })).not.toBeNull();
  });

  it("offers nothing on for a message the ingress refused", async () => {
    configureWith({ outputs: [SETTLED], ingress: { status: "refused", reason: "message_too_large" } });
    const { result } = await streamAndCollect("please read these", [{ offer: OFFER }]);
    // The refusal reaches a streaming client as a failed stream; what matters here is what the HOST did.
    expect(result.status).not.toBe("accepted");
    expect(delivered).toHaveLength(1);
    expect(artifacts).toEqual([]);
  });

  it("accepts an older peer's message carrying the per-file part, and ignores the part", async () => {
    // THE PART THIS BUILD NO LONGER SENDS, exactly as the first implementation
    // wrote it: a url part with `{ file: { cv, length, sha256 } }` under Player One's
    // key. Sent through the real route with the real signature, because the
    // client transport cannot shape it any more.
    configureWith({ outputs: [SETTLED] });
    const reply = await harness.post({
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "SendMessage",
        params: {
          message: {
            messageId: "m-older-peer",
            contextId: PEER_CONTEXT,
            role: "ROLE_USER",
            parts: [
              { text: "here is the report" },
              {
                filename: "q3.csv",
                mediaType: "text/csv",
                url: "https://older.example/__files__/a2a_abc/q3.csv",
                metadata: { "player-one.a2a": { file: { cv: 1, length: 4096, sha256: "b".repeat(64) } } },
              },
            ],
            metadata: a2aTestEnvelope(),
          },
        },
      }),
    });
    const answer = JSON.parse(reply.body) as { result?: unknown; error?: unknown };
    // ACCEPTED, not refused: the words are the message, delivered as the peer wrote them.
    expect(reply.status).toBe(200);
    expect(answer.error).toBeUndefined();
    expect(answer.result).toBeDefined();
    expect(delivered).toEqual([{ text: "here is the report" }]);
    // AND THE PART IS IGNORED: it is no set's offer, so nobody is told a file is coming.
    expect(artifacts).toEqual([]);
    expect(findA2aContext({ grantId: harness.grantId, peerContextId: PEER_CONTEXT })).not.toBeNull();
  });

  it("says nothing extra, and notifies nobody, for a message with no files", async () => {
    configureWith({ outputs: [SETTLED] });
    await streamAndCollect("just words");
    expect(delivered).toEqual([{ text: "just words" }]);
    expect(artifacts).toEqual([]);
  });
});

describe("a reply that arrives late", () => {
  it("hands an artifact frame to the same observers, under this instance's own conversation row", async () => {
    const context = await openA2aContext({
      grantId: outgoingGrantId,
      role: "client",
      peerContextId: "ctx-late",
      localSessionKey: "agent:remote-agent:a2a:late",
      localAgentId: "remote-agent",
      returnRoute: { delivery: { deliver: false } },
    });
    await absorbA2aInboundEvent({
      event: {
        kind: "task_artifact",
        peerTaskId: "task-late",
        // A frame's own context id is the peer's word and is never the key.
        peerContextId: "somebody-elses-context",
        artifactId: OFFER.setId,
        offer: OFFER,
      },
      context,
      grantId: outgoingGrantId,
      publishedAgentName: "Remote",
      receive: async () => {
        throw new Error("an artifact is not a message");
      },
      now: () => 7,
    });
    expect(artifacts).toEqual([
      {
        grantId: outgoingGrantId,
        contextKey: context.contextKey,
        taskKey: expect.stringContaining("task-late"),
        localSessionKey: "agent:remote-agent:a2a:late",
        atMs: 7,
        artifactId: OFFER.setId,
        offer: OFFER,
      },
    ]);
  });
});
