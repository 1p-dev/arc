/**
 * "A reply is ready", on the instance that says it.
 *
 * THE CASES THAT BITE are the two refusals: an address off the origin the grant
 * was approved with is never kept, and a kept address on a private network is
 * never reached outside two-instance test mode. The first is what stops an importer
 * pointing this instance's POST at a third party; the second is what stops the
 * approved origin itself being somebody's internal service.
 *
 * REAL STORES, A REAL SOCKET. The grant with its return origin, the hosted
 * conversation and its task are the production rows, and the importer is a real
 * HTTP server on loopback that records what it was sent, so "through the guarded
 * fetch" is a fact about this test rather than about a double. The only thing
 * scripted is the reply watch, which has its own suite.
 *
 * AND A REAL CHAT for the entry a failed poke leaves behind. The claim is that
 * a person sees a line, so the chat is made the way production makes one and the
 * entry is read back off the transcript the real appender wrote:
 * `files/transfer-notice.test-helpers.ts` says why, and it is the same reason
 * here -- a spy proves a function was called and would not notice an entry
 * refused for want of a session, which is this notice's most plausible failure.
 */

import fs from "node:fs";
import http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import type { A2aConversationOutput } from "../conversation/reply-source.js";
import { ensureA2aTransferTestChat } from "../files/transfer-notice.test-helpers.js";
import { openA2aContext, readA2aContextReplyPokeUrl } from "../store/contexts.js";
import { createA2aGrant, revokeA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import { listA2aTasksForContext, recordA2aTaskState, touchA2aTask } from "../store/tasks.js";
import type { A2aContext } from "../store/types.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import {
  keepA2aReplyPokeUrl,
  pokeA2aImporter,
  resetA2aLateReplyWatchersForTests,
  watchForA2aLateReply,
} from "./late-reply-watch.js";

const HARNESS_ENV = "PLAYER_ONE_TEST_HARNESS_PROVIDER";

let env: A2aTestEnvironment;
let importer: http.Server;
let importerOrigin: string;
let received: Array<{ method?: string; url?: string; body: string }>;
let answerWith: number[];
let previousHarness: string | undefined;
let previousTestMode: string | undefined;

const noSleep = async (): Promise<void> => {};

async function hostedConversation(returnOrigin: string, role: "server" | "client" = "server"): Promise<A2aContext> {
  const self = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "importer" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peerId, hostAgentId: `general-${role}` });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: self.peerId,
    publicationId: publication.publicationId,
    state: "active",
    returnOrigin,
  });
  const context = await openA2aContext({
    grantId: grant.grantId,
    role,
    peerContextId: "ctx-1",
    localSessionKey: HOSTED_SESSION,
    localAgentId: "general",
    returnRoute: { delivery: { deliver: false } },
  });
  await touchA2aTask({
    contextKey: context.contextKey,
    grantId: grant.grantId,
    peerTaskId: "task-1",
    initialState: "working",
  });
  return context;
}

const HOSTED_SESSION = "agent:general:a2a:one";
const UNDELIVERED_TEXT =
  "Not delivered yet: the other side could not be reached. It will arrive when they next check in.";

type UndeliveredRow = { text: string; severity?: string; data?: unknown; idempotencyKey?: string };

/** Every `a2a-undelivered` entry the chat holds, oldest first. */
function readUndeliveredEntries(sessionKey: string): UndeliveredRow[] {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return [];
  }
  const transcriptPath = resolveTranscriptPath({ sessionId, storePath, sessionFile: entry?.sessionFile });
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const rows: UndeliveredRow[] = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let message:
      | {
          playerOneSystem?: { type?: string; severity?: string; data?: unknown };
          idempotencyKey?: string;
          content?: unknown;
        }
      | undefined;
    try {
      message = (JSON.parse(line) as { message?: typeof message })?.message;
    } catch {
      continue;
    }
    const system = message?.playerOneSystem;
    if (system?.type !== "a2a-undelivered") {
      continue;
    }
    const content = message?.content;
    rows.push({
      text: Array.isArray(content)
        ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
        : typeof content === "string"
          ? content
          : "",
      ...(system.severity ? { severity: system.severity } : {}),
      ...(system.data !== undefined ? { data: system.data } : {}),
      ...(message?.idempotencyKey ? { idempotencyKey: message.idempotencyKey } : {}),
    });
  }
  return rows;
}

