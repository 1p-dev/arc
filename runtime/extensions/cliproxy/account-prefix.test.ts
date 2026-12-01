import http from "node:http";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRouterAccountTraceCheckWrapper } from "../../src/agents/providers/router-account-trace-check.js";
import { clearProviderRuntimeHookCache, wrapProviderStreamFn } from "../../src/plugins/provider-runtime.js";
import { createCliProxyAccountPrefixWrapper, createCliProxyStreamWrapper } from "./src/stream-wrappers.js";

// Full-integration S5 over a fake CLIProxyAPI and pi-ai's own wire code: a derived account's turn names
// `<prefix>/<model>` on every wire (the Anthropic and OpenAI bodies, and the Gemini request path), the pooled account
// keeps the plain id, and the router's trace (B-5c) is checked against the account.

const PREFIX = "a1";
const REF = "8640a1b2c3d4e5f6";
const OTHER_REF = "5820a1b2c3d4e5f6";
const REQUEST_ID = "019c2a7e-4b1d-7f3a-9e2c-5d8b6a4f1e0c";
const FAKE_CLIENT_KEY = "fake-router-client-key"; // secret-scan-ok: a fake router's stand-in key

type Seen = { path: string; model?: unknown };

const ANTHROPIC_SSE = [
  [
    "message_start",
    {
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "x",
        content: [],
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    },
  ],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }],
  ["content_block_stop", { type: "content_block_stop", index: 0 }],
  ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
  ["message_stop", { type: "message_stop" }],
]
  .map(([event, data]) => `event: ${event as string}\ndata: ${JSON.stringify(data)}\n\n`)
  .join("");

const COMPLETIONS_SSE = [
  {
    id: "c",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }],
  },
  {
    id: "c",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  },
]
  .map((data) => `data: ${JSON.stringify(data)}\n\n`)
  .concat("data: [DONE]\n\n")
  .join("");

async function startRouter(trace: string | undefined) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const path = req.url ?? "/";
      let body: { model?: unknown } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: unknown };
      } catch {
        // Not every wire sends a JSON body with a model.
      }
      seen.push({ path, model: body.model });
      const headers = { "content-type": "text/event-stream", ...(trace ? { "X-CPA-TRACE-ID": trace } : {}) };
      res.writeHead(200, headers);
      res.end(
        path.endsWith("/v1/messages") ? ANTHROPIC_SSE : path.endsWith("/chat/completions") ? COMPLETIONS_SSE : "",
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected a TCP address");
  }
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { root: `http://127.0.0.1:${address.port}`, seen };
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const WIRES = [
  { api: "anthropic-messages", id: "claude-opus-5-5", base: (root: string) => root },
  { api: "openai-completions", id: "gpt-6", base: (root: string) => `${root}/v1` },
  { api: "openai-responses", id: "gpt-6", base: (root: string) => `${root}/v1` },
  { api: "google-generative-ai", id: "gemini-3-pro", base: (root: string) => `${root}/v1beta` },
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

const context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] } as Parameters<StreamFn>[1];

async function turn(streamFn: StreamFn, model: Parameters<StreamFn>[0]) {
  const stream = await streamFn(model, context, { apiKey: FAKE_CLIENT_KEY, sessionId: "agent:main:main" }); // secret-scan-ok: fake key constant
  for await (const _event of stream as AsyncIterable<unknown>) {
    // Drain: the request has gone once the stream ends, whatever the fake answered.
  }
  return (await (stream as unknown as { result: () => Promise<Record<string, unknown>> }).result()) ?? {};
}

describe("a derived account's turn names its prefix on every wire", () => {
  it.each(WIRES)("$api: the derived account sends a1/<id>, the pooled one the plain id", async (wire) => {
    const router = await startRouter(undefined);
    const model = modelFor(wire, router.root);

    await turn(createCliProxyStreamWrapper(undefined, { profileId: "cliproxy:a1", prefix: PREFIX }), model);
    await turn(createCliProxyStreamWrapper(undefined), model);

    expect(router.seen).toHaveLength(2);
    const [derived, pooled] = router.seen;
    if (wire.api === "google-generative-ai") {
      // Gemini names the model in the request path: the prefix pins it without the trace header.
      expect(decodeURIComponent(derived?.path ?? "")).toContain(`/models/${PREFIX}/${wire.id}:streamGenerateContent`);
      expect(decodeURIComponent(pooled?.path ?? "")).toContain(`/models/${wire.id}:streamGenerateContent`);
      expect(decodeURIComponent(pooled?.path ?? "")).not.toContain(`${PREFIX}/`);
    } else {
      expect(derived?.model).toBe(`${PREFIX}/${wire.id}`);
      expect(pooled?.model).toBe(wire.id);
    }
  });

  it("keeps Arc's own model id on the finished message", async () => {
    const router = await startRouter(`20261201000000-${REF}-${REQUEST_ID}`);
    const message = await turn(
      createCliProxyStreamWrapper(undefined, { profileId: "cliproxy:a1", prefix: PREFIX }),
      modelFor(WIRES[0], router.root),
    );
    expect(message.model).toBe("claude-opus-5-5");
    expect(message.routerTrace).toEqual({ authIndex: REF, requestId: REQUEST_ID });
  });
});

