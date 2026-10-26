/**
 * A public link, used through Player One's own web SDK (`packages/web-sdk`).
 *
 * The SDK is imported from its SOURCE, so this is the code a page would run,
 * against a real gateway in its own process: the real route, admission, reply
 * stream and a real turn of a sandboxed agent. What it proves is what the SDK
 * adds on top of the plain A2A journey in `open-link-journey.e2e.test.ts`:
 *
 *   - a blocking `send` and a `stream` both answer, with who answered;
 *   - the server-issued conversation id is kept, so a "reload" (a new client
 *     on the same storage) continues the SAME hosted chat;
 *   - `reset()` starts a new conversation, in a new hosted chat;
 *   - the visitor id the SDK keeps in storage files both conversations of one
 *     browser under ONE contact;
 *   - a closed link is a `LinkUnavailableError`.
 *
 * The SDK resolves `@a2a-js/sdk` from its own `node_modules`, so this file
 * needs `npm --prefix packages/web-sdk ci` (the battery installs it for
 * runtime-e2e).
 *
 * ## Fixtures
 *
 * The model is the harness provider, scripted per chat, and the sandbox is
 * the `ssh` backend aimed at a target nothing listens on, which the scripted
 * turns never dial: the same fixtures as the plain journey, for the same
 * reasons.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  connectAgent,
  LinkUnavailableError,
  memoryStorage,
  type ReplyEvent,
} from "../../../packages/web-sdk/src/index.js";
import { A2A_OPEN_ROUTE_PREFIX } from "../../src/a2a/open/types.js";
import { CONNECTIONS_LIST_ID } from "../../src/flowdown/runtime/contacts.js";
import { scaleTestTimeout } from "../helpers/timeout-scale.js";
import {
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  putHarnessScenario,
  reserveHarnessProvider,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import { sessionKeysOf } from "./paired-conversation.js";
import { type PlayerOneInstance, startPlayerOneInstance, waitForProvisionedAgent } from "./player-one-instance.js";
import { endPublicLink, openPublicLink } from "./public-link-shares.js";

const BOOT_TIMEOUT_MS = scaleTestTimeout(420_000);
const SETUP_TIMEOUT_MS = scaleTestTimeout(1_200_000);
const TURN_TIMEOUT_MS = scaleTestTimeout(600_000);

const AGENT_ID = "shopbot";
const AGENT_NAME = "Shop assistant";

const JAILED_AGENT = {
  id: AGENT_ID,
  name: AGENT_NAME,
  model: HARNESS_RESPONSES_MODEL,
  sandbox: { mode: "all", backend: "ssh", ssh: { target: "player-one-jail@127.0.0.1:9" } },
};

describe("a public link, used through Player One's web SDK", () => {
  let instance: PlayerOneInstance;
  let harness: HarnessProvider;
  let publicationId: string;
  let shareId: string;
  let address: string;

  beforeAll(async () => {
    harness = await reserveHarnessProvider();
    instance = await startPlayerOneInstance({
      name: "web-sdk",
      boot: "full",
      startTimeoutMs: BOOT_TIMEOUT_MS,
      env: ({ httpUrl }) => ({ PLAYER_ONE_GATEWAY_PUBLIC_URL: httpUrl, ...harness.env }),
      config: { agents: { list: [JAILED_AGENT] } },
    });
    await waitForProvisionedAgent(instance, { agentId: AGENT_ID });
    await waitForResponsiveInstance(instance);

    const published = await instance.rpc<{ publication?: { publicationId?: string } }>("a2a.publish", {
      agentId: AGENT_ID,
      displayName: AGENT_NAME,
    });
    publicationId = published.publication?.publicationId ?? "";
    expect(publicationId).toBeTruthy();
    // A public link is a share of kind agent, opened on a person's connection (D29).
    const opened = await openPublicLink(instance, { publicationId });
    shareId = opened.shareId;
    address = opened.link;
    expect(address).toContain(`${instance.httpUrl}${A2A_OPEN_ROUTE_PREFIX}/`);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await instance?.stop();
  }, 120_000);

  /** The hosted chats this instance has for the agent. */
  async function hostedChats(): Promise<string[]> {
    const list = await instance.rpc<Parameters<typeof sessionKeysOf>[0]>("sessions.list", { limit: 200 });
    return sessionKeysOf(list).filter((key) => key.startsWith(`agent:${AGENT_ID}:a2a:`));
  }

  /** The one hosted chat that is not in `known`, once it exists. */
  async function newHostedChat(known: readonly string[]): Promise<string> {
    const until = Date.now() + 120_000;
    while (Date.now() < until) {
      const fresh = (await hostedChats()).filter((key) => !known.includes(key));
      if (fresh[0]) {
        return fresh[0];
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error("the message opened no hosted chat within 120s");
  }

  async function drain(events: AsyncIterable<ReplyEvent>): Promise<ReplyEvent[]> {
    const out: ReplyEvent[] = [];
    for await (const event of events) {
      out.push(event);
    }
    return out;
  }

  it(
    "sends, streams, continues after a reload and starts again after reset",
    async () => {
      // One storage for the whole journey: what a browser's localStorage is
      // across a reload. It holds the conversation and the visitor id, which
      // the SDK sends by default.
      const storage = memoryStorage();
      const options = { storage, caller: "person" as const };

      const agent = await connectAgent(address, options);
      expect(agent.info.name).toBe(AGENT_NAME);
      expect(agent.info.streaming).toBe(true);
      expect(await agent.conversationId()).toBeUndefined();

      // ---- SEND: the first message, blocking. The chat does not exist until
      // it is taken, so this turn gets the harness's unscripted answer.
      const before = await hostedChats();
      const first = await agent.send("Do you ship to Spain?");
      expect(first.state).toBe("completed");
      expect(first.text.length).toBeGreaterThan(0);
      expect(first.author).toEqual({ kind: "agent", name: AGENT_NAME });
      expect(first.conversationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(await agent.conversationId()).toBe(first.conversationId);
      const chat = await newHostedChat(before);

      // ---- STREAM: the same conversation, the agent's own words back.
      const reply2 = `second-${randomUUID()}`;
      await putHarnessScenario({ origin: harness.origin, key: chat, steps: [{ type: "text", text: reply2 }] });
      const streamed = await drain(agent.stream("And to Portugal?"));
      const texts = streamed.flatMap((event) => (event.type === "text" ? [event] : []));
      expect(texts.map((event) => event.text).join("\n")).toContain(reply2);
      expect(texts[0]?.author).toEqual({ kind: "agent", name: AGENT_NAME });
      const final = streamed.at(-1);
      expect(final?.type).toBe("final");
      if (final?.type !== "final") {
        throw new Error("unreachable");
      }
      expect(final.reply.state).toBe("completed");
      expect(final.reply.conversationId).toBe(first.conversationId);
      expect(final.reply.text).toContain(reply2);

      // ---- RELOAD: a new client on the same storage continues the SAME chat.
      const reloaded = await connectAgent(address, options);
      expect(await reloaded.conversationId()).toBe(first.conversationId);
      const reply3 = `third-${randomUUID()}`;
      await putHarnessScenario({ origin: harness.origin, key: chat, steps: [{ type: "text", text: reply3 }] });
      const third = await reloaded.send("How long does it take?");
      expect(third.text).toContain(reply3);
      expect(third.conversationId).toBe(first.conversationId);
      // Nothing to pick up once the answer is in.
      expect(await drain(reloaded.resume())).toEqual([]);
      const afterReload = await hostedChats();
      expect(afterReload).toContain(chat);
      expect(afterReload.length).toBe(before.length + 1);

      // ---- RESET: the next message is a new conversation, in a new chat.
      await reloaded.reset();
      expect(await reloaded.conversationId()).toBeUndefined();
      const fresh = await reloaded.send("Hello again, it's a new day.");
      expect(fresh.state).toBe("completed");
      expect(fresh.conversationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(fresh.conversationId).not.toBe(first.conversationId);
      const second = await newHostedChat(afterReload);
      expect(second).not.toBe(chat);

      // ---- ONE CONTACT: two clients and two conversations, one browser. The
      // visitor id both clients read from the same storage is the contact key.
      const { contacts } = await instance.rpc<{ contacts: Array<{ channels: Array<Record<string, unknown>> }> }>(
        "contacts.list",
        { listId: CONNECTIONS_LIST_ID, channel: "open-link", channelAddressPrefix: `${publicationId}/` },
      );
      expect(contacts).toHaveLength(1);
      expect(contacts[0]?.channels[0]).toMatchObject({ channel: "open-link", verified: false });
      expect(String(contacts[0]?.channels[0]?.address)).toContain(`${publicationId}/v.`);
    },
    TURN_TIMEOUT_MS,
  );

  it(
    "answers a closed link with LinkUnavailableError",
    async () => {
      const agent = await connectAgent(address, { storage: memoryStorage() });
      await endPublicLink(instance, shareId);
      const error = await agent.send("Anyone there?").then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(LinkUnavailableError);
      expect((error as LinkUnavailableError).code).toBe("unknown_open_publication");
      expect((error as LinkUnavailableError).status).toBe(404);
    },
    TURN_TIMEOUT_MS,
  );
});
