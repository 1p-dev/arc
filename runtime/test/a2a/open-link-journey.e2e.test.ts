/**
 * A public link, used by a client built from the A2A SDK ALONE.
 *
 * The operator's ruling is that a stranger's client, written from the published
 * specification with no Player One code, header, envelope, secret or pairing, has to
 * work. So the caller in this file is `@a2a-js/sdk`'s own `ClientFactory`
 * given ONE thing, the address the operator was handed, and the other end is a
 * real gateway in its own process: the real route registration, the real
 * admission, the real session-input queue, a real turn of a sandboxed agent
 * and the real reply stream.
 *
 * ## What is a fixture, and only that
 *
 * - **The model.** The harness provider serves the agent's turns, scripted per
 *   chat, so the reply is a string no model could produce and its capture says
 *   which TOOLS the turn was offered.
 * - **The sandbox.** The agent is registered `sandbox.mode: "all"` on the `ssh`
 *   backend with a target nothing listens on. That backend is lazy: it connects
 *   when a tool runs, and the scripted turns call none, so the jail is never
 *   dialled and no machine is touched. What is real is everything that READS
 *   the registration: eligibility at the door, the jail floor, and the open
 *   allow-list on top of it.
 * - **`recordingFetch`.** The SDK is handed a `fetch` that records what it
 *   sends and changes nothing, which is how "no Player One header anywhere" is a
 *   reading rather than a belief.
 *
 * ## Cost
 *
 * One FULL boot (the harness provider registers during boot and a minimal
 * instance has no real session store), three scripted turns, and the two
 * unscripted first turns of a returning visitor.
 */

import { randomUUID } from "node:crypto";
import {
  CancelTaskRequest,
  GetTaskRequest,
  SendMessageRequest,
  type StreamResponse,
  SubscribeToTaskRequest,
  type Task,
} from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { A2A_OPEN_VISITOR_REFUSALS } from "../../src/a2a/open/limits.js";
import { A2A_OPEN_ROUTE_PREFIX } from "../../src/a2a/open/types.js";
import { OPEN_TURN_TOOLS, OPEN_TURN_WITHHELD_TOOLS } from "../../src/agents/tools/policy/turn-allow-list.js";
import { CONNECTIONS_LIST_ID } from "../../src/flowdown/runtime/contacts.js";
import { scaleTestTimeout } from "../helpers/timeout-scale.js";
import {
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import { sessionKeysOf } from "./paired-conversation.js";
import { type PlayerOneInstance, startPlayerOneInstance, waitForProvisionedAgent } from "./player-one-instance.js";
import { changePublicLink, endPublicLink, openPublicLink, rotatePublicLink } from "./public-link-shares.js";

const BOOT_TIMEOUT_MS = scaleTestTimeout(420_000);
const SETUP_TIMEOUT_MS = scaleTestTimeout(1_200_000);
const TURN_TIMEOUT_MS = scaleTestTimeout(600_000);

const AGENT_ID = "shopbot";
const VISITOR_NOTICE = "We have answered all we can in this chat. Write to hello@acme.example.";

/** A jailed agent that no machine has to exist for: see the header. */
const JAILED_AGENT = {
  id: AGENT_ID,
  name: "Shop assistant",
  model: HARNESS_RESPONSES_MODEL,
  sandbox: { mode: "all", backend: "ssh", ssh: { target: "player-one-jail@127.0.0.1:9" } },
};

type Sent = { url: string; method: string; headers: Record<string, string>; body: string };

/** `fetch`, recording. It adds nothing, removes nothing and rewrites nothing. */
function recordingFetch(sent: Sent[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    // The A2A client sends its JSON-RPC as a string. Anything else would be
    // recorded as "" or "[object ...]", and the wire assertions below would
    // pass against a body nobody read.
    const body = init?.body ?? "";
    if (typeof body !== "string") {
      throw new Error(`recordingFetch reads text bodies only, and was handed ${Object.prototype.toString.call(body)}`);
    }
    sent.push({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers.entries()),
      body,
    });
    return await fetch(input, init);
  };
}

/** A visitor: the SDK's own client, built from the address and nothing else. */
async function visit(address: string, sent: Sent[] = []) {
  const fetchImpl = recordingFetch(sent);
  const factory = new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [new JsonRpcTransportFactory({ fetchImpl })],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    }),
  );
  // The card is served AT the endpoint, so the address is the whole of what a
  // visitor is given: a full URL with an empty path.
  return { client: await factory.createFromUrl(address, ""), sent };
}

/**
 * A message, built by the SDK's own constructor from the specification's JSON.
 *
 * `returnImmediately` is the specification's own field. Most of this journey is
 * about the TASK a send opens, so it asks not to wait; `ask` below is the plain
 * blocking call a simple integration makes.
 */
