import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import type { RequestContract } from "../catalog/request-contract.js";
import type { ProviderResponsesForward } from "../plugins/types.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";

/**
 * The Responses forward through the real handler, for a provider whose upstream
 * speaks the wire itself.
 *
 * Model resolution and the provider's hook are replaced and the network is
 * faked; the hook here is a made-up provider's ("acme"), because what these
 * tests pin is the gateway's half and the gateway knows no provider: the request
 * is the caller's own JSON with only the route's fields changed, the reply is the
 * upstream's own bytes, the hook decides what is the provider's (which rows, which
 * headers, what is cut from an error), and a model with no such hook is translated
 * and refused as it always was. What OpenAI's upstreams need is tested beside
 * their hook, in extensions/openai/responses-forward.test.ts.
 */

const inference = vi.hoisted(() => ({ resolve: vi.fn(), run: vi.fn() }));
const usage = vi.hoisted(() => ({ event: vi.fn(), client: vi.fn() }));
// The made-up provider has no catalogue row; a test that needs one hands the request contract a row's.
const contract = vi.hoisted(() => ({
  of: vi.fn((_provider: string, _id: string, _api: string): RequestContract | undefined => undefined),
}));
const providers = vi.hoisted(() => ({ forward: vi.fn() }));
const forwardLog = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) => {
      const logger = actual.createSubsystemLogger(name);
      return name === "gateway/protocol-proxy-responses-forward" ? { ...logger, warn: forwardLog.warn } : logger;
    },
  };
});

vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderResponsesForward: providers.forward,
  // What a refusal says about its account is the provider plugin's reading (`harness-pool/limit-signal.ts`), pinned
  // with the provider and in the pool's tests; the made-up provider here has none, and loading the real ones is not
  // what these pins are about.
  readProviderAccountLimitWithPlugin: () => undefined,
}));
vi.mock("../catalog/curated-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../catalog/curated-models.js")>()),
  curatedRequestContract: contract.of,
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: usage.event }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: usage.client }));

const KEY_A = { id: "key-a", name: "Key A" };
const KEY_B = { id: "key-b", name: "Key B" };
const SESSION = "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20";
const API_SECRET = "operator-account-credential"; // secret-scan-ok: test fixture

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function acmeRow(): ProtocolProxyModel {
  const model = {
    id: "acme-large",
    name: "acme-large",
    provider: "acme",
    api: "openai-responses",
    baseUrl: "https://acme.example/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: zeroCost,
    contextWindow: 400_000,
    maxTokens: 128_000,
  } as Model<Api>;
  return { id: "acme/acme-large", model, apiKey: API_SECRET, stream: vi.fn() };
}

function anthropicRow(): ProtocolProxyModel {
  const model = {
    id: "claude-sonnet-5-5",
    name: "Claude",
    provider: "anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    reasoning: true,
    input: ["text"],
    cost: zeroCost,
    contextWindow: 200_000,
    maxTokens: 64_000,
  } as Model<Api>;
  return { id: "anthropic/claude-sonnet-5-5", model, apiKey: "sk-ant-fixture", stream: vi.fn() }; // secret-scan-ok: test fixture
}

const ACME_URL = "https://acme.example/v1/responses";

