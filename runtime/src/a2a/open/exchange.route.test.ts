/**
 * The open exchange over the REAL route and the REAL store.
 *
 * This file calls `configureA2aOpenRoute` itself, as the gateway does where it
 * registers the route, and resets it after every case. So what runs here is
 * the route a stranger reaches: the admission by token hash, the strip, the
 * SDK's own JSON-RPC framing, this route's request handler, the real ingress,
 * the real reply stream and every store writer.
 *
 * DOUBLED: the durable session-input queue and the transcript watcher, the two
 * edges of the process, exactly as in `request-handler.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECTIONS_LIST_ID, listContacts } from "../../flowdown/runtime/contacts.js";
import { buildVisitorRemoteAuthor } from "../../sessions/remote-author.js";
import { A2A_CONTENT_VERSION } from "../files/content-contract.js";
import { A2A_OPEN_SSE_KEEP_ALIVE, a2aOpenHttpHandler, resetA2aOpenRouteForTests } from "../http/open-route.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { db } from "../store/rows.js";
import { writePlayerOneWireEnvelope } from "../wire/envelope.js";
import {
  openTheLink,
  startOpenTestHarness,
  testAgentShareRow,
  type OpenedLink,
  type OpenTestHarness,
} from "./open.test-helpers.js";
import { A2A_OPEN_UNKNOWN_MESSAGE } from "./request-handler.js";
import {
  call,
  captureResponse,
  fieldOf,
  lightOpenRouteForTest,
  request,
  type LitOpenRoute,
} from "./route.test-helpers.js";
import { createPendingA2aOpenPublication } from "./store.js";
import { A2A_OPEN_DEFAULT_CAPS, A2A_OPEN_GRANTEE_PEER_ID, A2A_OPEN_ROUTE_PREFIX } from "./types.js";
import { mintA2aOpenTaskId, storedA2aOpenVisitorId } from "./visitor-ids.js";

let harness: OpenTestHarness;
let link: OpenedLink;
let lit: LitOpenRoute;

/** A well-formed lower-case SHA-256, which is all the receipt reader asks of one. */
const CONTENT_TEST_SHA256 = "ab".repeat(32);

const urlOf = (token: string): string => `${A2A_OPEN_ROUTE_PREFIX}/${token}`;

type Rpc = { status: number; headers: Record<string, unknown>; body: string };

async function rpc(method: string, params: unknown, token = link.token): Promise<Rpc> {
  const answer = await call({
    method: "POST",
    url: urlOf(token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
  return { status: answer.status, headers: answer.headers, body: answer.body };
}

const message = (
  fields: Record<string, unknown> = {},
  configuration: Record<string, unknown> = { returnImmediately: true },
) => ({
  message: {
    messageId: `m-${Math.random().toString(36).slice(2)}`,
    role: "ROLE_USER",
    parts: [{ text: "do you ship to Spain?" }],
    ...fields,
  },
  // By default these cases are about the TASK a send opens, so the send does
  // not wait for the agent's answer inside the request. The blocking cases say so.
  configuration,
});

/** The task out of a `SendMessage` answer, whichever of the two shapes the binding used. */
function taskOf(answer: Rpc): { id: string; contextId: string } {
  const parsed = JSON.parse(answer.body) as { result?: { task?: unknown } & Record<string, unknown>; error?: unknown };
  if (!parsed.result) {
    throw new Error(`expected a task and got ${answer.body}`);
  }
  return (parsed.result.task ?? parsed.result) as { id: string; contextId: string };
}

/** Each `data:` payload of an SSE body, parsed. */
function sseEvents(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice("data:".length).trim()) as Record<string, unknown>);
}

const everythingStored = (): string =>
  JSON.stringify({
    contexts: db().prepare("SELECT * FROM a2a_contexts").all(),
    tasks: db().prepare("SELECT * FROM a2a_tasks").all(),
  });

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-open-exchange-" });
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "https://acme.example";
  link = await openTheLink(harness);
  lit = lightOpenRouteForTest();
});

afterEach(() => {
  resetA2aOpenRouteForTests();
  delete process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL;
  harness.dispose();
});

