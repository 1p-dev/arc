import { describe, expect, it } from "vitest";
import {
  connectAgent,
  ConversationNotFoundError,
  DOOR_REFUSAL_CODES,
  PlayerOneAgentError,
  LIMIT_REFUSAL_CODES,
  LimitReachedError,
  LinkUnavailableError,
  memoryStorage,
  NetworkError,
  type ReplyEvent,
} from "../src/index.js";
import {
  agentMessage,
  CARD,
  CONTEXT,
  door,
  fakeLink,
  jsonRpc,
  LINK,
  refusal,
  rpcError,
  said,
  sentMessage,
  settled,
  sse,
  task,
  TASK,
} from "./fake-link.js";

async function drain(events: AsyncIterable<ReplyEvent>): Promise<ReplyEvent[]> {
  const out: ReplyEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function refusalOf(attempt: () => Promise<unknown>): Promise<PlayerOneAgentError> {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof PlayerOneAgentError) return error;
    throw error;
  }
  throw new Error("expected a refusal and the call was answered");
}

describe("the card", () => {
  it("is read with a plain GET, so a browser on another origin needs no preflight", async () => {
    const link = fakeLink();
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    expect(agent.info).toEqual({
      name: "Shop assistant",
      description: "Answers questions about orders.",
      endpoint: LINK,
      streaming: true,
    });
    expect(link.gets).toHaveLength(1);
    expect(link.gets[0]!.url).toBe(LINK);
    // No headers at all: the SDK's resolver sends A2A-Version, which the open
    // route's CORS answer does not allow.
    expect(link.gets[0]!.init?.headers).toBeUndefined();
    expect(link.calls).toHaveLength(0);
  });

  it("drops a fragment from the link", async () => {
    const link = fakeLink();
    await connectAgent(`${LINK}#chat`, { fetch: link.fetch, storage: memoryStorage() });
    expect(link.gets[0]!.url).toBe(LINK);
  });

  it.each([
    ["no name", { ...CARD, name: "" }],
    ["no JSON-RPC interface", { ...CARD, supportedInterfaces: [{ url: LINK, protocolBinding: "GRPC" }] }],
    ["no interfaces at all", { ...CARD, supportedInterfaces: undefined }],
    ["an endpoint that is not http", { ...CARD, supportedInterfaces: [{ url: "ftp://x.example.com/", protocolBinding: "JSONRPC" }] }],
    ["not JSON", "<html>hello</html>"],
    ["not an object", 42],
  ])("refuses a card with %s", async (_label, card) => {
    const link = fakeLink([], card);
    const error = await refusalOf(() => connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() }));
    expect(error.code).toBe("invalid_card");
  });

  it("refuses a link that is not an http URL, before any request", async () => {
    const link = fakeLink();
    await expect(connectAgent("not a url", { fetch: link.fetch })).rejects.toBeInstanceOf(TypeError);
    await expect(connectAgent("javascript:alert(1)", { fetch: link.fetch })).rejects.toBeInstanceOf(TypeError);
    expect(link.gets).toHaveLength(0);
  });

  it("reports a card that cannot be fetched as a network error", async () => {
    const failing: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    const error = await refusalOf(() => connectAgent(LINK, { fetch: failing, storage: memoryStorage() }));
    expect(error).toBeInstanceOf(NetworkError);
    expect(error.code).toBe("network");
  });

  it("falls back to a blocking send when the card does not stream", async () => {
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))], {
      ...CARD,
      capabilities: { streaming: false },
    });
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const events = await drain(agent.stream("Hi"));
    expect(link.calls[0]!.method).toBe("SendMessage");
    expect(events.map((event) => event.type)).toEqual(["text", "final"]);
  });
});