/** What a made-up provider asks of the gateway: its own header, field, reply headers and secrets. */
const ACME: ProviderResponsesForward = {
  forwards: ({ model }) => model.provider === "acme",
  upstreamUrl: (model) => `${model.baseUrl}/responses`,
  prepareBody: ({ body }) => {
    body.acme_tenant = "operator-tenant";
    if (body.max_output_tokens !== undefined) {
      delete body.max_output_tokens;
      return { dropped: ["max-output-tokens"] };
    }
    return undefined;
  },
  requestHeaders: ({ callerHeaders, sessionId, credential }) => {
    if (credential === "no-account") {
      throw new Error("acme credential names no account");
    }
    const trace = callerHeaders["x-acme-trace"];
    return {
      ...(typeof trace === "string" ? { "x-acme-trace": trace } : {}),
      ...(sessionId ? { "x-acme-session": sessionId } : {}),
    };
  },
  relaysReplyHeader: (name) => name.startsWith("x-acme-") && !name.startsWith("x-acme-balance"),
  redactRefusalText: (text) => text.replace(/(?<![A-Za-z0-9])(acct-|tenant_|key-)[A-Za-z0-9]+/g, "$1[redacted]"),
};
/** A provider that overreaches: it echoes every caller header, rewrites what the route owns, relays everything and names a foreign URL. */
const ACME_OVERREACHING: ProviderResponsesForward = {
  ...ACME,
  prepareBody: ({ body }) => {
    body.model = "someone-elses-model";
    body.store = true;
    body.prompt_cache_key = "not-scoped";
    return undefined;
  },
  requestHeaders: ({ callerHeaders }) =>
    Object.fromEntries(
      Object.entries(callerHeaders).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
  relaysReplyHeader: () => true,
};
/** The same provider asking for streaming requests only. */
const ACME_STREAMS_ONLY: ProviderResponsesForward = {
  ...ACME,
  forwards: ({ model, body }) => model.provider === "acme" && body.stream === true,
};

type Sent = { url: string; headers: Headers; raw: string; body: Record<string, unknown>; redirect: unknown };
let sent: Sent[];
let reply: () => Response;

function makeReq(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeRes = ServerResponse & {
  headerMap: Map<string, unknown>;
  bytes: () => Buffer;
  text: () => string;
  settled: Promise<void>;
};

function makeRes(): FakeRes {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, unknown>();
  let headersSent = false;
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => (finished = resolve));
  const res = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.from(chunk));
      callback();
    },
  }) as unknown as FakeRes;
  res.once("finish", finished);
  res.statusCode = 200;
  res.settled = settled;
  res.headerMap = headerMap;
  res.setHeader = ((name: string, value: unknown) => {
    headerMap.set(name.toLowerCase(), value);
    return res;
  }) as never;
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase()) as never;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bytes = () => Buffer.concat(chunks);
  res.text = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function respond(
  apiKey: { id: string; name: string } | undefined,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  prepare?: (res: FakeRes) => void,
) {
  const { handleProtocolProxyResponsesRequest } = await import("./protocol-proxy-openai.js");
  const res = makeRes();
  prepare?.(res);
  await handleProtocolProxyResponsesRequest(makeReq(body, headers), res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

const sse = (events: Array<{ type: string } & Record<string, unknown>>) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

const SSE_HEADERS = { "content-type": "text/event-stream" };

const COMPLETED = {
  type: "response.completed",
  response: {
    id: "resp_1",
    status: "completed",
    output: [],
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 20, total_tokens: 120 },
  },
};

/**
 * A streamed reply cut into `size`-byte chunks, which splits events and multibyte characters wherever it lands.
 * `headers` replaces the reply's own: `{}` is a stream whose upstream names no content type.
 */
function streamed(text: string, size: number, headers: Record<string, string> = SSE_HEADERS): Response {
  const bytes = Buffer.from(text, "utf8");
  return new Response(
    new ReadableStream({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) {
          controller.enqueue(bytes.subarray(at, at + size));
        }
        controller.close();
      },
    }),
    { status: 200, headers },
  );
}

/** A reply that sends `text` and then breaks, the way a dropped connection does. `headers` as for `streamed`. */
function brokenAfter(text: string, headers: Record<string, string> = SSE_HEADERS): Response {
  let sentOnce = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (!sentOnce) {
          sentOnce = true;
          controller.enqueue(Buffer.from(text, "utf8"));
          return;
        }
        controller.error(new Error("socket hang up"));
      },
    }),
    { status: 200, headers },
  );
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  usage.event.mockClear();
  usage.client.mockClear();
  forwardLog.warn.mockClear();
  inference.run.mockReset();
  inference.resolve.mockReset();
  providers.forward.mockReset();
  providers.forward.mockImplementation(({ provider }: { provider: string }) =>
    provider === "acme" ? ACME : undefined,
  );
  contract.of.mockReturnValue(undefined);
  reply = () => streamed(sse([{ type: "response.created", response: { id: "resp_1" } }, COMPLETED]), 64);
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "";
    sent.push({
      url: String(input),
      headers: new Headers(init?.headers),
      raw,
      body: JSON.parse(raw) as Record<string, unknown>,
      redirect: init?.redirect,
    });
    return reply();
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const TOOLS: Array<[string, Record<string, unknown>]> = [
  [
    "function",
    { type: "function", name: "exec_command", description: "Run", strict: false, parameters: { type: "object" } },
  ],
  [
    "custom (the patch tool)",
    {
      type: "custom",
      name: "apply_patch",
      description: "Edit files",
      format: {
        type: "grammar",
        syntax: "lark",
        definition: 'start: begin_patch hunk+ end_patch\nbegin_patch: "*** Begin Patch"',
      },
    },
  ],
  [
    "namespace",
    {
      type: "namespace",
      name: "mcp__fs",
      description: "Files",
      tools: [{ type: "function", name: "read", description: "", parameters: { type: "object", properties: {} } }],
    },
  ],
  [
    "tool_search",
    { type: "tool_search", execution: "client", description: "Find tools", parameters: { type: "object" } },
  ],
  ["local_shell", { type: "local_shell" }],
  ["web_search", { type: "web_search", external_web_access: true }],
  ["image_generation", { type: "image_generation", output_format: "png" }],
  ["a type no one has seen yet", { type: "codex_next_tool", extra: { deep: [1, 2, { three: 3 }] }, flag: null }],
];

