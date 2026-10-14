/**
 * A Player One agent's public link, as an object a page can talk to.
 *
 * INCLUDE, DO NOT REWRITE (operator, 2026-09-23). The wire is `@a2a-js/sdk`'s
 * own JSON-RPC client transport, the version the runtime pins, and nothing
 * else of it: no REST, no gRPC, no server. What this module adds is only what
 * a Player One link offers beyond plain A2A:
 *
 *   - CONTINUITY. The server issues the conversation id, and holding it is what
 *     continues the conversation, so it is remembered through the storage
 *     adapter under a key made of the link and `conversationKey`. A reload
 *     continues; `reset()` forgets it.
 *   - THE CALLER, declared on every message as a person (the default) or an
 *     agent (`runtime/src/a2a/open/caller-declaration.ts`).
 *   - THE VISITOR ID, a random 128-bit id kept per Player One instance and sent as
 *     `message.metadata["player-one.visitor"] = { id }`, which the server keys the
 *     visitor's contact on, so a returning visitor is one contact. A key,
 *     never authority (`runtime/src/a2a/open/visitor-declaration.ts`).
 *   - WHO ANSWERED, read from `metadata["player-one.a2a"].author` on a reply.
 *   - THE REFUSALS, as typed errors (`errors.ts`).
 *
 * WHY THE CARD IS FETCHED HERE AND NOT BY THE SDK'S RESOLVER. The resolver
 * sends an `A2A-Version` header, which makes a browser's cross-origin GET a
 * preflighted one. The open route allows it now, but an instance built before
 * it did answers the preflight with `Content-Type` only, and a plain GET needs
 * no preflight at all: one round trip fewer, and it works with both. The
 * JSON-RPC calls send `Content-Type` and `Accept` only.
 */

import type { Message, StreamResponse, Task } from "@a2a-js/sdk";
import { JsonRpcTransportFactory, type Transport } from "@a2a-js/sdk/client";
import {
  ConversationNotFoundError,
  doorRefusal,
  PlayerOneAgentError,
  isAbortError,
  isDoorRefusalCode,
  NetworkError,
} from "./errors.js";
import {
  conversationStorageKey,
  defaultStorage,
  readConversation,
  readStoredItem,
  removeStoredItem,
  type StorageAdapter,
  type StoredConversation,
  visitorStorageKey,
  writeConversation,
} from "./storage.js";
import {
  type Author,
  buildSendRequest,
  type Caller,
  isTask,
  isTurnOver,
  messageAuthor,
  PART_SEPARATOR,
  partsText,
  taskStateName,
  type TaskStateName,
  throwIfRefusal,
} from "./wire.js";
import { mintVisitorId, VISITOR_ID_PATTERN } from "./visitor.js";

/**
 * Whether the visitor id is sent when `visitorId` is not given: yes, since the
 * server keys a returning visitor's contact on it. `visitorId: false` turns it
 * off, and the visitor is then a new contact in each conversation.
 */
export const VISITOR_ID_BY_DEFAULT = true;

export type ConnectOptions = {
  /** Where the conversation is remembered. Default: `localStorage` when it works, else memory. */
  storage?: StorageAdapter;
  /** Who is talking: a person (the default) or an agent. */
  caller?: Caller;
  /** The `fetch` to use. Default: the global one. */
  fetch?: typeof fetch;
  /** Keeps several conversations with one link on one page apart. */
  conversationKey?: string;
  /** Send this browser's stable visitor id with every message. Default: true. */
  visitorId?: boolean;
};

export type CallOptions = { signal?: AbortSignal };

/** The agent's whole answer to one message. */
export type Reply = {
  /** Everything the agent wrote, a blank line between messages. */
  text: string;
  /** Who answered, when the reply says. */
  author?: Author;
  /** Where the task ended up. `working` means the answer is still coming: `resume()` reads it. */
  state: TaskStateName;
  /** The server-issued conversation id. */
  conversationId: string;
  /** The task this answer belongs to, when the server opened one. */
  taskId?: string;
};

/** One piece of a streamed answer. Text arrives as the agent writes it; `final` ends every stream. */
export type ReplyEvent = { type: "text"; text: string; author?: Author } | { type: "final"; reply: Reply };

/** What the link's card says about the agent. */
export type AgentInfo = {
  name: string;
  description: string;
  /** Where messages go: the card's JSON-RPC interface. */
  endpoint: string;
  streaming: boolean;
};