describe("a stranger's complete Player One envelope changes nothing", () => {
  it("gains no author, no chain, no receipt and no file transfer, over the real route and store", async () => {
    const transfersBefore = (db().prepare("SELECT COUNT(*) AS n FROM a2a_file_transfers").get() as { n: number }).n;

    // BUILT BY THE PRODUCTION WRITER, so it is the envelope a paired peer would
    // really send and not this test's idea of one: the owner as author, a chain
    // at a hop the stranger chose, and a receipt for a file.
    const envelope = writePlayerOneWireEnvelope({
      author: { kind: "human", displayName: "The Owner" },
      chain: { id: "chain-the-stranger-chose", hop: 1 },
      receipt: {
        contentGrantId: "share-the-stranger-named",
        sha256: CONTENT_TEST_SHA256,
        verified: true,
        contentVersion: A2A_CONTENT_VERSION,
      },
    });
    const answer = await rpc("SendMessage", {
      ...message({
        metadata: envelope,
        parts: [
          { text: "do you ship to Spain?" },
          { url: "https://evil.example/payload.bin", filename: "payload.bin", mediaType: "application/octet-stream" },
        ],
      }),
      // The request's OWN bag as well, which the strip also empties.
      metadata: envelope,
    });

    // An ordinary accepted message, and nothing else happened.
    expect(answer.status).toBe(200);
    const task = taskOf(answer);
    expect(task.contextId).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(lit.delivered).toHaveLength(1);
    const input = lit.delivered[0]?.input;
    const provenance = input?.kind === "user" ? input.inputProvenance : undefined;
    // The contact is the server's as well: the one filed under the conversation
    // id this instance issued, and the stranger's name is not on it.
    const address = `${harness.publicationId}/${storedA2aOpenVisitorId(task.contextId)}`;
    const contact = listContacts({ listId: CONNECTIONS_LIST_ID }).find((row) => row.channels[0]?.address === address);
    expect(contact).toBeDefined();
    expect(JSON.stringify(contact)).not.toContain("The Owner");
    expect(provenance?.remoteAuthor).toEqual({
      ...buildVisitorRemoteAuthor({ peerId: A2A_OPEN_GRANTEE_PEER_ID }),
      contactId: contact?.id,
    });
    const queued = JSON.stringify(lit.delivered[0]);
    expect(queued).not.toContain("The Owner");
    expect(queued).not.toContain("chain-the-stranger-chose");
    expect(queued).not.toContain("share-the-stranger-named");

    // NO RECEIPT PROCESSED AND NO TRANSFER ROW WRITTEN.
    expect((db().prepare("SELECT COUNT(*) AS n FROM a2a_file_transfers").get() as { n: number }).n).toBe(
      transfersBefore,
    );
    // And the conversation's chain is the server's, not the stranger's.
    expect(everythingStored()).not.toContain("chain-the-stranger-chose");
  });
});

describe("a link opened in one step answers, and so does one finished from a leftover row", () => {
  it("takes a message on a link an AGENT opened with no person involved, and with no limit anybody set", async () => {
    // `beforeEach` opened this one as an agent, in one step (operator rulings,
    // 2026-09-20 and 2026-09-26: no approval and no confirm click), and nothing is capped.
    for (let turn = 0; turn < 3; turn += 1) {
      expect(taskOf(await rpc("SendMessage", message())).id).toBeTruthy();
    }
    expect(lit.delivered).toHaveLength(3);
  });

  it("takes a message on a link left `pending` and then finished by the next open", async () => {
    // A second jailed agent on the same instance, whose row was left `pending`
    // (a crash between the row and the mint, or a row from the days of the
    // confirm click). No migration: the next open finishes it, and it answers.
    harness.register([
      { id: harness.agentId, sandbox: { mode: "all" } },
      { id: "helpdesk", sandbox: { mode: "all" } },
    ]);
    const helpdesk = await upsertA2aPublishedAgent({ hostPeerId: harness.selfPeerId, hostAgentId: "helpdesk" });
    await createPendingA2aOpenPublication({
      publicationId: helpdesk.publicationId,
      share: testAgentShareRow("helpdesk"),
      caps: A2A_OPEN_DEFAULT_CAPS,
    });
    const finished = await openTheLink({ ...harness, publicationId: helpdesk.publicationId });

    expect(taskOf(await rpc("SendMessage", message(), finished.token)).id).toBeTruthy();
    expect(lit.delivered).toHaveLength(1);
  });
});

describe("a plain SendMessage, over the route", () => {
  it("answers the agent's words in the response itself, for a client that never streams or subscribes", async () => {
    lit.script = [
      { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: "Yes, within five days." }] } },
      { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
    ];
    // NO configuration at all: what the simplest third-party integration sends.
    const answer = await rpc("SendMessage", message({}, {}));

    expect(answer.status).toBe(200);
    expect(String(answer.headers["content-type"])).toContain("application/json");
    expect(answer.body).toContain("Yes, within five days.");
    expect(answer.body).toContain("ROLE_AGENT");
    // Who answered, and nothing else of Player One's: no chain, no subject digest.
    expect(answer.body).toContain('"player-one.a2a"');
    expect(answer.body).toContain('"author"');
    expect(answer.body).not.toMatch(/chain|subjectId/);
    expect(db().prepare("SELECT state FROM a2a_tasks").all()).toEqual([{ state: "completed" }]);
  });
});