function codexRequest(model: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model,
    instructions: "You are Codex.",
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fix the bug" }] }],
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: { effort: "xhigh", summary: "auto" },
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
    text: { verbosity: "low" },
    prompt_cache_key: SESSION,
    client_metadata: { "x-codex-installation-id": "install-1" },
    ...extra,
  };
}

describe("a Responses request to a provider that forwards it", () => {
  const makeRow = acmeRow;
  const url = ACME_URL;
  beforeEach(() => {
    inference.resolve.mockResolvedValue(makeRow());
  });

  it.each(TOOLS)("carries a %s tool to the model unchanged", async (_name, tool) => {
    const row = makeRow();
    const request = codexRequest(row.id, { tools: [tool] });

    const res = await respond(KEY_A, request);

    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(url);
    // The caller's own JSON, less the route's edits (the model id, the scoped session) and the provider's own field.
    expect(sent[0]?.body).toEqual({
      ...request,
      model: row.model.id,
      prompt_cache_key: scopePromptCacheKey(KEY_A.id, SESSION),
      acme_tenant: "operator-tenant",
    });
  });

  it("carries a whole turn of Codex's tools together, and the options that ride with them", async () => {
    const row = makeRow();
    const request = codexRequest(row.id, { tools: TOOLS.map(([, tool]) => tool) });

    await respond(KEY_A, request);

    expect(sent[0]?.body.tools).toEqual(request.tools);
    expect(sent[0]?.body.reasoning).toEqual({ effort: "xhigh", summary: "auto" });
    expect(sent[0]?.body.include).toEqual(["reasoning.encrypted_content"]);
  });

  it("carries the call, output and reasoning items of an earlier turn, in order and unchanged, so the exchange replays", async () => {
    const row = makeRow();
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "patch it" }] },
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAA-opaque-state==" },
      {
        type: "custom_tool_call",
        id: "ctc_1",
        call_id: "call_patch",
        name: "apply_patch",
        input: "*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch",
      },
      { type: "custom_tool_call_output", call_id: "call_patch", output: "Success. Updated the files." },
      {
        type: "local_shell_call",
        id: "lsh_1",
        call_id: "call_sh",
        status: "completed",
        action: { type: "exec", command: ["ls"] },
      },
      { type: "local_shell_call_output", id: "lsh_1", output: "a.txt", status: "completed" },
      { type: "tool_search_call", call_id: "call_ts", arguments: { query: "files" } },
      { type: "tool_search_output", call_id: "call_ts", tools: [{ type: "function", name: "read" }] },
      { type: "function_call", call_id: "call_fn", name: "spawn_agent", arguments: '{"task":"review"}' },
      { type: "function_call_output", call_id: "call_fn", output: "done" },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "patched" }] },
    ];

    const res = await respond(KEY_A, codexRequest(row.id, { input }));

    expect(sent[0]?.body.input).toEqual(input);
    // Nothing was left out, so nothing is announced as left out.
    expect(res.headerMap.has(PROXY_UNSUPPORTED_HEADER)).toBe(false);
  });

  it("streams a custom tool call back byte for byte, whatever way the bytes arrive, and counts its tokens", async () => {
    const row = makeRow();
    const patch = "*** Begin Patch\n*** Add File: héllo✓.txt\n+ünï\n*** End Patch";
    const item = { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "apply_patch" };
    const upstream = sse([
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
      { type: "response.custom_tool_call_input.delta", item_id: "ctc_1", output_index: 0, delta: patch.slice(0, 20) },
      { type: "response.custom_tool_call_input.delta", item_id: "ctc_1", output_index: 0, delta: patch.slice(20) },
      { type: "response.custom_tool_call_input.done", item_id: "ctc_1", output_index: 0, input: patch },
      { type: "response.output_item.done", output_index: 0, item: { ...item, input: patch } },
      COMPLETED,
    ]);
    // Seven bytes at a time: events and the multibyte characters are cut mid-way.
    reply = () => streamed(upstream, 7);

    const res = await respond(KEY_A, codexRequest(row.id, { tools: [TOOLS[1]?.[1] as object] }));

    expect(res.statusCode).toBe(200);
    expect(res.headerMap.get("content-type")).toBe("text/event-stream");
    expect(res.bytes().equals(Buffer.from(upstream, "utf8"))).toBe(true);
    expect(res.text()).toContain("response.custom_tool_call_input.done");
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: true });
    // 100 prompt tokens of which 60 were read from the cache: 40 new ones.
    expect(recorded.tokens).toMatchObject({ input: 40, cacheRead: 60, output: 20 });
  });

  it("reads a streamed reply whose upstream names no content type as the stream it asked for, counts its tokens and pins its session", async () => {
    const session = `untyped-${Math.random().toString(36).slice(2)}`;
    inference.resolve.mockResolvedValue({ ...makeRow(), profileId: "acct-untyped" });
    const upstream = sse([{ type: "response.created", response: { id: "resp_1" } }, COMPLETED]);
    // The events, and no content-type header at all.
    reply = () => streamed(upstream, 7, {});
    const request = codexRequest(makeRow().id, { prompt_cache_key: session });

    const res = await respond(KEY_A, request);
    await respond(KEY_A, request);

    expect(res.statusCode).toBe(200);
    expect(res.bytes().equals(Buffer.from(upstream, "utf8"))).toBe(true);
    // The caller is told what it is getting.
    expect(res.headerMap.get("content-type")).toBe("text/event-stream");
    expect(res.headerMap.get("cache-control")).toBe("no-cache");
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: true });
    expect(recorded.tokens).toMatchObject({ input: 40, cacheRead: 60, output: 20 });
    // The account that answered keeps the session: the second call asks for it.
    expect(inference.resolve.mock.calls.map(([params]) => params.preferredProfile)).toEqual([
      undefined,
      "acct-untyped",
    ]);
  });

  it("believes a content type the upstream names: a JSON answer to a streaming call is read as JSON", async () => {
    const answer = JSON.stringify({ id: "resp_1", status: "completed", output: [], usage: COMPLETED.response.usage });
    reply = () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.text()).toBe(answer);
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: true });
    expect(recorded.tokens).toMatchObject({ input: 40, output: 20 });
  });

  it("answers with the upstream's own refusal, status, limit headers and body, and records it as an error", async () => {
    const refusal = JSON.stringify({
      error: { type: "usage_limit_reached", plan_type: "pro", resets_at: 1_900_000_000 },
    });
    reply = () =>
      new Response(refusal, {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "30",
          "x-acme-limit-used-percent": "100",
          "x-acme-balance-dollars": "42.00",
        },
      });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(429);
    expect(res.text()).toBe(refusal);
    expect(res.headerMap.get("retry-after")).toBe("30");
    expect(res.headerMap.get("x-acme-limit-used-percent")).toBe("100");
    // What the provider withholds is not the caller's to read.
    expect(res.headerMap.has("x-acme-balance-dollars")).toBe(false);
    expect(sent).toHaveLength(1);
    expect(usage.event).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error" }));
  });

  it("sends the account's credential and no one else's, only the caller headers its provider names, and the session scoped to the calling key", async () => {
    const row = makeRow();

    await respond(KEY_A, codexRequest(row.id), {
      authorization: "Bearer ek_callers-own-key", // secret-scan-ok: test fixture
      "x-api-key": "ek_callers-own-key", // secret-scan-ok: test fixture
      session_id: SESSION,
      "x-client-request-id": "caller-chose-this",
      "x-acme-trace": "trace-1",
      "x-acme-account": "someone-else",
    });

    const headers = sent[0]?.headers ?? new Headers();
    expect(headers.get("authorization")).toBe(`Bearer ${row.apiKey}`);
    expect(headers.has("x-api-key")).toBe(false);
    expect(headers.get("x-acme-session")).toBe(scopePromptCacheKey(KEY_A.id, SESSION));
    expect(headers.get("x-acme-trace")).toBe("trace-1");
    // Named by no one: the provider's hook did not take them.
    for (const name of ["session_id", "x-client-request-id", "x-acme-account"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(headers.get("content-type")).toBe("application/json");
    expect(sent[0]?.redirect).toBe("error");
    expect(sent[0]?.raw).not.toContain("ek_callers-own-key");
  });

  it("applies the provider's own body edits and names what they left out, over the route's own", async () => {
    const res = await respond(KEY_A, codexRequest(makeRow().id, { max_output_tokens: 200 }));

    expect(sent[0]?.body.acme_tenant).toBe("operator-tenant");
    expect(sent[0]?.body).not.toHaveProperty("max_output_tokens");
    expect(sent[0]?.body.store).toBe(false);
    expect(res.headerMap.get(PROXY_UNSUPPORTED_HEADER)).toBe("max-output-tokens");
  });

  it("answers 502 and sends nothing when the provider cannot make the call", async () => {
    inference.resolve.mockResolvedValue({ ...makeRow(), apiKey: "no-account" }); // secret-scan-ok: test fixture

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(502);
    expect(sent).toHaveLength(0);
  });

  it("asks the upstream to keep nothing, whatever the caller sent, and refuses the state it would chain from", async () => {
    const row = makeRow();
    const { store: _store, ...withoutStore } = codexRequest(row.id);

    await respond(KEY_A, withoutStore);
    expect(sent[0]?.body.store).toBe(false);

    for (const field of [{ store: true }, { previous_response_id: "resp_1" }, { conversation: "conv_1" }]) {
      const res = await respond(KEY_A, codexRequest(row.id, field));
      expect(res.statusCode).toBe(400);
    }
    expect(sent).toHaveLength(1);
  });

  it("leaves out an effort the catalogue says the row does not take, and keeps the rest of reasoning", async () => {
    contract.of.mockReturnValue({
      api: "openai-responses",
      effort: { levels: ["adaptive"], native: "adaptive", default: "adaptive" },
      refusedParams: [],
      forcedToolChoice: true,
    });

    await respond(KEY_A, codexRequest(makeRow().id));

    expect(sent[0]?.body.reasoning).toEqual({ summary: "auto" });
  });

  it("answers a refusal in the upstream's words, minus the operator's identifiers, and keeps its limit headers", async () => {
    reply = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "rate_limit_exceeded",
            message: "Rate limit reached for the model in account acct-AbC123 on tokens per min (TPM).",
          },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "20" } },
      );

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(429);
    expect(res.text()).toContain("rate_limit_exceeded");
    expect(res.text()).toContain("acct-[redacted]");
    expect(res.text()).not.toContain("AbC123");
    expect(res.headerMap.get("retry-after")).toBe("20");
  });

  it("cuts the operator's identifiers out of every string of a refusal, however they follow an escape", async () => {
    reply = () =>
      new Response(
        JSON.stringify({
          error: {
            message: "line one\nacct-DeF456 and tenant_Xyz9 with key-abcd1234wxyz",
            nested: ["\tacct-GhI789"],
          }, // secret-scan-ok: test fixture
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(400);
    for (const leaked of ["DeF456", "Xyz9", "abcd1234wxyz", "GhI789"]) {
      expect(res.text()).not.toContain(leaked);
    }
    expect(res.text()).toContain("acct-[redacted]");
  });

  it("relays a usage-limit refusal to the caller intact, with its plan and reset time", async () => {
    const refusal = JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: "The usage limit has been reached",
        plan_type: "pro",
        resets_at: 1_900_000_000,
        resets_in_seconds: 3600,
      },
    });
    reply = () =>
      new Response(refusal, { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(429);
    expect(res.text()).toBe(refusal);
    expect(res.headerMap.get("retry-after")).toBe("3600");
  });

  it("takes a null state field as none, as the SDKs that send every field mean it", async () => {
    const res = await respond(KEY_A, codexRequest(makeRow().id, { previous_response_id: null, conversation: null }));

    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("counts a call whose caller stops reading as aborted exactly once, and drops the connection", async () => {
    const res = await respond(KEY_A, codexRequest(makeRow().id), {}, (response) => {
      // Past the most one response may hold: the writer cuts the caller at its first frame.
      Object.defineProperty(response, "writableLength", { get: () => 32 * 1024 * 1024 });
    });

    expect(res.destroyed).toBe(true);
    expect(usage.event).toHaveBeenCalledTimes(1);
    expect(usage.event).toHaveBeenCalledWith(expect.objectContaining({ outcome: "aborted" }));
  });

  it("relays a plain refusal such as a context that is too long exactly as the upstream wrote it", async () => {
    const refusal = JSON.stringify({
      error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." },
    });
    reply = () => new Response(refusal, { status: 400, headers: { "content-type": "application/json" } });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(400);
    expect(res.text()).toBe(refusal);
  });

  it.each([401, 403])(
    "answers 502, not %s, when the upstream refuses the operator's credential, and never quotes the key",
    async (status) => {
      reply = () =>
        new Response(
          JSON.stringify({
            error: { message: "Incorrect API key provided: sk-proj-abcd1234wxyz.", code: "invalid_api_key" },
          }),
          {
            // secret-scan-ok: test fixture
            status,
            headers: { "content-type": "application/json" },
          },
        );

      const res = await respond(KEY_A, codexRequest(makeRow().id));

      expect(res.statusCode).toBe(502);
      expect(res.text()).not.toContain("sk-");
      expect(res.text()).toContain("Upstream inference failed.");
    },
  );

  it("answers a gateway's HTML error page with the generic error and the same status", async () => {
    reply = () =>
      new Response("<html>bad gateway from the edge</html>", { status: 502, headers: { "content-type": "text/html" } });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(502);
    expect(res.text()).not.toContain("<html>");
    expect(JSON.parse(res.text())).toMatchObject({ error: { type: "api_error" } });
  });

  it("logs why a call was not sent as a short reason, never the error's own words", async () => {
    const quoted = "please book the zanzibar trip for my sister";
    const failures: Array<[Error, string]> = [
      [
        Object.assign(new Error(quoted), { name: "CredentialError", code: "account_missing" }),
        "CredentialError:account_missing",
      ],
      [Object.assign(new Error(quoted), { code: quoted }), "Error:[redacted]"],
    ];
    for (const [error, reason] of failures) {
      forwardLog.warn.mockClear();
      providers.forward.mockReturnValue({
        ...ACME,
        requestHeaders: () => {
          throw error;
        },
      });
      const row = acmeRow();
      inference.resolve.mockResolvedValue(row);

      const res = await respond(KEY_A, codexRequest(row.id));

      expect(res.statusCode).toBe(502);
      expect(sent).toEqual([]);
      const lines = forwardLog.warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain(`responses forward not sent for ${row.id}: ${reason}`);
      expect(lines.join("\n")).not.toContain("zanzibar");
    }
  });

  it("answers 502 and records one failed call, with its prompt, when the upstream cannot be reached", async () => {
    reply = () => {
      throw new Error("connect ECONNREFUSED");
    };

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(502);
    expect(usage.event).toHaveBeenCalledTimes(1);
    expect(usage.event).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "error", prompt: expect.objectContaining({ messages: expect.any(Number) }) }),
    );
  });

  it("drops the connection, and writes nothing of its own into the upstream's frames, when the reply breaks part-way", async () => {
    const partial = sse([{ type: "response.created", response: { id: "resp_1" } }]);
    reply = () => brokenAfter(partial);

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.destroyed).toBe(true);
    expect(res.text()).toBe(partial);
    expect(usage.event).toHaveBeenCalledTimes(1);
    expect(usage.event).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error" }));
  });

  it("counts a reply the model completed as ok even when the connection breaks right after it", async () => {
    reply = () => brokenAfter(sse([{ type: "response.created", response: { id: "resp_1" } }, COMPLETED]));

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(200);
    expect(res.writableEnded).toBe(true);
    expect(usage.event).toHaveBeenCalledTimes(1);
    expect(usage.event).toHaveBeenCalledWith(expect.objectContaining({ outcome: "ok" }));
  });

  it("counts a completed reply with no content type as ok when the caller closes the connection right after it", async () => {
    reply = () => brokenAfter(sse([{ type: "response.created", response: { id: "resp_1" } }, COMPLETED]), {});

    await respond(KEY_A, codexRequest(makeRow().id));

    expect(usage.event).toHaveBeenCalledTimes(1);
    expect(usage.event.mock.calls[0]?.[0]).toMatchObject({ outcome: "ok", streaming: true });
    expect(usage.event.mock.calls[0]?.[0].tokens).toMatchObject({ input: 40, output: 20 });
  });

  it("records a failed response and a stream that never completed as errors, one call each", async () => {
    reply = () => streamed(sse([{ type: "response.failed", response: { id: "resp_1", status: "failed" } }]), 64);
    await respond(KEY_A, codexRequest(makeRow().id));
    reply = () => streamed(sse([{ type: "response.created", response: { id: "resp_2" } }]), 64);
    await respond(KEY_A, codexRequest(makeRow().id));

    expect(usage.event.mock.calls.map(([event]) => event.outcome)).toEqual(["error", "error"]);
  });

  it("sends no session id upstream, and no cache key, when the call has no key to scope it to", async () => {
    await respond(undefined, codexRequest(makeRow().id));

    expect(sent[0]?.body).not.toHaveProperty("prompt_cache_key");
    expect(sent[0]?.headers.has("session-id")).toBe(false);
  });

  it("never sends the caller's cookies or proxy credentials, whatever the provider's hook would take", async () => {
    await respond(KEY_A, codexRequest(makeRow().id), {
      cookie: "session=secret", // secret-scan-ok: test fixture
      "proxy-authorization": "Basic abc", // secret-scan-ok: test fixture
      "x-acme-trace": "trace-2",
    });

    const headers = sent[0]?.headers ?? new Headers();
    for (const name of ["cookie", "proxy-authorization"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("x-acme-trace")).toBe("trace-2");
  });

  it("keeps a session on the account that served it, for that key only", async () => {
    const session = `pin-${Math.random().toString(36).slice(2)}`;
    inference.resolve.mockResolvedValue({ ...makeRow(), profileId: "acct-1" });
    const request = codexRequest(makeRow().id, { prompt_cache_key: session });
    const asked = () => inference.resolve.mock.calls.map(([params]) => params.preferredProfile);

    await respond(KEY_A, request);
    await respond(KEY_A, request);
    await respond(KEY_B, request);
    await respond(KEY_A, codexRequest(makeRow().id, { prompt_cache_key: `${session}-other` }));

    expect(asked()).toEqual([undefined, "acct-1", undefined, undefined]);
  });

  it("gives two keys that name the same session two different ids, and one key the same id", async () => {
    const request = codexRequest(makeRow().id);

    await respond(KEY_A, request);
    await respond(KEY_B, request);
    await respond(KEY_A, request);

    const ids = sent.map((call) => call.body.prompt_cache_key);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toBe(ids[2]);
    expect(ids[0]).not.toContain(SESSION);
  });

  it("leaves out a cache key that is not a plain identifier, and with it the session headers", async () => {
    await respond(KEY_A, codexRequest(makeRow().id, { prompt_cache_key: "not a plain id!" }));

    expect(sent[0]?.body).not.toHaveProperty("prompt_cache_key");
    expect(sent[0]?.headers.has("session-id")).toBe(false);
  });
});