const say = (text: string, fields: { contextId?: string; taskId?: string } = {}): SendMessageRequest =>
  SendMessageRequest.fromJSON({
    message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], ...fields },
    configuration: { returnImmediately: true },
  });

const ask = (text: string, fields: { contextId?: string } = {}): SendMessageRequest =>
  SendMessageRequest.fromJSON({
    message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], ...fields },
  });

const get = (id: string): GetTaskRequest => GetTaskRequest.fromJSON({ id });
const cancel = (id: string): CancelTaskRequest => CancelTaskRequest.fromJSON({ id });
const subscribe = (id: string): SubscribeToTaskRequest => SubscribeToTaskRequest.fromJSON({ id });

/** An accepted message answers a task; a refusal at a limit answers a message. */
function asTask(answer: unknown): Task {
  if (!answer || typeof answer !== "object" || !("status" in answer)) {
    throw new Error(`expected a task and got ${JSON.stringify(answer)}`);
  }
  return answer as Task;
}

describe("a public link, used by a client built from the A2A SDK alone", () => {
  let instance: PlayerOneInstance;
  let harness: HarnessProvider;
  let publicationId: string;
  let shareId: string;
  let address: string;

  beforeAll(async () => {
    harness = await reserveHarnessProvider();
    instance = await startPlayerOneInstance({
      name: "public",
      boot: "full",
      startTimeoutMs: BOOT_TIMEOUT_MS,
      env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl, ...harness.env }),
      config: { agents: { list: [JAILED_AGENT] } },
    });
    // The roster is the one this file wrote: a config that arrives with an
    // `agents.list` is not given the stock agents, so the jailed one is the
    // agent to wait for.
    await waitForProvisionedAgent(instance, { agentId: AGENT_ID });
    await waitForResponsiveInstance(instance);

    const published = await instance.rpc<{ publication?: { publicationId?: string } }>("a2a.publish", {
      agentId: AGENT_ID,
      displayName: "Shop assistant",
    });
    publicationId = published.publication?.publicationId ?? "";
    expect(publicationId).toBeTruthy();

    // OPENED THE WAY A PERSON DOES ON THE PAGE, in one call, as a share of kind
    // agent (D29), with one limit the operator chose so the journey can meet
    // it, and their own line for it.
    const opened = await openPublicLink(instance, {
      publicationId,
      terms: { turnsPerConversation: 4, visitorNotice: VISITOR_NOTICE },
    });
    shareId = opened.shareId;
    address = opened.link;
    expect(address).toContain(`${instance.httpUrl}${A2A_OPEN_ROUTE_PREFIX}/`);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await instance?.stop();
  }, 120_000);

  /** The one hosted chat this instance has that is not in `known`. */
  async function newHostedChat(known: readonly string[]): Promise<string> {
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      const list = await instance.rpc<Parameters<typeof sessionKeysOf>[0]>("sessions.list", { limit: 200 });
      const fresh = sessionKeysOf(list).filter(
        (key) => key.startsWith(`agent:${AGENT_ID}:a2a:`) && !known.includes(key),
      );
      if (fresh[0]) {
        return fresh[0];
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error("the visitor's message opened no hosted chat within 120s");
  }

  async function drain(frames: AsyncGenerator<StreamResponse, void, undefined>): Promise<StreamResponse[]> {
    const out: StreamResponse[] = [];
    for await (const frame of frames) {
      out.push(frame);
    }
    return out;
  }

  const payloadOf = (frame: StreamResponse): { $case?: string; value?: unknown } =>
    (frame as { payload?: { $case?: string; value?: unknown } }).payload ?? {};

  /** Every piece of text a stream carried, whichever frame carried it. */
  const textOf = (frames: readonly StreamResponse[]): string => JSON.stringify(frames);

  it(
    "reads the card, sends, streams the answer, resubscribes, reads the task and cancels one, with nothing of ours on the wire",
    async () => {
      const { client, sent } = await visit(address);

      // ---- THE CARD ------------------------------------------------------
      const card = await client.getAgentCard();
      expect(card.name).toBe("Shop assistant");
      expect(card.capabilities?.streaming).toBe(true);
      // The OPEN card never offers push. The paired route may; this one cannot
      // call a stranger back.
      expect(card.capabilities?.pushNotifications ?? false).toBe(false);

      // ---- SEND: a first message, no ids, and the server issues both -------
      // The chat does not exist yet, so nothing can be scripted under its key:
      // this first turn gets the harness's unscripted answer, and the turns
      // below are the ones whose words are asserted.
      const firstTask = asTask(await client.sendMessage(say("Do you ship to Spain?")));
      expect(firstTask.id.startsWith(`${firstTask.contextId}.`)).toBe(true);
      expect(firstTask.contextId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const chat = await newHostedChat([]);
      // WAIT FOR THAT TURN TO END before the next message, on the stream a
      // visitor would use: resubscribing is also what settles the task. A turn
      // still writing when the next one is marked would put its words into the
      // next stream.
      await drain(client.resubscribeTask(subscribe(firstTask.id)));

      // ---- STREAM: the same conversation, and the agent's own words back ---
      const reply2 = `second-${randomUUID()}`;
      await putHarnessScenario({ origin: harness.origin, key: chat, steps: [{ type: "text", text: reply2 }] });
      const streamed = await drain(
        client.sendMessageStream(say("And to Portugal?", { contextId: firstTask.contextId })),
      );
      expect(payloadOf(streamed[0]).$case).toBe("task");
      const streamedTask = payloadOf(streamed[0]).value as Task;
      expect(streamedTask.contextId).toBe(firstTask.contextId);
      expect(textOf(streamed)).toContain(reply2);
      // NO PLAYER_ONE ENVELOPE LEAVES BY THIS DOOR, on any frame: who answered does,
      // the author alone, and nothing of the chain or the subject digest.
      expect(textOf(streamed)).toContain("player-one.a2a");
      expect(textOf(streamed)).not.toContain("chain");
      expect(textOf(streamed)).not.toContain("subjectId");

      // ---- GET and RESUBSCRIBE, on the id the visitor was given ------------
      const read = await client.getTask(get(streamedTask.id));
      expect(read.id).toBe(streamedTask.id);
      expect(read.contextId).toBe(firstTask.contextId);
      const again = await drain(client.resubscribeTask(subscribe(streamedTask.id)));
      expect((payloadOf(again[0]).value as Task).id).toBe(streamedTask.id);

      // ---- A PLAIN, BLOCKING SEND: the words come back in the response ------
      // No stream, no subscribe, no configuration: what the simplest
      // third-party integration does. The answer is an agent's `Message`.
      const reply3 = `third-${randomUUID()}`;
      await putHarnessScenario({ origin: harness.origin, key: chat, steps: [{ type: "text", text: reply3 }] });
      const answered = await client.sendMessage(ask("And how long does it take?", { contextId: firstTask.contextId }));
      expect("status" in answered).toBe(false);
      expect(JSON.stringify(answered)).toContain(reply3);

      // ---- CANCEL: a task that is still running ---------------------------
      // A held step keeps the turn in flight while the cancel arrives.
      await putHarnessScenario({
        origin: harness.origin,
        key: chat,
        steps: [{ type: "text", text: `held-${randomUUID()}`, delayMs: 20_000 }],
      });
      const runningTask = asTask(await client.sendMessage(say("One more thing.", { contextId: firstTask.contextId })));
      const cancelled = await client.cancelTask(cancel(runningTask.id));
      expect(cancelled.id).toBe(runningTask.id);

      // ---- THE OPERATOR'S LIMIT, met: a message, not an error --------------
      // Four turns were taken above, and four is what the operator chose.
      const refused = await client.sendMessage(say("Hello again?", { contextId: firstTask.contextId }));
      expect("status" in refused).toBe(false);
      expect(JSON.stringify(refused)).toContain(VISITOR_NOTICE);
      expect(JSON.stringify(refused)).toContain("conversation_turn_limit");
      expect(JSON.stringify(refused)).not.toContain(A2A_OPEN_VISITOR_REFUSALS.conversation_turn_limit);

      // ---- WHAT THE TURN WAS OFFERED ---------------------------------------
      const captures = await readHarnessRequests({ origin: harness.origin, key: chat });
      expect(captures.length).toBeGreaterThan(0);
      const offered = new Set(
        captures.flatMap((capture) =>
          ((capture.body as { tools?: Array<{ name?: string; function?: { name?: string } }> }).tools ?? []).map(
            (tool) => tool.name ?? tool.function?.name ?? "",
          ),
        ),
      );
      // THE CONTROL: the turn really was offered tools, and they are the floor.
      expect([...offered].filter((name) => OPEN_TURN_TOOLS.includes(name)).length).toBeGreaterThan(0);
      for (const name of offered) {
        expect(
          OPEN_TURN_TOOLS.includes(name) || name.startsWith("sandbox_"),
          `"${name}" was offered to a stranger's turn`,
        ).toBe(true);
      }
      for (const withheld of OPEN_TURN_WITHHELD_TOOLS) {
        expect(offered.has(withheld), `${withheld} was offered to a stranger's turn`).toBe(false);
      }

      // ---- NOTHING OF OURS ON THE WIRE -------------------------------------
      expect(sent.length).toBeGreaterThanOrEqual(7);
      for (const request of sent) {
        // Same origin, same path, every time: the address is the whole contract.
        expect(request.url).toBe(address);
        for (const header of Object.keys(request.headers)) {
          expect(header, `${request.method} sent "${header}"`).not.toMatch(
            /player-one|signature|authorization|cookie/i,
          );
        }
        expect(request.body).not.toContain("player-one.a2a");
      }
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "keeps a second visitor out of the first one's conversation, in the words an unknown id gets",
    async () => {
      const alice = (await visit(address)).client;
      const bob = (await visit(address)).client;
      const known = sessionKeysOf(await instance.rpc("sessions.list", { limit: 200 }));
      const aliceTask = asTask(await alice.sendMessage(say("Alice here.")));
      await newHostedChat(known);

      const refusal = async (attempt: () => Promise<unknown>): Promise<string> => {
        try {
          await attempt();
        } catch (error) {
          return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        }
        throw new Error("expected a refusal and the call was answered");
      };
      const neverIssued = `${"A".repeat(43)}.${"B".repeat(43)}`;

      // BOB HOLDS NOTHING OF ALICE'S, so everything he can name is a guess.
      // Each is answered exactly as an id that never existed is.
      const unknownGet = await refusal(() => bob.getTask(get(neverIssued)));
      expect(unknownGet).toMatch(/no such task/i);
      const unknownSend = await refusal(() => bob.sendMessage(say("hi", { contextId: "A".repeat(43) })));
      expect(unknownSend).toMatch(/no such task/i);
      // A GRAFT: Alice's real conversation half with a task half Bob invented.
      const grafted = `${aliceTask.contextId}.${"B".repeat(43)}`;
      expect(await refusal(() => bob.getTask(get(grafted)))).toBe(unknownGet);
      expect(await refusal(() => bob.cancelTask(cancel(grafted)))).toBe(
        await refusal(() => bob.cancelTask(cancel(neverIssued))),
      );
      expect(await refusal(() => drain(bob.resubscribeTask(subscribe(grafted))))).toBe(
        await refusal(() => drain(bob.resubscribeTask(subscribe(neverIssued)))),
      );
      expect(await refusal(() => drain(bob.resubscribeTask(subscribe(neverIssued))))).toMatch(/no such task/i);
      // THE CONTROL: the same answers are not what Alice gets for her own task.
      expect((await alice.getTask(get(aliceTask.id))).id).toBe(aliceTask.id);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "files a returning visitor's two conversations under one unverified contact, and the id opens neither",
    async () => {
      // What the web SDK sends: an id of its own, kept in the browser.
      const visitorId = randomUUID().replaceAll("-", "");
      const asVisitor = (text: string): SendMessageRequest =>
        SendMessageRequest.fromJSON({
          message: {
            messageId: randomUUID(),
            role: "ROLE_USER",
            parts: [{ text }],
            metadata: { "player-one.visitor": { id: visitorId } },
          },
          configuration: { returnImmediately: true },
        });
      const monday = asTask(
        await (await visit(address)).client.sendMessage(asVisitor("Monday: do you ship to Spain?")),
      );
      const friday = asTask(await (await visit(address)).client.sendMessage(asVisitor("Friday: and to Portugal?")));
      // Two conversations: the id is a contact key, never a way back into one.
      expect(friday.contextId).not.toBe(monday.contextId);

      const { contacts } = await instance.rpc<{ contacts: Array<{ channels: Array<Record<string, unknown>> }> }>(
        "contacts.list",
        { listId: CONNECTIONS_LIST_ID, channel: "open-link", channelAddressPrefix: `${publicationId}/v.` },
      );
      expect(contacts).toHaveLength(1);
      expect(contacts[0]?.channels[0]).toMatchObject({ channel: "open-link", verified: false });
      expect(JSON.stringify(contacts)).not.toContain(visitorId);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "answers a suspended, a rotated and a closed link exactly as it answers one that never existed",
    async () => {
      const knock = async (url: string): Promise<{ status: number; body: string }> => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "SendMessage",
            params: SendMessageRequest.toJSON(say("anyone there?")),
          }),
        });
        return { status: response.status, body: await response.text() };
      };
      const neverMinted = await knock(`${instance.httpUrl}${A2A_OPEN_ROUTE_PREFIX}/${"z".repeat(43)}`);
      expect(neverMinted.status).toBe(404);

      await changePublicLink(instance, shareId, { suspended: true });
      expect(await knock(address)).toEqual(neverMinted);

      await changePublicLink(instance, shareId, { suspended: false });
      const rotated = await rotatePublicLink(instance, shareId);
      expect(rotated).not.toBe(address);
      // The OLD address is dead the moment the new one exists.
      expect(await knock(address)).toEqual(neverMinted);
      // THE CONTROL: the new one answers, so the three refusals above are not a
      // gateway that refuses everybody.
      const live = await knock(rotated);
      expect(live.status).toBe(200);
      expect(live.body).toContain('"result"');

      await endPublicLink(instance, shareId);
      expect(await knock(rotated)).toEqual(neverMinted);
    },
    TURN_TIMEOUT_MS,
  );
});