/** A reply watch that reports one settle and ends. */
function settling(reason: "turn_settled" | "deadline" | "unreadable") {
  return async function* watch(): AsyncGenerator<A2aConversationOutput, void, undefined> {
    yield { kind: "settled", reason };
  };
}

beforeEach(async () => {
  env = createA2aTestEnvironment("a2a-late-reply-");
  resetA2aLateReplyWatchersForTests();
  received = [];
  answerWith = [];
  previousHarness = process.env[HARNESS_ENV];
  previousTestMode = process.env[A2A_TWO_INSTANCE_TEST_ENV];
  process.env[HARNESS_ENV] = "1";
  process.env[A2A_TWO_INSTANCE_TEST_ENV] = "40000";
  importer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, body });
      res.writeHead(answerWith.shift() ?? 200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => importer.listen(0, "127.0.0.1", resolve));
  const address = importer.address();
  if (!address || typeof address === "string") {
    throw new Error("the importer double did not bind a port");
  }
  importerOrigin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => importer.close(() => resolve()));
  for (const [name, previous] of [
    [HARNESS_ENV, previousHarness],
    [A2A_TWO_INSTANCE_TEST_ENV, previousTestMode],
  ] as const) {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  }
  env.dispose();
});

describe("the address a send offers", () => {
  it("is kept when it is on the origin the grant was approved with", async () => {
    const conversation = await hostedConversation(importerOrigin);
    const offered = `${importerOrigin}/webhooks/abcdefghijklmnopqrstuv`;
    await keepA2aReplyPokeUrl({ conversation, grantId: conversation.grantId, offered });

    expect(readA2aContextReplyPokeUrl(conversation.contextKey)).toBe(offered);
  });

  it.each([
    ["another host", "https://elsewhere.example/webhooks/x"],
    ["another port on the approved host", "https://importer.example:8443/webhooks/x"],
    ["the approved host over plain http", "http://importer.example/webhooks/x"],
    ["the approved host with credentials in it", "https://user:pass@importer.example/webhooks/x"],
    ["something that is not a URL", "importer.example/webhooks/x"],
  ])("is refused when it names %s, and the one kept before it is cleared", async (_what, offered) => {
    const conversation = await hostedConversation("https://importer.example");
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: "https://importer.example/webhooks/earlier",
    });
    expect(readA2aContextReplyPokeUrl(conversation.contextKey)).toBe("https://importer.example/webhooks/earlier");

    await keepA2aReplyPokeUrl({ conversation, grantId: conversation.grantId, offered });

    expect(readA2aContextReplyPokeUrl(conversation.contextKey)).toBeNull();
  });

  it("is cleared by a send that offers none", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({ conversation, grantId: conversation.grantId, offered: `${importerOrigin}/webhooks/x` });
    await keepA2aReplyPokeUrl({ conversation, grantId: conversation.grantId, offered: undefined });

    expect(readA2aContextReplyPokeUrl(conversation.contextKey)).toBeNull();
  });

  it("is never kept on a conversation this instance opened as the client", async () => {
    const conversation = await hostedConversation(importerOrigin, "client");
    await keepA2aReplyPokeUrl({ conversation, grantId: conversation.grantId, offered: `${importerOrigin}/webhooks/x` });

    expect(readA2aContextReplyPokeUrl(conversation.contextKey)).toBeNull();
  });
});