describe("the router's trace is checked against the derived account", () => {
  it.each([
    ["the account's own", 0, REF],
    ["another account's", 1, OTHER_REF],
  ] as const)(
    "a turn the router says %s auth index served logs %i routing bug(s)",
    async (_label, warnings, served) => {
      const router = await startRouter(`20261201000000-${served}-${REQUEST_ID}`);
      const warn = vi.fn();
      const streamFn = createRouterAccountTraceCheckWrapper(
        createCliProxyStreamWrapper(undefined, { profileId: "cliproxy:a1", prefix: PREFIX }),
        { provider: "cliproxy", profileId: "cliproxy:a1", ref: REF },
        warn,
      );
      await turn(streamFn, modelFor(WIRES[0], router.root));
      expect(router.seen[0]?.model).toBe(`${PREFIX}/claude-opus-5-5`);
      expect(warn).toHaveBeenCalledTimes(warnings);
    },
  );
});

describe("the prefix rewrite", () => {
  const route = { profileId: "cliproxy:a1", prefix: PREFIX };
  const model = { id: "claude-opus-5-5", api: "anthropic-messages", provider: "cliproxy" } as Parameters<StreamFn>[0];
  const capture =
    (seen: Array<Record<string, unknown>>): StreamFn =>
    (m, _c, options) => {
      const body: Record<string, unknown> = { model: m.id };
      void Promise.resolve(options?.onPayload?.(body, m)).then(() => seen.push(body));
      return {
        result: async () => ({}),
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }),
      } as unknown as ReturnType<StreamFn>;
    };

  it("names only the turn's own id, never a model an outer hook chose, and never twice", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const wrapped = createCliProxyStreamWrapper(capture(seen), route);
    await wrapped(model, context, {
      onPayload: (body: unknown) => {
        (body as Record<string, unknown>).model = "claude-haiku-5-5";
        return undefined;
      },
    });
    await wrapped(model, context, {
      onPayload: (body: unknown) => {
        (body as Record<string, unknown>).model = `${PREFIX}/claude-opus-5-5`;
        return undefined;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.map((body) => body.model)).toEqual(["claude-haiku-5-5", `${PREFIX}/claude-opus-5-5`]);
  });

  it("is what the bundled plugin's registered wrapper does with the context's route", async () => {
    clearProviderRuntimeHookCache();
    const seen: Array<Record<string, unknown>> = [];
    const wrap = (routerAccount?: typeof route) =>
      wrapProviderStreamFn({
        provider: "cliproxy",
        config: {},
        context: {
          provider: "cliproxy",
          modelId: "claude-opus-5-5",
          streamFn: capture(seen),
          ...(routerAccount ? { routerAccount } : {}),
        },
      });
    await wrap(route)?.(model, context, {});
    await wrap()?.(model, context, {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.map((body) => body.model)).toEqual([`${PREFIX}/claude-opus-5-5`, "claude-opus-5-5"]);
  });
});

describe("a router that echoes the prefixed id", () => {
  it("leaves the call's own id on responseModel (review P3-2)", async () => {
    const finished = { role: "assistant", model: "gpt-6", responseModel: "a1/gpt-6" };
    const base: StreamFn = () =>
      ({
        result: async () => finished,
        [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true as const, value: undefined }) }),
      }) as unknown as ReturnType<StreamFn>;
    const stream = await createCliProxyAccountPrefixWrapper(base, { profileId: "cliproxy:a1", prefix: PREFIX })(
      { id: "gpt-6", api: "openai-completions", provider: "cliproxy" } as Parameters<StreamFn>[0],
      context,
      {},
    );
    const message = (await (stream as unknown as { result: () => Promise<Record<string, unknown>> }).result()) ?? {};
    expect(message.responseModel).toBe("gpt-6");
    expect(message.model).toBe("gpt-6");
  });
});

