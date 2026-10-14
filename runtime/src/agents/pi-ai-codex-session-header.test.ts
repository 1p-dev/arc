import type { Context, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel } from "../../test/helpers/models.js";
import { CODEX_SESSION_HEADER_PATCH, piAiPatchApplied } from "./pi-ai-patch-state.test-support.js";
import { streamSimple } from "./pi-api-registry.js";

// Covers the postinstall patch "codex session header follows the prompt cache
// key" (scripts/patch-pi-ai-oauth-urls.mjs), #849.
//
// The runtime gives every chat of an agent one prompt_cache_key, but pi set the
// Codex `session-id` header from the chat's own session id, and the second new
// chat on mai still read 0 of 30,313 prompt tokens from the cache. The official
// Codex client keeps `session-id` equal to the cache key and names the thread
// in `thread-id` and `x-client-request-id` (codex-rs/core/src/client.rs; the
// inherited_cache handshake case in client_tests.rs, openai/codex 4b1c0c30dabd).
//
// These run against this tree's pi-ai, so they skip where the patch has not
// been installed yet (a lane worktree's shared node_modules). CI installs fresh.

const PATCHED = piAiPatchApplied(CODEX_SESSION_HEADER_PATCH);
const MODEL_ID = fixtureModel("api-flagship").id;

type Recorded = Record<string, string>;
let socketHeaders: Recorded[] = [];
let sseHeaders: Recorded = {};

/** Just enough of a Codex WebSocket: it opens, takes one request and completes it. */
class FakeWebSocket {
  readyState = 0;
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  constructor(_url: string, options?: { headers?: Recorded }) {
    socketHeaders.push({ ...options?.headers });
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", {});
    });
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((listener) => listener !== fn),
    );
  }
  private emit(type: string, event: unknown) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
  send() {
    const id = `resp_${socketHeaders.length}`;
    queueMicrotask(() => {
      for (const event of [
        { type: "response.created", response: { id, status: "in_progress" } },
        {
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [],
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 } },
          },
        },
      ]) {
        this.emit("message", { data: JSON.stringify(event) });
      }
    });
  }
  close() {
    this.readyState = 3;
  }
}

function codexToken(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }),
    "sig",
  ].join(".");
}

const model = {
  id: MODEL_ID,
  name: MODEL_ID,
  api: "openai-codex-responses",
  provider: "openai-codex",
  baseUrl: "https://chatgpt.com/backend-api",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000, // secret-scan-ok: model output limit
} as unknown as Model<"openai-codex-responses">;

const context = {
  systemPrompt: "sys",
  messages: [{ role: "user", content: "hi", timestamp: 1 }],
  tools: [],
} as unknown as Context;

/** The agent key, as the runtime's prompt-cache wrapper writes it. */
function withCacheKey(key: string) {
  return (body: unknown) => {
    const payload = body as Record<string, unknown>;
    if (typeof payload.prompt_cache_key === "string") {
      payload.prompt_cache_key = key;
    }
  };
}

async function send(sessionId: string, options: Record<string, unknown>): Promise<Recorded> {
  const stream = streamSimple(model as never, context, {
    apiKey: codexToken(),
    sessionId,
    ...options,
  } as never);
  await stream.result();
  return options.transport === "sse" ? sseHeaders : (socketHeaders.at(-1) ?? {});
}

const cacheHeaders = (headers: Recorded) => ({
  "session-id": headers["session-id"],
  "thread-id": headers["thread-id"],
  "x-client-request-id": headers["x-client-request-id"],
});

describe.skipIf(!PATCHED)("pi-ai's Codex session-id header follows the prompt cache key", () => {
  let realWebSocket: unknown;
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    socketHeaders = [];
    sseHeaders = {};
    realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { headers?: Headers }) => {
      sseHeaders = {};
      init?.headers?.forEach?.((value, key) => {
        sseHeaders[key] = value;
      });
      return new Response(JSON.stringify({ error: { message: "captured" } }), { status: 400 });
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    (globalThis as { WebSocket?: unknown }).WebSocket = realWebSocket;
    globalThis.fetch = realFetch;
  });

  it("sends the shared key as session-id on the WebSocket, and names each chat in thread-id", async () => {
    const chatA = await send("chat-a", { onPayload: withCacheKey("player-one-agent-key") });
    const chatB = await send("chat-b", { onPayload: withCacheKey("player-one-agent-key") });
    expect(cacheHeaders(chatA)).toEqual({
      "session-id": "player-one-agent-key",
      "thread-id": "chat-a",
      "x-client-request-id": "chat-a",
    });
    expect(cacheHeaders(chatB)).toEqual({
      "session-id": "player-one-agent-key",
      "thread-id": "chat-b",
      "x-client-request-id": "chat-b",
    });
  });

  it("does the same over SSE", async () => {
    const headers = await send("chat-c", { onPayload: withCacheKey("player-one-agent-key"), transport: "sse" });
    expect(cacheHeaders(headers)).toEqual({
      "session-id": "player-one-agent-key",
      "thread-id": "chat-c",
      "x-client-request-id": "chat-c",
    });
  });

  it("keeps pi's headers when the key is the chat's own, and sends none without a key", async () => {
    expect(cacheHeaders(await send("chat-d", {}))).toEqual({
      "session-id": "chat-d",
      "thread-id": undefined,
      "x-client-request-id": "chat-d",
    });
    expect(cacheHeaders(await send("chat-e", { cacheRetention: "none", transport: "sse" }))).toEqual({
      "session-id": undefined,
      "thread-id": undefined,
      "x-client-request-id": undefined,
    });
  });
});

// Named in the run's output only where the patch is absent, so a patched tree
// never lists it.
if (!PATCHED) {
  describe("pi-ai's Codex session-id header patch", () => {
    it.skip("SKIPPED: this tree's pi-ai lacks the patch (a lane worktree's shared node_modules); postinstall applies it, and CI runs these", () => {});
  });
}
