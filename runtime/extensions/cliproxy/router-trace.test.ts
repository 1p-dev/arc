import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeUsageDb, getUsageDb, setUsageDbPathForTests } from "../../src/gateway/usage-db/database.js";
import { recordSessionTurn } from "../../src/gateway/usage-db/session-turns.js";
import { createCliProxyStreamWrapper } from "./src/stream-wrappers.js";

// Router plan B-5c: a fake CLIProxyAPI answers a streamed turn with the
// X-CPA-TRACE-ID header, the turn runs through the real cliproxy stream wrapper
// and pi-ai's own wire code, and the turn's usage.db row names the account.

const AUTH_INDEX = "3f9a0c4e5b7d1e2a";
const REQUEST_ID = "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c";
const TRACE = `20261130215959-${AUTH_INDEX}-${REQUEST_ID}`;
const FAKE_CLIENT_KEY = "fake-router-client-key"; // secret-scan-ok: a fake router's stand-in key

type FakeRouter = { root: string; paths: string[]; close: () => Promise<void> };

function sse(events: Array<{ event?: string; data: unknown }>): string {
  return events
    .map(
      ({ event, data }) =>
        `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`,
    )
    .join("");
}

const ANTHROPIC_BODY = sse([
  {
    event: "message_start",
    data: {
      type: "message_start",
      message: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 12, output_tokens: 1 },
      },
    },
  },
  {
    event: "content_block_start",
    data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  },
  {
    event: "content_block_delta",
    data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  },
  { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
  {
    event: "message_delta",
    data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  },
  { event: "message_stop", data: { type: "message_stop" } },
]);

const COMPLETIONS_BODY = sse([
  {
    data: {
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      model: "gpt-6",
      choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
    },
  },
  {
    data: {
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      model: "gpt-6",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  },
  {
    data: {
      id: "chatcmpl-fake",
      object: "chat.completion.chunk",
      model: "gpt-6",
      choices: [],
      usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    },
  },
  { data: "[DONE]" },
]);

async function startFakeRouter(trace: string | undefined): Promise<FakeRouter> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = req.url ?? "/";
      paths.push(`${req.method} ${url}`);
      const body =
        url === "/v1/messages" ? ANTHROPIC_BODY : url === "/v1/chat/completions" ? COMPLETIONS_BODY : undefined;
      if (!body) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        ...(trace === undefined ? {} : { "X-CPA-TRACE-ID": trace }),
      });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected a TCP address");
  }
  return {
    root: `http://127.0.0.1:${address.port}`,
    paths,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const WIRES = [
  { api: "anthropic-messages", id: "claude-opus-5-5", base: (root: string) => root, path: "POST /v1/messages" },
  { api: "openai-completions", id: "gpt-6", base: (root: string) => `${root}/v1`, path: "POST /v1/chat/completions" },
] as const;

function modelFor(wire: (typeof WIRES)[number], root: string): Parameters<StreamFn>[0] {
  return {
    id: wire.id,
    name: wire.id,
    api: wire.api,
    provider: "cliproxy",
    baseUrl: wire.base(root),
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 1024,
  } as Parameters<StreamFn>[0];
}

const context = {
  messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
} as Parameters<StreamFn>[1];

let directory = "";
const routers: FakeRouter[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "cliproxy-trace-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
});

afterEach(async () => {
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
  await Promise.all(routers.splice(0).map((router) => router.close()));
});

async function runTurn(wire: (typeof WIRES)[number], trace: string | undefined) {
  const router = await startFakeRouter(trace);
  routers.push(router);
  const wrapped = createCliProxyStreamWrapper(undefined);
  const stream = await wrapped(modelFor(wire, router.root), context, {
    apiKey: FAKE_CLIENT_KEY, // secret-scan-ok: fake key constant
    sessionId: "agent:main:main",
  });
  const events: Array<{ type?: string; message?: Record<string, unknown> }> = [];
  for await (const event of stream as AsyncIterable<{ type?: string; message?: Record<string, unknown> }>) {
    events.push(event);
  }
  const message = (await stream.result()) as unknown as Record<string, unknown>;
  return { router, events, message };
}

function rowFor(messageId: string) {
  return getUsageDb()
    .prepare(
      "SELECT source, model, input_tokens, output_tokens, router_auth_index, router_request_id FROM usage_events WHERE event_key = ?",
    )
    .get(`turn:${messageId}`);
}

describe("cliproxy turn records which router account served it", () => {
  it.each(WIRES)("$api: the header reaches the turn's usage.db row", async (wire) => {
    const { router, events, message } = await runTurn(wire, TRACE);
    expect(router.paths).toEqual([wire.path]);
    expect(message.stopReason).toBe("stop");
    expect(message.routerTrace).toEqual({ authIndex: AUTH_INDEX, requestId: REQUEST_ID });
    expect(events.find((event) => event.type === "done")?.message?.routerTrace).toEqual({
      authIndex: AUTH_INDEX,
      requestId: REQUEST_ID,
    });
    // Nothing of the header beyond the two parts is kept.
    expect(JSON.stringify(message)).not.toContain("20261130215959");

    // The transcript stores the message as JSON; the recorder reads it back from there.
    const persisted = JSON.parse(JSON.stringify(message)) as unknown;
    expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId: `m-${wire.api}`, message: persisted })).toBe(
      true,
    );
    expect(rowFor(`m-${wire.api}`)).toEqual({
      source: "session-turn",
      model: wire.id,
      input_tokens: 12,
      output_tokens: 2,
      router_auth_index: AUTH_INDEX,
      router_request_id: REQUEST_ID,
    });
  });

  it.each(WIRES)("$api: no header or a bad one leaves the row's account empty", async (wire) => {
    for (const [index, trace] of [undefined, "not-a-trace"].entries()) {
      const { message } = await runTurn(wire, trace);
      expect(message).not.toHaveProperty("routerTrace");
      const messageId = `m-${wire.api}-${index}`;
      expect(recordSessionTurn({ sessionKey: "agent:main:main", messageId, message })).toBe(true);
      expect(rowFor(messageId)).toMatchObject({ router_auth_index: null, router_request_id: null });
    }
  });
});