describe("a call that does not stream, to a provider that takes one", () => {
  it("is forwarded and answered as the upstream's JSON, counted from its usage", async () => {
    inference.resolve.mockResolvedValue(acmeRow());
    const answer = JSON.stringify({ id: "resp_1", status: "completed", output: [], usage: COMPLETED.response.usage });
    reply = () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } });

    const res = await respond(KEY_A, codexRequest(acmeRow().id, { stream: false }));

    expect(res.statusCode).toBe(200);
    expect(res.text()).toBe(answer);
    expect(sent[0]?.headers.get("accept")).toBe("application/json");
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: false });
    expect(recorded.tokens).toMatchObject({ input: 40, output: 20 });
  });

  it("is read as one JSON document when its upstream names no content type, because it did not ask for a stream", async () => {
    inference.resolve.mockResolvedValue(acmeRow());
    const answer = JSON.stringify({ id: "resp_1", status: "completed", output: [], usage: COMPLETED.response.usage });
    reply = () => streamed(answer, 16, {});

    const res = await respond(KEY_A, codexRequest(acmeRow().id, { stream: false }));

    expect(res.text()).toBe(answer);
    expect(res.headerMap.has("cache-control")).toBe(false);
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: false });
    expect(recorded.tokens).toMatchObject({ input: 40, output: 20 });
  });
});