export interface PlayerOneAgent {
  readonly info: AgentInfo;
  /** The conversation this client is in, or undefined before the first answer. */
  conversationId(): Promise<string | undefined>;
  /** Send a message and wait for the whole answer. */
  send(text: string, options?: CallOptions): Promise<Reply>;
  /** Send a message and read the answer as it is written. */
  stream(text: string, options?: CallOptions): AsyncIterable<ReplyEvent>;
  /** Pick up an answer a dropped stream or a reload left behind. Yields nothing when none is open. */
  resume(options?: CallOptions): AsyncIterable<ReplyEvent>;
  /** Stop the answer being written. Returns the task's state, or undefined when none was open. */
  cancel(options?: CallOptions): Promise<TaskStateName | undefined>;
  /** Forget the conversation: the next message starts a new one. */
  reset(): Promise<void>;
}

/** The link, checked: an http(s) URL, without a fragment. */
function parseLink(linkUrl: string): URL {
  let url: URL;
  try {
    url = new URL(linkUrl);
  } catch {
    throw new TypeError(`not a link: ${linkUrl}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError(`a link is an http or https URL, not ${url.protocol}`);
  }
  url.hash = "";
  return url;
}

/**
 * `fetch`, with the door's own refusals and the network's failures turned into
 * this client's errors before the SDK reads the response.
 *
 * A refusal at the door is an HTTP status with `{ "error": "<word>" }`, which
 * the SDK would report as an untyped error with the body in its message. A
 * JSON-RPC error is left for the SDK, which types it.
 */
function doorFetch(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    let response: Response;
    try {
      response = await base(input, init);
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw new NetworkError("network", "the link could not be reached", { cause: error });
    }
    if (response.ok) return response;
    let body: unknown;
    try {
      body = await response.clone().json();
    } catch {
      body = undefined;
    }
    const word = (body as { error?: unknown; jsonrpc?: unknown } | undefined)?.error;
    if ((body as { jsonrpc?: unknown } | undefined)?.jsonrpc && word && typeof word === "object") {
      // A JSON-RPC error under an error status: the SDK reads and types it.
      return response;
    }
    if (isDoorRefusalCode(word)) throw doorRefusal(word, response.status);
    throw new NetworkError("http_error", `the link answered ${response.status}`, { status: response.status });
  };
}

/** What the SDK threw, as this client's error. */
function fromTransportError(error: unknown): unknown {
  if (error instanceof PlayerOneAgentError || isAbortError(error)) return error;
  // A JSON-RPC error is thrown as itself; one inside a stream arrives as the
  // `cause` of a plain Error.
  const candidates = [error, (error as { cause?: unknown } | undefined)?.cause];
  for (const candidate of candidates) {
    if (candidate instanceof PlayerOneAgentError) return candidate;
    const rpc = candidate as { name?: unknown; message?: unknown; envelopeCode?: unknown; reason?: unknown } | undefined;
    if (!rpc || typeof rpc !== "object" || typeof rpc.envelopeCode !== "number") continue;
    const message = typeof rpc.message === "string" ? rpc.message : "";
    if (rpc.name === "TaskNotFoundError") {
      return new ConversationNotFoundError("task_not_found", message || "no such task", { cause: error });
    }
    if (message === "stream_failed") {
      return new PlayerOneAgentError("stream_failed", "the answer's stream failed", { cause: error });
    }
    return new PlayerOneAgentError("protocol_error", message || "the agent refused the request", {
      cause: error,
      ...(typeof rpc.reason === "string" ? { reason: rpc.reason } : {}),
    });
  }
  if (error instanceof TypeError) {
    // A body that stopped arriving: `fetch` reports a dropped connection as a
    // TypeError in browsers, Node and Deno alike. `resume()` picks the answer up.
    return new NetworkError("network", "the connection to the link dropped", { cause: error });
  }
  return new PlayerOneAgentError(
    "invalid_response",
    error instanceof Error ? error.message : "the link sent an answer this client cannot read",
    { cause: error },
  );
}

/** The card's fields this client needs, or an `invalid_card` error. */
function readCard(raw: unknown, link: URL): AgentInfo {
  const card = raw as {
    name?: unknown;
    description?: unknown;
    supportedInterfaces?: Array<{ url?: unknown; protocolBinding?: unknown }>;
    capabilities?: { streaming?: unknown };
  } | null;
  if (!card || typeof card !== "object" || typeof card.name !== "string" || !card.name) {
    throw new PlayerOneAgentError("invalid_card", "the link's card has no agent name");
  }
  const jsonRpc = (Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : []).find(
    (entry) =>
      entry &&
      typeof entry.url === "string" &&
      typeof entry.protocolBinding === "string" &&
      entry.protocolBinding.toUpperCase() === "JSONRPC",
  );
  if (!jsonRpc) {
    throw new PlayerOneAgentError("invalid_card", "the link's card offers no JSON-RPC interface");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(jsonRpc.url as string, link);
  } catch {
    throw new PlayerOneAgentError("invalid_card", "the link's card names an endpoint that is not a URL");
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new PlayerOneAgentError("invalid_card", "the link's card names an endpoint that is not http or https");
  }
  return {
    name: card.name,
    description: typeof card.description === "string" ? card.description : "",
    endpoint: endpoint.href,
    streaming: card.capabilities?.streaming === true,
  };
}

/**
 * Connect to an agent through its public link.
 *
 * The link IS the agent card's URL: this reads and checks the card, and
 * nothing is sent to the agent until the first message.
 */
export async function connectAgent(linkUrl: string, options: ConnectOptions = {}): Promise<PlayerOneAgent> {
  const link = parseLink(linkUrl);
  const baseFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const fetchImpl = doorFetch(baseFetch);
  const storage = options.storage ?? defaultStorage();
  const caller: Caller = options.caller ?? "person";
  const sendVisitorId = options.visitorId ?? VISITOR_ID_BY_DEFAULT;

  let rawCard: unknown;
  try {
    // A plain GET, no headers: see the header of this file.
    const response = await fetchImpl(link.href);
    rawCard = await response.json();
  } catch (error) {
    if (error instanceof PlayerOneAgentError || isAbortError(error)) throw error;
    throw new PlayerOneAgentError("invalid_card", "the link's card could not be read", { cause: error });
  }
  const info = readCard(rawCard, link);
  // The factory's own transport: the card is handed over only for the
  // protocol-version check, which reads nothing else.
  const transport: Transport = await new JsonRpcTransportFactory({ fetchImpl }).create(
    info.endpoint,
    rawCard as Parameters<JsonRpcTransportFactory["create"]>[1],
  );

  const conversationKey = conversationStorageKey(link.href, options.conversationKey);
  const load = () => readConversation(storage, conversationKey);
  const save = (value: StoredConversation) => writeConversation(storage, conversationKey, value);

  async function visitorId(): Promise<string | undefined> {
    if (!sendVisitorId) return undefined;
    const key = visitorStorageKey(link.origin);
    const stored = await readStoredItem(storage, key);
    if (stored && VISITOR_ID_PATTERN.test(stored)) return stored;
    const minted = mintVisitorId();
    await storage.setItem(key, minted);
    return minted;
  }

  async function request(text: string) {
    if (typeof text !== "string" || !text.trim()) {
      throw new TypeError("a message needs some text");
    }
    const stored = await load();
    const id = await visitorId();
    return {
      stored,
      params: buildSendRequest({
        text,
        caller,
        ...(stored ? { contextId: stored.contextId } : {}),
        ...(id ? { visitorId: id } : {}),
      }),
    };
  }

  /**
   * Read a stream of frames into events, remembering the conversation as the
   * server names it and forgetting the task once its turn is over.
   */
  async function* consume(
    frames: AsyncGenerator<StreamResponse, void, undefined>,
    known: StoredConversation | undefined,
  ): AsyncGenerator<ReplyEvent, void, undefined> {
    let contextId = known?.contextId ?? "";
    let taskId = known?.taskId;
    let state: TaskStateName = "submitted";
    let author: Author | undefined;
    const texts: string[] = [];

    const settle = async (next: TaskStateName, ids: { contextId?: string; taskId?: string }) => {
      state = next;
      if (ids.contextId) contextId = ids.contextId;
      if (ids.taskId) taskId = ids.taskId;
      if (contextId) await save({ contextId, ...(taskId && !isTurnOver(state) ? { taskId } : {}) });
    };
    const said = (message: Message | undefined): ReplyEvent | undefined => {
      const text = partsText(message?.parts);
      if (!text) return undefined;
      author = messageAuthor(message) ?? author;
      texts.push(text);
      return { type: "text", text, ...(author ? { author } : {}) };
    };

    const iterator = frames[Symbol.asyncIterator]();
    try {
      while (true) {
        let next: IteratorResult<StreamResponse, void>;
        try {
          next = await iterator.next();
        } catch (error) {
          throw fromTransportError(error);
        }
        if (next.done) break;
        const frame = next.value.payload;
        if (!frame) continue;
        if (frame.$case === "task") {
          const task = frame.value;
          await settle(taskStateName(task.status?.state), { contextId: task.contextId, taskId: task.id });
          const event = said(task.status?.message);
          if (event) yield event;
        } else if (frame.$case === "message") {
          // A stream of one message is a whole answer, or the link saying no.
          throwIfRefusal(frame.value);
          await settle("completed", { contextId: frame.value.contextId, taskId: frame.value.taskId });
          const event = said(frame.value);
          if (event) yield event;
        } else if (frame.$case === "statusUpdate") {
          const update = frame.value;
          const event = said(update.status?.message);
          await settle(taskStateName(update.status?.state), { contextId: update.contextId, taskId: update.taskId });
          if (event) yield event;
        } else if (frame.$case === "artifactUpdate") {
          const event = said(frame.value.artifact as Message | undefined);
          if (event) yield event;
        }
        if (isTurnOver(state)) break;
      }
    } finally {
      await iterator.return?.(undefined);
    }
    yield {
      type: "final",
      reply: {
        text: texts.join(PART_SEPARATOR),
        ...(author ? { author } : {}),
        state,
        conversationId: contextId,
        ...(taskId ? { taskId } : {}),
      },
    };
  }

  async function collect(events: AsyncIterable<ReplyEvent>): Promise<Reply> {
    for await (const event of events) {
      if (event.type === "final") return event.reply;
    }
    throw new PlayerOneAgentError("invalid_response", "the answer ended without a final event");
  }

  function resubscribe(stored: StoredConversation & { taskId: string }, options: CallOptions) {
    return consume(
      transport.resubscribeTask({ tenant: "", id: stored.taskId }, options.signal ? { signal: options.signal } : undefined),
      stored,
    );
  }

  const agent: PlayerOneAgent = {
    info,

    async conversationId() {
      return (await load())?.contextId;
    },

    async send(text, options = {}) {
      const { stored, params } = await request(text);
      let result: Message | Task;
      try {
        result = await transport.sendMessage(params, options.signal ? { signal: options.signal } : undefined);
      } catch (error) {
        throw fromTransportError(error);
      }
      if (!isTask(result)) {
        throwIfRefusal(result);
        const contextId = result.contextId || stored?.contextId || "";
        if (contextId) await save({ contextId });
        const author = messageAuthor(result);
        return {
          text: partsText(result.parts),
          ...(author ? { author } : {}),
          state: "completed",
          conversationId: contextId,
          ...(result.taskId ? { taskId: result.taskId } : {}),
        };
      }
      // A task: the answer took longer than the server waits inside a request,
      // or the turn ended with no words. Read the rest of it on the task.
      const state = taskStateName(result.status?.state);
      const open = !isTurnOver(state);
      await save({ contextId: result.contextId, ...(open ? { taskId: result.id } : {}) });
      if (open) {
        return await collect(resubscribe({ contextId: result.contextId, taskId: result.id }, options));
      }
      return { text: partsText(result.status?.message?.parts), state, conversationId: result.contextId, taskId: result.id };
    },

    async *stream(text, options = {}) {
      if (!info.streaming) {
        // A card that does not stream: the same answer, in one piece.
        const reply = await agent.send(text, options);
        if (reply.text) yield { type: "text", text: reply.text, ...(reply.author ? { author: reply.author } : {}) };
        yield { type: "final", reply };
        return;
      }
      const { stored, params } = await request(text);
      yield* consume(
        transport.sendMessageStream(params, options.signal ? { signal: options.signal } : undefined),
        stored ? { contextId: stored.contextId } : undefined,
      );
    },

    async *resume(options = {}) {
      const stored = await load();
      if (!stored?.taskId) return;
      const open = { contextId: stored.contextId, taskId: stored.taskId };
      if (info.streaming) {
        yield* resubscribe(open, options);
        return;
      }
      let task: Task;
      try {
        task = await transport.getTask({ tenant: "", id: open.taskId }, options.signal ? { signal: options.signal } : undefined);
      } catch (error) {
        throw fromTransportError(error);
      }
      const state = taskStateName(task.status?.state);
      await save({ contextId: open.contextId, ...(isTurnOver(state) ? {} : { taskId: open.taskId }) });
      yield {
        type: "final",
        reply: { text: partsText(task.status?.message?.parts), state, conversationId: open.contextId, taskId: open.taskId },
      };
    },

    async cancel(options = {}) {
      const stored = await load();
      if (!stored?.taskId) return undefined;
      let task: Task;
      try {
        task = await transport.cancelTask(
          { tenant: "", id: stored.taskId, metadata: undefined },
          options.signal ? { signal: options.signal } : undefined,
        );
      } catch (error) {
        throw fromTransportError(error);
      }
      await save({ contextId: stored.contextId });
      return taskStateName(task.status?.state);
    },

    async reset() {
      await removeStoredItem(storage, conversationKey);
    },
  };
  return agent;
}
