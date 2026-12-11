import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import v8 from "node:v8";
import vm from "node:vm";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnthropicMessagesForward } from "../../extensions/anthropic-subscription/messages-forward.js";
import { ANTHROPIC_OAUTH_PREAMBLE } from "../../extensions/anthropic-subscription/oauth-wire.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { ProviderMessagesForward } from "../plugins/types.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

const inference = vi.hoisted(() => ({ list: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
const forwardState = vi.hoisted(() => ({ hook: undefined as ProviderMessagesForward | undefined }));
const accounts = vi.hoisted(() => ({ list: [] as Array<{ profileId?: string; apiKey: string; isProbe?: boolean }> }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
vi.mock("./protocol-proxy-account-walk.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./protocol-proxy-account-walk.js")>();
  return {
    ...actual,
    createAccountWalk: () => {
      let index = 0;
      return {
        next: async () => (index < accounts.list.length ? { isProbe: false, ...accounts.list[index++] } : undefined),
        attempts: () => index,
        store: { version: 1, profiles: {} },
        agentDir: "/test/agent",
        liftRestriction: () => {},
      };
    },
  };
});
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
  return {
    ...actual,
    readProviderAccountLimitWithPlugin: () => undefined,
    resolveProviderMessagesForward: () => forwardState.hook,
  };
});
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

function runGc(): void {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  gc();
}

async function settleAndGc(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    runGc();
  }
}

function anthropicModel(): Model<"anthropic-messages"> {
  return {
    provider: "anthropic",
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.example",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    contextWindow: 200_000,
    maxTokens: 64_000,
  } as Model<"anthropic-messages">;
}

const claude = {
  id: "anthropic/claude-sonnet-4-6",
  model: anthropicModel(),
  apiKey: "upstream-secret", // secret-scan-ok: test fixture
  stream: vi.fn(),
};

const OAUTH = "sk-ant-oat01-subscription"; // secret-scan-ok: test fixture
const MESSAGE_REPLY = JSON.stringify({
  id: "msg_1",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 10, output_tokens: 2 },
});

function makeReq(raw: string, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(raw);
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & {
  chunks: Buffer[];
  settled: Promise<void>;
};

function makeRes(onFirstChunk?: () => void): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | number | string[]>();
  let headersSent = false;
  let notifiedFirst = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const writable = new Writable({
    write(chunk, _enc, cb) {
      headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (!notifiedFirst) {
        notifiedFirst = true;
        onFirstChunk?.();
      }
      cb();
    },
    final(cb) {
      headersSent = true;
      resolveSettled();
      cb();
    },
  });
  return Object.assign(writable, {
    statusCode: 200,
    chunks,
    settled,
    get headersSent() {
      return headersSent;
    },
    setHeader(name: string, value: string | number | string[]) {
      headerMap.set(name.toLowerCase(), value);
      return this;
    },
    getHeader(name: string) {
      return headerMap.get(name.toLowerCase());
    },
    removeHeader(name: string) {
      headerMap.delete(name.toLowerCase());
    },
  }) as unknown as FakeRes;
}