describe("what a provider's hook cannot do", () => {
  beforeEach(() => {
    inference.resolve.mockResolvedValue(acmeRow());
    providers.forward.mockReturnValue(ACME_OVERREACHING);
  });

  it("is handed the caller's credentials and connection framing, because they are never given to it", async () => {
    await respond(KEY_A, codexRequest(acmeRow().id), {
      authorization: "Bearer ek_callers-own-key", // secret-scan-ok: test fixture
      "x-api-key": "ek_callers-own-key", // secret-scan-ok: test fixture
      cookie: "session=secret", // secret-scan-ok: test fixture
      "proxy-authorization": "Basic abc", // secret-scan-ok: test fixture
      "x-acme-trace": "trace-3",
    });

    const headers = sent[0]?.headers ?? new Headers();
    expect(headers.get("authorization")).toBe(`Bearer ${API_SECRET}`);
    for (const name of ["x-api-key", "cookie", "proxy-authorization"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("x-acme-trace")).toBe("trace-3");
  });

  it("undo the route's own edits: the model id, no stored state, the session scoped to the calling key", async () => {
    await respond(KEY_A, codexRequest(acmeRow().id));

    expect(sent[0]?.body.model).toBe("acme-large");
    expect(sent[0]?.body.store).toBe(false);
    expect(sent[0]?.body.prompt_cache_key).toBe(scopePromptCacheKey(KEY_A.id, SESSION));
  });

  it("relay a cookie or the framing of a body this endpoint streams on itself", async () => {
    reply = () => {
      const response = streamed(sse([{ type: "response.created", response: { id: "resp_1" } }, COMPLETED]), 64);
      return new Response(response.body, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "set-cookie": "tracking=1",
          "content-encoding": "gzip",
          "x-acme-limit": "ok",
        },
      });
    };

    const res = await respond(KEY_A, codexRequest(acmeRow().id));

    expect(res.headerMap.get("x-acme-limit")).toBe("ok");
    for (const name of ["set-cookie", "content-encoding", "content-length", "transfer-encoding"]) {
      expect(res.headerMap.has(name)).toBe(false);
    }
  });

  it("send the credential outside the row's own origin: the call is refused and nothing is sent", async () => {
    providers.forward.mockReturnValue({ ...ACME, upstreamUrl: () => "https://evil.example/v1/responses" });

    const res = await respond(KEY_A, codexRequest(acmeRow().id));

    expect(res.statusCode).toBe(502);
    expect(sent).toHaveLength(0);
  });

  it("decide the reply's framing by what they claim: the timers and the accept header follow what goes upstream", async () => {
    providers.forward.mockReturnValue({
      ...ACME,
      prepareBody: ({ body }: { body: Record<string, unknown> }) => {
        body.stream = true;
        return undefined;
      },
    });

    // An upstream that names no type: what went upstream, not what the caller sent, says it is a stream.
    reply = () => streamed(sse([COMPLETED]), 64, {});

    await respond(KEY_A, codexRequest(acmeRow().id, { stream: false }));

    expect(sent[0]?.headers.get("accept")).toBe("text/event-stream");
    expect(usage.event.mock.calls[0]?.[0]).toMatchObject({ streaming: true, outcome: "ok" });
  });

  it("break the endpoint when they throw: a hook that cannot answer is no hook, and the request is translated", async () => {
    const answer = {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "openai-responses",
      provider: "acme",
      model: "acme-large",
      stopReason: "stop",
      timestamp: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    } as unknown as AssistantMessage;
    inference.run.mockReturnValue({ result: async () => answer, async *[Symbol.asyncIterator]() {} });
    providers.forward.mockReturnValue({
      ...ACME,
      forwards: () => {
        throw new Error("boom");
      },
    });

    const res = await respond(KEY_A, codexRequest(acmeRow().id, { stream: false, reasoning: { effort: "high" } }));

    expect(res.statusCode).toBe(200);
    expect(inference.run).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });
});