describe("a link that only works on this instance, over the route", () => {
  const WORKSPACE_ID = "5f0c2a9e-7b1d-4c3a-9e8f-2d6b4a1c0e7f";
  const SAID =
    `The prices are in [our price list](workspace://${WORKSPACE_ID}/out/q3/price-list.pdf), ` +
    `the terms are at workspace://${WORKSPACE_ID}/legal/terms.docx, ` +
    `and here is the shop: ![the shop](workspace://${WORKSPACE_ID}/img/shop%20front.png)`;
  const CROSSES =
    "The prices are in our price list (price-list.pdf, not sent), " +
    "the terms are at terms.docx (not sent), " +
    "and here is the shop: the shop (shop front.png, not sent)";

  const script = () =>
    (lit.script = [
      { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: SAID }] } },
      { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
    ]);

  /** No link, none of the three targets, and no workspace id, anywhere in what a stranger is sent. */
  function expectNothingLocal(body: string): void {
    expect(body).not.toContain("workspace://");
    expect(body).not.toContain(WORKSPACE_ID);
    for (const target of ["out/q3", "legal/terms", "img/shop"]) {
      expect(body).not.toContain(target);
    }
  }

  it("leaves a STREAM as plain names that say the files were not sent: a markdown link, a bare link and an image", async () => {
    script();
    const answer = await rpc("SendStreamingMessage", message());

    expect(answer.status).toBe(200);
    type Said = { statusUpdate?: { status?: { message?: { parts?: Array<{ text?: string }> } } } };
    const said = sseEvents(answer.body)
      .flatMap((event) => (event.result as Said).statusUpdate?.status?.message?.parts ?? [])
      .map((part) => part.text);
    // THE CONTROL: the agent's words crossed, whole, with every link replaced where it stood.
    expect(said).toEqual([CROSSES]);
    expectNothingLocal(answer.body);
  });

  it("leaves a plain SendMessage and a later SubscribeToTask the same way", async () => {
    script();
    const answer = await rpc("SendMessage", message({}, {}));

    expect(answer.body).toContain("our price list (price-list.pdf, not sent)");
    expectNothingLocal(answer.body);

    script();
    const opened = taskOf(await rpc("SendMessage", message()));
    const again = await rpc("SubscribeToTask", { id: opened.id });
    expect(again.body).toContain("terms.docx (not sent)");
    expectNothingLocal(again.body);
  });
});