describe("send", () => {
  it("sends the first message with no ids, declares a person, and remembers the conversation it is given", async () => {
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("We ship to Spain."))]);
    const storage = memoryStorage();
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    expect(await agent.conversationId()).toBeUndefined();

    const reply = await agent.send("Do you ship to Spain?");
    expect(reply).toEqual({
      text: "We ship to Spain.",
      author: { kind: "agent", name: "Shop assistant" },
      state: "completed",
      conversationId: CONTEXT,
      taskId: TASK,
    });

    const call = link.calls[0]!;
    expect(call.method).toBe("SendMessage");
    const message = sentMessage(call);
    expect(message.contextId).toBeUndefined();
    expect(message.taskId).toBeUndefined();
    expect(message.parts).toEqual([{ text: "Do you ship to Spain?" }]);
    expect(message.metadata).toEqual({
      "player-one.caller": { kind: "person" },
      "player-one.visitor": { id: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) },
    });
    // Nothing of the paired wire, and no blocking-off switch: the server waits.
    expect(JSON.stringify(call.params)).not.toContain("player-one.a2a");
    expect(call.params.configuration).toBeUndefined();
    expect(Object.keys(call.headers).sort()).toEqual(["accept", "content-type"]);
    expect(await agent.conversationId()).toBe(CONTEXT);
  });

  it("continues the conversation on the next message, and never names a task", async () => {
    const link = fakeLink([
      (call) => jsonRpc(call.id, agentMessage("Yes.")),
      (call) => jsonRpc(call.id, agentMessage("Three days.")),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    await agent.send("Do you ship to Spain?");
    await agent.send("How long?");
    expect(sentMessage(link.calls[1]!).contextId).toBe(CONTEXT);
    expect(sentMessage(link.calls[1]!).taskId).toBeUndefined();
  });

  it("declares an agent when told to", async () => {
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello, agent."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage(), caller: "agent" });
    await agent.send("Hello");
    expect(sentMessage(link.calls[0]!).metadata?.["player-one.caller"]).toEqual({ kind: "agent" });
  });

  it("reads the rest of an answer that outlasted the request on the task", async () => {
    const link = fakeLink([
      (call) => jsonRpc(call.id, { task: task("TASK_STATE_WORKING") }),
      (call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, said("Still thinking..."), said("Done."), settled()]),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const reply = await agent.send("A hard question");
    expect(link.calls.map((call) => call.method)).toEqual(["SendMessage", "SubscribeToTask"]);
    expect(link.calls[1]!.params).toEqual({ id: TASK });
    expect(reply.text).toBe("Still thinking...\n\nDone.");
    expect(reply.state).toBe("completed");
    // Nothing is left open once the turn is over.
    expect(await agent.resume()[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
  });

  it("returns a task that ended with no words as its state", async () => {
    const link = fakeLink([(call) => jsonRpc(call.id, { task: task("TASK_STATE_FAILED") })]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const reply = await agent.send("Hello");
    expect(reply).toEqual({ text: "", state: "failed", conversationId: CONTEXT, taskId: TASK });
  });

  it("refuses an empty message before sending anything", async () => {
    const link = fakeLink();
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    await expect(agent.send("   ")).rejects.toBeInstanceOf(TypeError);
    expect(link.calls).toHaveLength(0);
  });
});

describe("stream", () => {
  it("yields each message as it is written, then one final event, and skips keep-alives", async () => {
    const link = fakeLink([
      (call) => sse(call.id, [{ task: task("TASK_STATE_SUBMITTED") }, said("Let me look."), said("It shipped today."), settled()]),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const events = await drain(agent.stream("Where is my order?"));

    expect(link.calls[0]!.method).toBe("SendStreamingMessage");
    expect(link.calls[0]!.accept).toBe("text/event-stream");
    const author = { kind: "agent", name: "Shop assistant" };
    expect(events).toEqual([
      { type: "text", text: "Let me look.", author },
      { type: "text", text: "It shipped today.", author },
      {
        type: "final",
        reply: {
          text: "Let me look.\n\nIt shipped today.",
          author,
          state: "completed",
          conversationId: CONTEXT,
          taskId: TASK,
        },
      },
    ]);
    expect(await agent.conversationId()).toBe(CONTEXT);
  });

  it("ends with a working final when the stream stops before the turn does", async () => {
    const link = fakeLink([(call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, said("Part one.")])]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const events = await drain(agent.stream("Tell me everything"));
    const last = events.at(-1)!;
    expect(last.type === "final" && last.reply.state).toBe("working");
  });

  it("gives a stream with no author none, rather than inventing one", async () => {
    const bare = { statusUpdate: { taskId: TASK, contextId: CONTEXT, status: { state: "TASK_STATE_WORKING", message: { messageId: "x", role: "ROLE_AGENT", parts: [{ text: "Hi." }] } } } };
    const link = fakeLink([(call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, bare, settled()])]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    const events = await drain(agent.stream("Hello"));
    expect(events[0]).toEqual({ type: "text", text: "Hi." });
    const last = events.at(-1)!;
    expect(last.type === "final" && "author" in last.reply).toBe(false);
  });
});

describe("continuity", () => {
  it("continues after a reload, and keeps conversations with different keys apart", async () => {
    const storage = memoryStorage();
    const first = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const before = await connectAgent(LINK, { fetch: first.fetch, storage });
    await before.send("Hi");

    // A reload: a new client, the same storage.
    const second = fakeLink([(call) => jsonRpc(call.id, agentMessage("Welcome back."))]);
    const after = await connectAgent(LINK, { fetch: second.fetch, storage });
    expect(await after.conversationId()).toBe(CONTEXT);
    await after.send("Me again");
    expect(sentMessage(second.calls[0]!).contextId).toBe(CONTEXT);

    const other = await connectAgent(LINK, { fetch: second.fetch, storage, conversationKey: "support" });
    expect(await other.conversationId()).toBeUndefined();
  });

  it("keeps the open task through a reload, so the answer can be picked up", async () => {
    const storage = memoryStorage();
    const first = fakeLink([(call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, said("Part one.")], { dropAfter: true })]);
    const before = await connectAgent(LINK, { fetch: first.fetch, storage });
    const seen: ReplyEvent[] = [];
    const dropped = await refusalOf(async () => {
      for await (const event of before.stream("Tell me a story")) seen.push(event);
    });
    expect(dropped).toBeInstanceOf(NetworkError);
    expect(dropped.code).toBe("network");
    expect(seen).toEqual([{ type: "text", text: "Part one.", author: { kind: "agent", name: "Shop assistant" } }]);

    const second = fakeLink([(call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, said("Part two."), settled()])]);
    const after = await connectAgent(LINK, { fetch: second.fetch, storage });
    const events = await drain(after.resume());
    expect(second.calls[0]!.method).toBe("SubscribeToTask");
    expect(second.calls[0]!.params).toEqual({ id: TASK });
    const last = events.at(-1)!;
    expect(last.type === "final" && last.reply).toMatchObject({ text: "Part two.", state: "completed" });
    // Settled, so nothing is open any more.
    expect(await drain(after.resume())).toEqual([]);
    expect(second.calls).toHaveLength(1);
  });

  it("forgets the conversation on reset, so the next message starts a new one", async () => {
    const storage = memoryStorage();
    const link = fakeLink([
      (call) => jsonRpc(call.id, agentMessage("Hello.")),
      (call) => jsonRpc(call.id, agentMessage("Hello, stranger.")),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await agent.send("Hi");
    await agent.reset();
    expect(await agent.conversationId()).toBeUndefined();
    await agent.send("Hi again");
    expect(sentMessage(link.calls[1]!).contextId).toBeUndefined();
    // And a reload after the reset starts fresh too.
    const reloaded = await connectAgent(LINK, { fetch: link.fetch, storage });
    expect(await reloaded.conversationId()).toBe(CONTEXT);
  });

  it("treats damaged storage as no conversation rather than failing", async () => {
    const storage = memoryStorage();
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage, conversationKey: "k" });
    await agent.send("Hi");
    const key = "player-one-web-sdk/v1/conversation/k/" + LINK;
    expect(JSON.parse(String(await storage.getItem(key)))).toEqual({ contextId: CONTEXT });
    await storage.setItem(key, "{not json");
    expect(await agent.conversationId()).toBeUndefined();
  });

  it("works with an asynchronous storage adapter", async () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: async (key: string) => items.get(key) ?? null,
      setItem: async (key: string, value: string) => void items.set(key, value),
      removeItem: async (key: string) => void items.delete(key),
    };
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await agent.send("Hi");
    expect(await agent.conversationId()).toBe(CONTEXT);
  });
});

describe("the visitor id", () => {
  it("is on by default, since the server keys a returning visitor's contact on it", async () => {
    const storage = memoryStorage();
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await agent.send("Hi");
    const sent = sentMessage(link.calls[0]!).metadata?.["player-one.visitor"] as { id: string } | undefined;
    expect(sent?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await storage.getItem("player-one-web-sdk/v1/visitor/https://agents.example.com")).toBe(sent?.id);
  });

  it("is neither minted nor sent when turned off", async () => {
    const storage = memoryStorage();
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage, visitorId: false });
    await agent.send("Hi");
    expect(sentMessage(link.calls[0]!).metadata?.["player-one.visitor"]).toBeUndefined();
    expect(await storage.getItem("player-one-web-sdk/v1/visitor/https://agents.example.com")).toBeNull();
  });

  it("is minted once, kept per Player One instance, and sent on every message", async () => {
    const storage = memoryStorage();
    const link = fakeLink([
      (call) => jsonRpc(call.id, agentMessage("Hello.")),
      (call) => jsonRpc(call.id, agentMessage("Hello again.")),
      (call) => sse(call.id, [agentMessage("Hi from the other chat.")]),
      (call) => jsonRpc(call.id, agentMessage("Hello, other link.")),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage, visitorId: true });
    await agent.send("Hi");
    const id = (sentMessage(link.calls[0]!).metadata?.["player-one.visitor"] as { id: string }).id;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await storage.getItem("player-one-web-sdk/v1/visitor/https://agents.example.com")).toBe(id);

    // After a reload, and in another conversation on the same instance: the same id.
    const reloaded = await connectAgent(LINK, { fetch: link.fetch, storage, visitorId: true });
    await reloaded.send("Me again");
    const other = await connectAgent(LINK, { fetch: link.fetch, storage, visitorId: true, conversationKey: "b" });
    await drain(other.stream("Hi"));
    for (const call of link.calls.slice(0, 3)) {
      expect(sentMessage(call).metadata?.["player-one.visitor"]).toEqual({ id });
      expect(sentMessage(call).metadata?.["player-one.caller"]).toEqual({ kind: "person" });
    }

    // Another link on the same instance shares it; the key is the origin.
    const sibling = await connectAgent("https://agents.example.com/__a2a__/open/tok_other", {
      fetch: link.fetch,
      storage,
      visitorId: true,
    });
    await sibling.send("Hello");
    expect(sentMessage(link.calls[3]!).metadata?.["player-one.visitor"]).toEqual({ id });
  });

  it("replaces a stored value that is not an id it could have minted", async () => {
    const storage = memoryStorage();
    await storage.setItem("player-one-web-sdk/v1/visitor/https://agents.example.com", "../../etc");
    const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage, visitorId: true });
    await agent.send("Hi");
    const id = (sentMessage(link.calls[0]!).metadata?.["player-one.visitor"] as { id: string }).id;
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("is different for two browsers", async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const link = fakeLink([(call) => jsonRpc(call.id, agentMessage("Hello."))]);
      const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage(), visitorId: true });
      await agent.send("Hi");
      ids.add((sentMessage(link.calls[0]!).metadata?.["player-one.visitor"] as { id: string }).id);
    }
    expect(ids.size).toBe(20);
  });
});