describe("the watcher a stream leaves behind", () => {
  it("pokes the kept address with an empty body when the turn settles", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });

    await watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep });

    expect(received).toEqual([{ method: "POST", url: "/webhooks/late", body: "{}" }]);
  });

  it("starts one per conversation, and none when nothing is owed or there is nowhere to say so", async () => {
    const conversation = await hostedConversation(importerOrigin);
    // Nowhere to say so.
    expect(watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep })).toBeNull();

    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    let release: (() => void) | undefined;
    const held = async function* watch(): AsyncGenerator<A2aConversationOutput, void, undefined> {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      yield { kind: "settled", reason: "turn_settled" };
    };
    const first = watchForA2aLateReply(conversation, { watchReplies: held, sleep: noSleep });
    expect(first).not.toBeNull();
    // One already.
    expect(watchForA2aLateReply(conversation, { watchReplies: held, sleep: noSleep })).toBeNull();
    release?.();
    await first;
    expect(received).toHaveLength(1);

    // Nothing owed.
    await recordA2aTaskState({
      contextKey: conversation.contextKey,
      grantId: conversation.grantId,
      peerTaskId: "task-1",
      state: "completed",
    });
    expect(watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep })).toBeNull();
  });

  it("says nothing when the day runs out with the turn still going", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });

    await watchForA2aLateReply(conversation, { watchReplies: settling("deadline"), sleep: noSleep });

    expect(received).toEqual([]);
  });
});

/**
 * A send the agent makes AFTER the other side's request has ended.
 *
 * No stream is open to carry it and none will end, so the send is the second
 * thing that starts this watcher. THE CASE THAT BITES is the first: the same
 * conversation, asked about as a stream that ended, owes nothing and starts
 * nothing, which is why the send needed a cause of its own.
 */
describe("the watcher a late send starts", () => {
  async function conversationWhoseRequestHasEnded(): Promise<A2aContext> {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    await recordA2aTaskState({
      contextKey: conversation.contextKey,
      grantId: conversation.grantId,
      peerTaskId: "task-1",
      state: "completed",
    });
    return conversation;
  }

  it("pokes when the turn settles though nothing of theirs is unfinished, which a stream that ended would not", async () => {
    const conversation = await conversationWhoseRequestHasEnded();

    // The control: asked as it always was, nothing is owed.
    expect(watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep })).toBeNull();
    expect(received).toEqual([]);

    await watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep }, "late_send");

    expect(received).toEqual([{ method: "POST", url: "/webhooks/late", body: "{}" }]);
  });

  it("is once per turn: a second send while the turn runs starts nothing, and both ride one poke", async () => {
    const conversation = await conversationWhoseRequestHasEnded();
    let turnEnds: (() => void) | undefined;
    const turnStillRunning = async function* watch(): AsyncGenerator<A2aConversationOutput, void, undefined> {
      await new Promise<void>((resolve) => {
        turnEnds = resolve;
      });
      yield { kind: "settled", reason: "turn_settled" };
    };

    const first = watchForA2aLateReply(conversation, { watchReplies: turnStillRunning, sleep: noSleep }, "late_send");
    expect(first).not.toBeNull();
    expect(
      watchForA2aLateReply(conversation, { watchReplies: turnStillRunning, sleep: noSleep }, "late_send"),
    ).toBeNull();
    // Nothing has been said yet: the poke waits for the turn, so every send of
    // it is in the transcript before the importer asks.
    expect(received).toEqual([]);

    turnEnds?.();
    await first;
    expect(received).toHaveLength(1);

    // And the NEXT turn's send is a new watcher and a new poke.
    await watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep }, "late_send");
    expect(received).toHaveLength(2);
  });

  it("starts nothing when their instance gave no address", async () => {
    const conversation = await hostedConversation(importerOrigin);

    expect(
      watchForA2aLateReply(conversation, { watchReplies: settling("turn_settled"), sleep: noSleep }, "late_send"),
    ).toBeNull();
    expect(received).toEqual([]);
  });
});