let tempDir: string;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "p1-strict-retention-"));
  setPlayerOneDbPathForTests(join(tempDir, "1p.db"));
  setUsageDbPathForTests(join(tempDir, "usage.db"));
  inference.list.mockReset().mockResolvedValue([claude]);
  forwardState.hook = buildAnthropicMessagesForward();
  accounts.list = [{ profileId: "anthropic:default", apiKey: "sk-ant-api03-test" }]; // secret-scan-ok: test fixture
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  closeUsageDb();
  closePlayerOneDb();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("strict Anthropic proxy: pass-through parsing and buffer release", () => {
  it("skips full JSON.parse on unmodified API-key pass-through and forwards exact raw bytes", async () => {
    let sentBody = "";
    globalThis.fetch = vi.fn(async (_url, init) => {
      sentBody = typeof init?.body === "string" ? init.body : "";
      return new Response(MESSAGE_REPLY, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const payloadBody = "x".repeat(256_000);
    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      stream: false,
      messages: [{ role: "user", content: payloadBody }],
    });

    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const res = makeRes();
      await handleProtocolProxyAnthropicForwardRequest(makeReq(raw), res, {});
      await res.settled;

      expect(res.statusCode).toBe(200);
      expect(sentBody).toBe(raw);
      for (const [arg] of parseSpy.mock.calls) {
        const text = String(arg);
        expect(text).not.toBe(raw);
        expect(text).not.toContain("x".repeat(1024));
      }
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("skips full JSON.parse on unmodified Claude subscription pass-through when preamble is already present", async () => {
    accounts.list = [{ profileId: "anthropic:sub", apiKey: OAUTH }];
    let sentBody = "";
    let sentAuth = "";
    globalThis.fetch = vi.fn(async (_url, init) => {
      sentBody = typeof init?.body === "string" ? init.body : "";
      sentAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(MESSAGE_REPLY, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 1024,
      stream: true,
      system: [
        { type: "text", text: ANTHROPIC_OAUTH_PREAMBLE },
        { type: "text", text: "p".repeat(64_000) },
      ],
      messages: [{ role: "user", content: "m".repeat(256_000) }],
    });

    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const res = makeRes();
      await handleProtocolProxyAnthropicForwardRequest(makeReq(raw), res, {});
      await res.settled;

      expect(res.statusCode).toBe(200);
      expect(sentAuth).toBe(`Bearer ${OAUTH}`);
      expect(sentBody).toBe(raw);
      for (const [arg] of parseSpy.mock.calls) {
        const text = String(arg);
        expect(text).not.toBe(raw);
        expect(text).not.toContain("p".repeat(1024));
        expect(text).not.toContain("m".repeat(1024));
      }
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("still parses and prepends the OAuth preamble when a subscription caller omits it", async () => {
    accounts.list = [{ profileId: "anthropic:sub", apiKey: OAUTH }];
    let sentBody = "";
    globalThis.fetch = vi.fn(async (_url, init) => {
      sentBody = typeof init?.body === "string" ? init.body : "";
      return new Response(MESSAGE_REPLY, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      system: "Be concise.",
      messages: [{ role: "user", content: "hi" }],
    });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(makeReq(raw), res, {});
    await res.settled;

    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(sentBody) as { system: Array<{ type: string; text: string }> };
    expect(parsed.system[0]?.text).toBe(ANTHROPIC_OAUTH_PREAMBLE);
    expect(parsed.system[1]?.text).toBe("Be concise.");
  });

  it("releases parsed/named/edited before the upstream SSE stream finishes", async () => {
    let messagesRef: WeakRef<object> | undefined;
    forwardState.hook = {
      forwards: () => true,
      prepareBody: ({ body }) => {
        messagesRef = new WeakRef(body.messages as object);
        return undefined;
      },
    };

    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const encoder = new TextEncoder();
    globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          await streamGate;
          controller.enqueue(
            encoder.encode('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":3}}\n\n'),
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    let firstChunkSeen!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      firstChunkSeen = resolve;
    });
    const res = makeRes(firstChunkSeen);

    const buildRewrittenReq = () =>
      makeReq(
        JSON.stringify({
          model: "anthropic/claude-sonnet-4-6",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "z".repeat(128_000) }],
        }),
      );

    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const forwardPromise = handleProtocolProxyAnthropicForwardRequest(buildRewrittenReq(), res, {});

    await firstChunk;
    expect(messagesRef).toBeDefined();

    // While the SSE stream is still open, parsed/named/edited must already be collectible.
    await settleAndGc();
    expect(messagesRef?.deref()).toBeUndefined();

    releaseStream();
    await forwardPromise;
    await res.settled;
    expect(res.statusCode).toBe(200);
  });

  it("releases the raw request body string once the upstream Response arrives, before the SSE stream finishes", async () => {
    const PAYLOAD_BYTES = 16 * 1024 * 1024;
    let observedLength = 0;
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const encoder = new TextEncoder();
    // Use a plain function rather than vi.fn() so the mock's own `calls` array doesn't pin `init.body`.
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      observedLength = typeof init?.body === "string" ? init.body.length : 0;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('event: message_start\ndata: {"type":"message_start"}\n\n'));
          await streamGate;
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    await settleAndGc();
    const baselineHeap = process.memoryUsage().heapUsed;

    let firstChunkSeen!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      firstChunkSeen = resolve;
    });
    const res = makeRes(firstChunkSeen);

    const buildHugeReq = () =>
      makeReq(
        `{"model":"claude-sonnet-4-6","stream":true,"messages":[{"role":"user","content":"${"a".repeat(PAYLOAD_BYTES)}"}]}`,
      );

    const forwardPromise = handleProtocolProxyAnthropicForwardRequest(buildHugeReq(), res, {
      maxBodyBytes: PAYLOAD_BYTES + 1024 * 1024,
    });

    await firstChunk;
    expect(observedLength).toBeGreaterThan(PAYLOAD_BYTES);

    await settleAndGc();
    const midStreamDelta = process.memoryUsage().heapUsed - baselineHeap;
    // Without releasing `raw`, forwardToUpstream retains the entire >=16 MiB string across the open stream.
    expect(midStreamDelta).toBeLessThan(6 * 1024 * 1024);

    releaseStream();
    await forwardPromise;
    await res.settled;
    expect(res.statusCode).toBe(200);
  });
});