describe("refusals", () => {
  it.each(LIMIT_REFUSAL_CODES)("maps the %s limit, said as a message, on send and on stream", async (code) => {
    const notice = `The operator's words for ${code}.`;
    const storage = memoryStorage();
    const link = fakeLink([
      (call) => jsonRpc(call.id, agentMessage("Hello.")),
      (call) => jsonRpc(call.id, refusal(code, notice, CONTEXT)),
      (call) => sse(call.id, [refusal(code, notice, CONTEXT)]),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await agent.send("Hi");

    const onSend = await refusalOf(() => agent.send("Again"));
    expect(onSend).toBeInstanceOf(LimitReachedError);
    expect(onSend.code).toBe(code);
    expect(onSend.notice).toBe(notice);

    const onStream = await refusalOf(() => drain(agent.stream("And again")));
    expect(onStream).toBeInstanceOf(LimitReachedError);
    expect(onStream.code).toBe(code);
    expect(onStream.notice).toBe(notice);

    // The conversation is not destroyed by a limit.
    expect(await agent.conversationId()).toBe(CONTEXT);
  });

  it("stores nothing when a first message is refused", async () => {
    const link = fakeLink([(call) => jsonRpc(call.id, refusal("daily_allowance", "Try tomorrow."))]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    await expect(agent.send("Hi")).rejects.toBeInstanceOf(LimitReachedError);
    expect(await agent.conversationId()).toBeUndefined();
  });

  it.each(DOOR_REFUSAL_CODES.map((code) => [code, code === "unknown_open_publication" ? 404 : code === "body_too_large" ? 413 : 400]))(
    "maps the door's %s",
    async (code, status) => {
      const link = fakeLink([door(status, code), door(status, code)]);
      const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
      const onSend = await refusalOf(() => agent.send("Hi"));
      expect(onSend.code).toBe(code);
      expect(onSend.status).toBe(status);
      const onStream = await refusalOf(() => drain(agent.stream("Hi")));
      expect(onStream.code).toBe(code);
      if (code === "unknown_open_publication") {
        // Suspended, rotated, closed and never there: one answer, one class.
        expect(onSend).toBeInstanceOf(LinkUnavailableError);
        expect(onStream).toBeInstanceOf(LinkUnavailableError);
      }
    },
  );

  it("maps an unknown conversation to task_not_found, on send, on a refused stream and inside one", async () => {
    const link = fakeLink([
      (call) => rpcError(call.id, -32001, "no such task"),
      // The route answers a stream refused at its first frame as plain JSON.
      (call) => rpcError(call.id, -32001, "no such task"),
      (call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }], { errorAtEnd: { code: -32001, message: "no such task" } }),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    for (const attempt of [() => agent.send("Hi"), () => drain(agent.stream("Hi")), () => drain(agent.stream("Hi"))]) {
      const error = await refusalOf(attempt);
      expect(error).toBeInstanceOf(ConversationNotFoundError);
      expect(error.code).toBe("task_not_found");
    }
  });

  it("maps the route's stream_failed and any other A2A error", async () => {
    const link = fakeLink([
      (call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }], { errorAtEnd: { code: -32603, message: "stream_failed" } }),
      (call) => rpcError(call.id, -32004, "this endpoint does not enumerate tasks"),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    expect((await refusalOf(() => drain(agent.stream("Hi")))).code).toBe("stream_failed");
    const other = await refusalOf(() => agent.send("Hi"));
    expect(other.code).toBe("protocol_error");
    expect(other.reason).toBe("UNSUPPORTED_OPERATION");
  });

  it("maps a network failure and a status nothing explains", async () => {
    let calls = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (!init?.method || init.method === "GET") return new Response(JSON.stringify(CARD), { status: 200 });
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed");
      return new Response("<html>Bad gateway</html>", { status: 502 });
    };
    const agent = await connectAgent(LINK, { fetch: flaky, storage: memoryStorage() });
    const offline = await refusalOf(() => agent.send("Hi"));
    expect(offline).toBeInstanceOf(NetworkError);
    expect(offline.code).toBe("network");
    const proxy = await refusalOf(() => agent.send("Hi"));
    expect(proxy).toBeInstanceOf(NetworkError);
    expect(proxy.code).toBe("http_error");
    expect(proxy.status).toBe(502);
  });

  it("passes a caller's abort through as it is", async () => {
    const aborting: typeof fetch = async (input, init) => {
      if (!init?.method || init.method === "GET") return new Response(JSON.stringify(CARD), { status: 200 });
      init.signal?.throwIfAborted();
      throw new Error("unreachable");
    };
    const agent = await connectAgent(LINK, { fetch: aborting, storage: memoryStorage() });
    const controller = new AbortController();
    controller.abort();
    await expect(agent.send("Hi", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("cancel", () => {
  it("cancels the open task and forgets it, keeping the conversation", async () => {
    const storage = memoryStorage();
    const link = fakeLink([
      (call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }, said("Working on it.")]),
      (call) => jsonRpc(call.id, task("TASK_STATE_CANCELED")),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await drain(agent.stream("Write me an essay"));
    expect(await agent.cancel()).toBe("canceled");
    expect(link.calls[1]!.method).toBe("CancelTask");
    expect(link.calls[1]!.params).toEqual({ id: TASK });
    expect(await agent.conversationId()).toBe(CONTEXT);
    // Nothing open now: neither cancel nor resume asks the server again.
    expect(await agent.cancel()).toBeUndefined();
    expect(await drain(agent.resume())).toEqual([]);
    expect(link.calls).toHaveLength(2);
  });

  it("asks nothing when no answer is being written", async () => {
    const link = fakeLink();
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage: memoryStorage() });
    expect(await agent.cancel()).toBeUndefined();
    expect(link.calls).toHaveLength(0);
  });

  it("maps a refused cancel", async () => {
    const storage = memoryStorage();
    const link = fakeLink([
      (call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }]),
      (call) => rpcError(call.id, -32001, "no such task"),
    ]);
    const agent = await connectAgent(LINK, { fetch: link.fetch, storage });
    await drain(agent.stream("Hi"));
    const error = await refusalOf(() => agent.cancel());
    expect(error).toBeInstanceOf(ConversationNotFoundError);
  });
});

describe("resume without streaming", () => {
  it("reads the task's state when the card does not stream", async () => {
    const storage = memoryStorage();
    const streaming = fakeLink([(call) => sse(call.id, [{ task: task("TASK_STATE_WORKING") }])]);
    const first = await connectAgent(LINK, { fetch: streaming.fetch, storage });
    await drain(first.stream("Hi"));

    const plain = fakeLink([(call) => jsonRpc(call.id, task("TASK_STATE_COMPLETED"))], {
      ...CARD,
      capabilities: { streaming: false },
    });
    const second = await connectAgent(LINK, { fetch: plain.fetch, storage });
    const events = await drain(second.resume());
    expect(plain.calls[0]!.method).toBe("GetTask");
    expect(events).toEqual([
      { type: "final", reply: { text: "", state: "completed", conversationId: CONTEXT, taskId: TASK } },
    ]);
  });
});