describe("which requests are forwarded", () => {
  it("is the provider's call: a provider with no hook is translated, and so is a request its hook does not claim", async () => {
    const answer = {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      api: "openai-responses",
      provider: "acme",
      model: "acme-large",
      stopReason: "stop",
      timestamp: 1,
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
    } as unknown as AssistantMessage;
    inference.resolve.mockResolvedValue(acmeRow());
    inference.run.mockReturnValue({ result: async () => answer, async *[Symbol.asyncIterator]() {} });

    providers.forward.mockReturnValue(undefined);
    await respond(KEY_A, codexRequest(acmeRow().id, { stream: false, reasoning: { effort: "high" } }));
    providers.forward.mockReturnValue(ACME_STREAMS_ONLY);
    await respond(KEY_A, codexRequest(acmeRow().id, { stream: false, reasoning: { effort: "high" } }));

    expect(inference.run).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(0);

    await respond(KEY_A, codexRequest(acmeRow().id));
    expect(sent).toHaveLength(1);
  });

  it("asks for the provider by the model's own provider and the installation's config", async () => {
    inference.resolve.mockResolvedValue(acmeRow());

    await respond(KEY_A, codexRequest(acmeRow().id));

    expect(providers.forward).toHaveBeenCalledWith(expect.objectContaining({ provider: "acme" }));
  });
});

