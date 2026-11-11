import { zstdDecompressSync } from "node:zlib";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltInApiProvider } from "../../src/agents/pi-api-registry.js";
import { OPENAI_CODEX_REGISTRY_PROVIDER } from "../../src/catalog/register-curated-providers.js";
import type { ProtocolProxyModel } from "../../src/gateway/protocol-proxy-inference.js";
import { realCatalogue } from "./models.js";

// The ChatGPT backend as the endpoint's tests see it: the real Codex client
// (pi-ai's `openai-codex-responses`, the endpoint's fixed adapter) with the
// network replaced. Fetch answers as the backend would, over SSE, and records
// each request. A fake WebSocket stands in as a trap: the endpoint opens none,
// so the client's process-wide socket cache is never involved. No request
// leaves the process.

type Recorded = Record<string, string>;
export type SocketRecord = { url: string; headers: Recorded; frames: Array<Record<string, unknown>> };
export type FetchRecord = { url: string; headers: Headers; body: Record<string, unknown> };

export const CODEX = OPENAI_CODEX_REGISTRY_PROVIDER;
export const CODEX_URL = `${CODEX.baseUrl}/codex/responses`;
/** What the fake network saw. Replaced on every `installCodexNetwork`, so read them through the returned object. */
export type CodexNetwork = {
  sockets: SocketRecord[];
  fetches: FetchRecord[];
  /** Answer every request as a revoked sign-in would. */
  refuse: () => void;
  restore: () => void;
};

let sockets: SocketRecord[] = [];
let refuseRequests = false;

/** A WebSocket the endpoint must never open: it records the attempt and answers like the backend's socket would. */
class FakeCodexSocket {
  readyState = 0;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  private readonly record: SocketRecord;

  constructor(url: string, options?: { headers?: Recorded }) {
    this.record = { url, headers: { ...options?.headers }, frames: [] };
    sockets.push(this.record);
    queueMicrotask(() => {
      if (refuseRequests) {
        this.emit("error", { message: "handshake refused" });
        return;
      }
      this.readyState = 1;
      this.emit("open", {});
    });
  }

  addEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }

  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((listener) => listener !== fn),
    );
  }

  send(data: string): void {
    this.record.frames.push(JSON.parse(data) as Record<string, unknown>);
    const id = `resp_${sockets.length}`;
    queueMicrotask(() => {
      this.emit("message", { data: JSON.stringify({ type: "response.created", response: { id } }) });
      this.emit("message", {
        data: JSON.stringify({
          type: "response.completed",
          response: {
            id,
            status: "completed",
            output: [],
            usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
          },
        }),
      });
    });
  }

  close(): void {
    this.readyState = 3;
  }

  private emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

/** A ChatGPT access token: a JWT whose auth claim names the account, as ChatGPT issues it. */
export function chatGptToken(accountId: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "none" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
    "sig",
  ].join(".");
}

/** A resolved Codex row as `resolveProtocolProxyModel` hands it over: the real adapter and one account's sign-in. */
export function resolvedCodexRow(
  token: string,
  moved: Partial<Pick<Model<Api>, "provider" | "baseUrl">> = {},
): ProtocolProxyModel {
  const row = realCatalogue.recommended(CODEX.id);
  const stream = getBuiltInApiProvider(CODEX.api)?.stream;
  if (!stream) {
    throw new Error("the endpoint has no built-in Codex adapter");
  }
  const model = {
    id: row.id,
    name: row.id,
    provider: moved.provider ?? CODEX.id,
    api: CODEX.api,
    baseUrl: moved.baseUrl ?? CODEX.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 100_000,
    maxTokens: 1_000, // secret-scan-ok: model output limit
  } as Model<Api>;
  return { id: row.ref, model, apiKey: token, stream };
}

const COMPLETED_STREAM = [
  { type: "response.created", response: { id: "resp_1" } },
  {
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      output: [],
      usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
    },
  },
]
  .map((event) => `data: ${JSON.stringify(event)}\n\n`)
  .join("");

/** The request body as the backend would read it: the client compresses it with zstd when it can. */
function readBody(headers: Headers, body: unknown): Record<string, unknown> {
  const bytes = typeof body === "string" ? Buffer.from(body) : Buffer.from(body as Uint8Array);
  const plain = headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
  return JSON.parse(plain.toString("utf8")) as Record<string, unknown>;
}

/** Replaces fetch and WebSocket with the fake backend until `restore` is called. */
export function installCodexNetwork(): CodexNetwork {
  sockets = [];
  refuseRequests = false;
  const fetches: FetchRecord[] = [];
  const realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  const realFetch = globalThis.fetch;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeCodexSocket;
  globalThis.fetch = (async (input: unknown, init?: { headers?: HeadersInit; body?: unknown }) => {
    const headers = new Headers(init?.headers);
    fetches.push({ url: String(input), headers, body: readBody(headers, init?.body) });
    if (refuseRequests) {
      return new Response(
        JSON.stringify({ error: { code: "token_revoked", message: "Encountered invalidated oauth token for user" } }),
        { status: 401 },
      );
    }
    return new Response(COMPLETED_STREAM, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof globalThis.fetch;
  return {
    sockets,
    fetches,
    refuse: () => {
      refuseRequests = true;
    },
    restore: () => {
      (globalThis as { WebSocket?: unknown }).WebSocket = realWebSocket;
      globalThis.fetch = realFetch;
    },
  };
}