describe("the poke", () => {
  it("tries three times and then stops", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    answerWith = [500, 500, 500, 200];

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);
    expect(received).toHaveLength(3);
  });

  it("stops at once when the importer has taken the address down", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    answerWith = [404];

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);
    expect(received).toHaveLength(1);
  });

  it("goes nowhere once the grant is revoked", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    await revokeA2aGrant(conversation.grantId);

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);
    expect(received).toEqual([]);
  });

  it("never reaches a private address outside two-instance test mode, and does in it", async () => {
    const conversation = await hostedConversation(importerOrigin);
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });

    // The control first: the same call, in test mode, arrives.
    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(true);
    expect(received).toHaveLength(1);

    // THE HARNESS PROVIDER ALONE IS NOT THE MODE. A development host may run
    // with it on, and that must open nothing.
    delete process.env[A2A_TWO_INSTANCE_TEST_ENV];
    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);
    // Nor is the variable alone, on an instance with no harness provider.
    process.env[A2A_TWO_INSTANCE_TEST_ENV] = "40000";
    delete process.env[HARNESS_ENV];
    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);
    expect(received).toHaveLength(1);
  });
});

/**
 * What the shared chat is told when the send could not be announced.
 *
 * THE CASE THAT BITES is the 404. The three false answers from the poke look
 * alike from outside and mean different things: the loop running out is the one
 * where a message is genuinely sitting here unannounced, while "the importer
 * took the address down" is a conversation that ended on their side and needs no
 * line. A notice written on both would tell a person their message is stranded
 * every time a peer tidied up after itself.
 */
describe("the line a chat gets when the poke never landed", () => {
  async function chattingConversation(): Promise<A2aContext> {
    const conversation = await hostedConversation(importerOrigin);
    await ensureA2aTransferTestChat({ env, sessionKey: HOSTED_SESSION, agentId: "general" });
    await keepA2aReplyPokeUrl({
      conversation,
      grantId: conversation.grantId,
      offered: `${importerOrigin}/webhooks/late`,
    });
    return conversation;
  }

  it("says once, in plain words, that the message has not got there yet", async () => {
    const conversation = await chattingConversation();
    answerWith = [500, 500, 500];

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);

    const taskKey = listA2aTasksForContext(conversation.contextKey).at(-1)?.taskKey;
    expect(readUndeliveredEntries(HOSTED_SESSION)).toEqual([
      {
        text: `[system] ${UNDELIVERED_TEXT}`,
        severity: "warn",
        // The token a surface renders in the reader's own language, never the
        // sentence: a card that had to parse `text` would gate on English.
        data: { a2aUndelivered: { reason: "unreachable" } },
        idempotencyKey: `a2a-undelivered:${conversation.contextKey}:${taskKey}`,
      },
    ]);
  });

  it("says nothing when the importer has taken the address down", async () => {
    const conversation = await chattingConversation();
    answerWith = [404];

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(false);

    expect(readUndeliveredEntries(HOSTED_SESSION)).toEqual([]);
  });

  it("says nothing when the poke landed", async () => {
    const conversation = await chattingConversation();

    expect(await pokeA2aImporter(conversation, { sleep: noSleep })).toBe(true);

    expect(readUndeliveredEntries(HOSTED_SESSION)).toEqual([]);
  });

  it("writes one line though two watchers give up on the same send", async () => {
    // The race is real: a settle drops the conversation from the watching set
    // BEFORE it pokes, so a fresh send can start a second watcher while the
    // first is still five and a half minutes deep in retries. Both read the
    // same task rows, so both key the entry the same way and the appender's own
    // idempotency drops the second.
    const conversation = await chattingConversation();
    answerWith = [500, 500, 500, 500, 500, 500];

    await pokeA2aImporter(conversation, { sleep: noSleep });
    await pokeA2aImporter(conversation, { sleep: noSleep });

    expect(received).toHaveLength(6);
    expect(readUndeliveredEntries(HOSTED_SESSION)).toHaveLength(1);
  });
});