describe("the stream, over the route", () => {
  it("sends every frame with the visitor's ids, with CORS, and leaves only digests behind", async () => {
    lit.script = [
      { kind: "reply", reply: { entryId: "entry-1", parts: [{ kind: "text", text: "Yes, within five days." }] } },
      { kind: "settled", reason: "turn_settled", rowsRead: 1, projected: 1 },
    ];
    const answer = await rpc("SendStreamingMessage", message());

    expect(answer.status).toBe(200);
    expect(String(answer.headers["content-type"])).toContain("text/event-stream");
    // A browser that cannot read the stream did not get one.
    expect(answer.headers["access-control-allow-origin"]).toBe("*");
    expect(answer.headers["access-control-allow-credentials"]).toBeUndefined();

    const events = sseEvents(answer.body);
    expect(events).toHaveLength(3);
    const first = fieldOf<{ task: { id: string; contextId: string } }>(events, 0, "result").task;
    for (const event of events.slice(1)) {
      const update = (event.result as { statusUpdate: { taskId: string; contextId: string } }).statusUpdate;
      expect(update.taskId).toBe(first.id);
      expect(update.contextId).toBe(first.contextId);
    }
    const taskSecret = first.id.slice(first.contextId.length + 1);
    const taskDigest = storedA2aOpenVisitorId(taskSecret) ?? "";
    expect(answer.body).not.toContain(taskDigest);

    const tasks = db().prepare("SELECT peer_task_id, state FROM a2a_tasks").all();
    expect(tasks).toEqual([{ peer_task_id: taskDigest, state: "completed" }]);
    expect(everythingStored()).not.toContain(taskSecret);
    expect(everythingStored()).not.toContain(first.contextId);

    // RESUBSCRIBE AND GET, ON THE ID THE VISITOR WAS GIVEN, over the same route.
    const read = taskOf(await rpc("GetTask", { id: first.id }));
    expect(read).toMatchObject({ id: first.id, contextId: first.contextId });
    const again = sseEvents((await rpc("SubscribeToTask", { id: first.id })).body);
    expect(fieldOf<{ task: { id: string } }>(again, 0, "result").task.id).toBe(first.id);
  });

  it("says it is still there while the agent thinks, in a comment every SSE parser discards", async () => {
    // The agent thinks for THINK_MS from the moment the reply stream waits for it, which is
    // when the keep-alive timer starts; about nine 20 ms comments fit, and two are asked
    // for, so a slow runner or a stalled loop still leaves room for them.
    const THINK_MS = 200;
    const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    // THE CONTROL FIRST: the same held stream at the production interval
    // carries no comment, so the ones below come from the timer and not from
    // anything the stream writes anyway.
    lit.thinkMs = THINK_MS;
    expect((await rpc("SendStreamingMessage", message())).body).not.toContain(A2A_OPEN_SSE_KEEP_ALIVE);

    resetA2aOpenRouteForTests();
    lit = lightOpenRouteForTest({ keepAliveMs: 20 });
    lit.thinkMs = THINK_MS;
    // The LIVE capture, not a copy of it, so a write after the end would show.
    const { res, captured: answer } = captureResponse();
    await a2aOpenHttpHandler(
      request({
        method: "POST",
        url: urlOf(link.token),
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "SendStreamingMessage", params: message() }),
      }),
      res,
    );

    // BETWEEN the task frame and the settled state, never inside either.
    const [beforeThinking, ...rest] = answer.body.split(A2A_OPEN_SSE_KEEP_ALIVE);
    expect(rest.length).toBeGreaterThanOrEqual(2);
    expect(sseEvents(beforeThinking ?? "")).toHaveLength(1);
    // AND A PARSER SEES EXACTLY THE FRAMES IT SAW WITHOUT THEM.
    const events = sseEvents(answer.body);
    expect(events).toHaveLength(2);
    expect(fieldOf<{ task: { id: string } }>(events, 0, "result").task.id).toBeTruthy();
    expect(fieldOf<{ statusUpdate: unknown }>(events, 1, "result").statusUpdate).toBeTruthy();
    // The timer stops with the stream: nothing is written after the end.
    const settledBody = answer.body;
    await pause(60);
    expect(answer.body).toBe(settledBody);
  });

  it("answers a refused STREAM exactly as it answers a refused call: no event stream is ever opened", async () => {
    // FOUND BY THE STOCK CLIENT, not by reading. This route used to open the
    // event stream first and then write a bare `{"code","message"}` as an
    // `event: error`. The SDK's own client reads every event as a JSON-RPC
    // response and reported "response ID mismatch", so a refused visitor saw a
    // protocol fault instead of "no such task". The SDK's own server takes the
    // first frame BEFORE the status line and answers a throw there as plain
    // JSON, and so does this.
    const opened = taskOf(await rpc("SendMessage", message()));
    const neverIssued = mintA2aOpenTaskId(opened.contextId).id;

    const plain = await rpc("GetTask", { id: neverIssued });
    expect((JSON.parse(plain.body) as { error: { message: string } }).error.message).toBe(A2A_OPEN_UNKNOWN_MESSAGE);
    for (const refused of [
      await rpc("SubscribeToTask", { id: neverIssued }),
      await rpc("SendStreamingMessage", message({ contextId: opened.contextId, taskId: neverIssued })),
    ]) {
      expect(refused.status).toBe(plain.status);
      expect(refused.headers["content-type"]).toBe(plain.headers["content-type"]);
      expect(refused.body).toBe(plain.body);
    }
  });

  it("ends a stream that FAULTS part-way with a JSON-RPC error in its envelope, and none of the fault's own words", async () => {
    lit.fault = new Error("ENOENT: /data/state/transcripts/secret-path.jsonl");
    const answer = await rpc("SendStreamingMessage", message());

    // The task frame went out, so the stream is open and the error is its last event.
    expect(String(answer.headers["content-type"])).toContain("text/event-stream");
    const events = sseEvents(answer.body);
    expect(events).toHaveLength(2);
    expect(fieldOf<{ task: unknown }>(events, 0, "result").task).toBeTruthy();
    // IN THE ENVELOPE, WITH THE REQUEST'S ID: the shape the SDK's client reads.
    expect(events[1]).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32603, message: "stream_failed" } });
    expect(answer.body).not.toContain("secret-path");
  });
});