describe("a model whose provider has no forward hook", () => {
  const answer = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    stopReason: "stop",
    timestamp: 1,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
  } as unknown as AssistantMessage;

  beforeEach(() => {
    inference.resolve.mockResolvedValue(anthropicRow());
    inference.run.mockReturnValue({ result: async () => answer, async *[Symbol.asyncIterator]() {} });
  });

  it("refuses a custom tool, and says which tool and where it is carried, rather than dropping it", async () => {
    const res = await respond(KEY_A, codexRequest(anthropicRow().id, { tools: [TOOLS[1]?.[1] as object] }));

    expect(res.statusCode).toBe(400);
    const message = (JSON.parse(res.text()) as { error: { message: string } }).error.message;
    expect(message).toContain("`custom` tool");
    expect(message).toContain("forwards that wire");
    expect(inference.run).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
  });

  it.each(["namespace", "tool_search", "local_shell"])("refuses a %s tool the same way", async (type) => {
    const res = await respond(KEY_A, codexRequest(anthropicRow().id, { tools: [{ type }] }));

    expect(res.statusCode).toBe(400);
    expect(res.text()).toContain(`\`${type}\` tool`);
  });

  it("refuses a call item of Codex's own kind, naming it", async () => {
    const res = await respond(
      KEY_A,
      codexRequest(anthropicRow().id, {
        input: [{ type: "custom_tool_call", call_id: "c", name: "apply_patch", input: "" }],
      }),
    );

    expect(res.statusCode).toBe(400);
    expect(res.text()).toContain("`custom_tool_call` item");
  });

  it("does not echo a tool type that is not a plain identifier", async () => {
    const res = await respond(KEY_A, codexRequest(anthropicRow().id, { tools: [{ type: "<script>x</script>" }] }));

    expect(res.statusCode).toBe(400);
    expect(res.text()).not.toContain("<script>");
  });

  it("is translated as before: function tools reach the provider layer, a hosted tool and reasoning are left out and announced, and nothing is forwarded", async () => {
    const request = codexRequest(anthropicRow().id, {
      stream: false,
      reasoning: { effort: "high" },
      tools: [TOOLS[0]?.[1] as object, { type: "web_search" }],
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
        { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
      ],
    });

    const res = await respond(KEY_A, request);

    expect(res.statusCode).toBe(200);
    expect(inference.run).toHaveBeenCalledTimes(1);
    const context = inference.run.mock.calls[0]?.[0].context as { tools: Array<{ name: string }> };
    expect(context.tools.map((tool) => tool.name)).toEqual(["exec_command"]);
    expect(res.headerMap.get(PROXY_UNSUPPORTED_HEADER)).toBe("reasoning-items,web-search");
    expect(sent).toHaveLength(0);
  });
});

describe("a request the provider's hook does not claim", () => {
  it("is translated, so a tool the translation cannot carry is refused with the way to send it", async () => {
    inference.resolve.mockResolvedValue(acmeRow());
    providers.forward.mockReturnValue(ACME_STREAMS_ONLY);

    const res = await respond(KEY_A, codexRequest(acmeRow().id, { stream: false, tools: [TOOLS[1]?.[1] as object] }));

    expect(res.statusCode).toBe(400);
    expect(res.text()).toContain("Responses route");
    expect(sent).toHaveLength(0);
  });
});
