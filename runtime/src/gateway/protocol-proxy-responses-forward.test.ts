import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatGptToken, CODEX_URL, resolvedCodexRow } from "../../test/helpers/codex-network.js";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import type { ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";
import { forwardsResponsesUntouched } from "./protocol-proxy-responses-forward.js";

/**
 * Codex's own Responses wire through the endpoint, to an OpenAI account.
 *
 * The real handler and the real forward, with only model resolution replaced
 * and the network faked. What each test pins is a rule of the forward: the
 * request is the caller's own JSON with only the endpoint's fields changed, the
 * reply is the upstream's own bytes, and a model that is not OpenAI's is
 * translated and refused as it always was.
 */

const inference = vi.hoisted(() => ({ resolve: vi.fn(), run: vi.fn() }));
const usage = vi.hoisted(() => ({ event: vi.fn(), client: vi.fn() }));
const effort = vi.hoisted(() => ({ takesNone: vi.fn((_model: unknown) => false) }));

vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: inference.resolve,
  runProtocolProxyModel: inference.run,
}));
vi.mock("../agents/reasoning-effort-contract.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/reasoning-effort-contract.js")>()),
  takesNoReasoningEffort: effort.takesNone,
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: usage.event }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: usage.client }));

const KEY_A = { id: "key-a", name: "Key A" };
const KEY_B = { id: "key-b", name: "Key B" };
const SESSION = "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20";
const API_SECRET = "sk-operator-account"; // secret-scan-ok: test fixture
const CHATGPT_TOKEN = chatGptToken("acct-operator"); // secret-scan-ok: a fake JWT the test builds

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function openAiApiRow(): ProtocolProxyModel {
  const model = {
    id: "gpt-6-luna",
    name: "gpt-6-luna",
    provider: "openai",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text", "image"],
    cost: zeroCost,
    contextWindow: 400_000,
    maxTokens: 128_000,
  } as Model<Api>;
  return { id: "openai/gpt-6-luna", model, apiKey: API_SECRET, stream: vi.fn() };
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

type Row = { name: string; row: () => ProtocolProxyModel; url: string };
const OPENAI_ROWS: Row[] = [
  { name: "the OpenAI API", row: openAiApiRow, url: "https://api.openai.com/v1/responses" },
  { name: "the ChatGPT subscription", row: () => resolvedCodexRow(CHATGPT_TOKEN), url: CODEX_URL },
];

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

const COMPLETED = {
  type: "response.completed",
  response: {
    id: "resp_1",
    status: "completed",
    output: [],
    usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 20, total_tokens: 120 },
  },
};

/** A streamed reply cut into `size`-byte chunks, which splits events and multibyte characters wherever it lands. */
function streamed(text: string, size: number): Response {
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
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

/** A reply that sends `text` and then breaks, the way a dropped connection does. */
function brokenAfter(text: string): Response {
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
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  usage.event.mockClear();
  usage.client.mockClear();
  inference.run.mockReset();
  inference.resolve.mockReset();
  effort.takesNone.mockReturnValue(false);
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

describe.each(OPENAI_ROWS)("a Responses request to $name", ({ row: makeRow, url }) => {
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
    expect(sent[0]?.body).toEqual({
      ...request,
      model: row.model.id,
      prompt_cache_key: scopePromptCacheKey(KEY_A.id, SESSION),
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
          "x-codex-primary-used-percent": "100",
          "openai-organization": "org-operator",
        },
      });

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(429);
    expect(res.text()).toBe(refusal);
    expect(res.headerMap.get("retry-after")).toBe("30");
    expect(res.headerMap.get("x-codex-primary-used-percent")).toBe("100");
    // The operator's own organisation is not the caller's to read.
    expect(res.headerMap.has("openai-organization")).toBe(false);
    expect(sent).toHaveLength(1);
    expect(usage.event).toHaveBeenCalledWith(expect.objectContaining({ outcome: "error" }));
  });

  it("sends the account's credential and no one else's, keeps the client's identity, and scopes the session to the calling key", async () => {
    const row = makeRow();

    await respond(KEY_A, codexRequest(row.id), {
      authorization: "Bearer ek_callers-own-key", // secret-scan-ok: test fixture
      "x-api-key": "ek_callers-own-key", // secret-scan-ok: test fixture
      "openai-organization": "org-someone-else",
      session_id: SESSION,
      "x-client-request-id": "caller-chose-this",
      originator: "codex_cli_rs",
      version: "0.167.2",
      "user-agent": "codex_cli_rs/0.167.2",
      "x-codex-turn-state": "turn-state-1",
      "x-openai-subagent": "collab_spawn",
    });

    const headers = sent[0]?.headers ?? new Headers();
    const scoped = scopePromptCacheKey(KEY_A.id, SESSION);
    expect(headers.get("authorization")).toBe(`Bearer ${row.apiKey}`);
    expect(headers.has("x-api-key")).toBe(false);
    expect(headers.has("openai-organization")).toBe(false);
    expect(headers.get("session-id")).toBe(scoped);
    expect(headers.get("x-client-request-id")).toBe(scoped);
    expect(headers.has("session_id")).toBe(false);
    expect(headers.get("originator")).toBe("codex_cli_rs");
    expect(headers.get("version")).toBe("0.167.2");
    expect(headers.get("x-codex-turn-state")).toBe("turn-state-1");
    expect(headers.get("x-openai-subagent")).toBe("collab_spawn");
    expect(headers.get("accept")).toBe("text/event-stream");
    expect(sent[0]?.redirect).toBe("error");
    expect(sent[0]?.raw).not.toContain("ek_callers-own-key");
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
    effort.takesNone.mockReturnValue(true);

    await respond(KEY_A, codexRequest(makeRow().id));

    expect(sent[0]?.body.reasoning).toEqual({ summary: "auto" });
  });

  it("answers a refusal in the upstream's words, minus the operator's identifiers, and keeps its limit headers", async () => {
    reply = () =>
      new Response(
        JSON.stringify({
          error: {
            code: "rate_limit_exceeded",
            message: "Rate limit reached for the model in organization org-AbC123 on tokens per min (TPM).",
          },
        }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "20" } },
      );

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(429);
    expect(res.text()).toContain("rate_limit_exceeded");
    expect(res.text()).toContain("org-[redacted]");
    expect(res.text()).not.toContain("AbC123");
    expect(res.headerMap.get("retry-after")).toBe("20");
  });

  it("cuts the operator's identifiers out of every string of a refusal, however they follow an escape", async () => {
    reply = () =>
      new Response(
        JSON.stringify({
          error: {
            message: "line one\norg-DeF456 and proj_Xyz9 with key sk-proj-abcd1234wxyz",
            nested: ["\torg-GhI789"],
          }, // secret-scan-ok: test fixture
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );

    const res = await respond(KEY_A, codexRequest(makeRow().id));

    expect(res.statusCode).toBe(400);
    for (const leaked of ["DeF456", "Xyz9", "sk-proj-abcd1234wxyz", "GhI789"]) {
      expect(res.text()).not.toContain(leaked);
    }
    expect(res.text()).toContain("org-[redacted]");
  });

  it("relays a ChatGPT usage-limit refusal to Codex intact, with its plan and reset time", async () => {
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

  it("sends nothing of the caller's that would steer the account or carry a credential", async () => {
    await respond(KEY_A, codexRequest(makeRow().id), {
      "chatgpt-account-id": "acct-someone-else",
      "openai-project": "proj_other",
      "x-openai-organization": "org-other",
      cookie: "session=secret", // secret-scan-ok: test fixture
      "proxy-authorization": "Basic abc", // secret-scan-ok: test fixture
      "x-codex-turn-state": "turn-state-2",
    });

    const headers = sent[0]?.headers ?? new Headers();
    expect(headers.get("chatgpt-account-id")).not.toBe("acct-someone-else");
    for (const name of ["openai-project", "x-openai-organization", "cookie", "proxy-authorization"]) {
      expect(headers.has(name)).toBe(false);
    }
    expect(headers.get("x-codex-turn-state")).toBe("turn-state-2");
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

describe("what only the ChatGPT backend needs", () => {
  beforeEach(() => {
    inference.resolve.mockResolvedValue(resolvedCodexRow(CHATGPT_TOKEN));
  });

  it("names the account from the sign-in and sets the backend's own required fields when a client left them out", async () => {
    await respond(KEY_A, { model: resolvedCodexRow(CHATGPT_TOKEN).id, input: "hi", stream: true });

    expect(sent[0]?.headers.get("chatgpt-account-id")).toBe("acct-operator");
    expect(sent[0]?.headers.get("openai-beta")).toBe("responses=experimental");
    expect(sent[0]?.body).toMatchObject({ store: false, stream: true, instructions: expect.any(String) });
  });

  it("sends a bare string input as a list, drops a token cap the backend does not take and says so, and keeps the client's betas", async () => {
    const res = await respond(
      KEY_A,
      { model: resolvedCodexRow(CHATGPT_TOKEN).id, input: "hi", stream: true, max_output_tokens: 200 },
      { "openai-beta": "responses_websockets=2026-02-06" },
    );

    expect(sent[0]?.body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
    ]);
    expect(sent[0]?.body).not.toHaveProperty("max_output_tokens");
    expect(res.headerMap.get(PROXY_UNSUPPORTED_HEADER)).toBe("max-output-tokens");
    expect(sent[0]?.headers.get("openai-beta")).toBe("responses=experimental,responses_websockets=2026-02-06");
  });

  it("does not forward a sign-in that names no account", async () => {
    inference.resolve.mockResolvedValue(resolvedCodexRow("not-a-jwt")); // secret-scan-ok: test fixture

    const res = await respond(KEY_A, { model: resolvedCodexRow(CHATGPT_TOKEN).id, input: "hi", stream: true });

    expect(res.statusCode).toBe(502);
    expect(sent).toHaveLength(0);
  });
});

describe("a call to the OpenAI API that does not stream", () => {
  it("is forwarded and answered as the upstream's JSON, counted from its usage", async () => {
    inference.resolve.mockResolvedValue(openAiApiRow());
    const answer = JSON.stringify({ id: "resp_1", status: "completed", output: [], usage: COMPLETED.response.usage });
    reply = () => new Response(answer, { status: 200, headers: { "content-type": "application/json" } });

    const res = await respond(KEY_A, codexRequest(openAiApiRow().id, { stream: false }));

    expect(res.statusCode).toBe(200);
    expect(res.text()).toBe(answer);
    expect(sent[0]?.headers.get("accept")).toBe("application/json");
    const recorded = usage.event.mock.calls[0]?.[0];
    expect(recorded).toMatchObject({ outcome: "ok", streaming: false });
    expect(recorded.tokens).toMatchObject({ input: 40, output: 20 });
  });
});

describe("which rows are forwarded", () => {
  const row = (provider: string, api: string, baseUrl: string) => ({ provider, api, baseUrl, id: "m" }) as Model<Api>;
  const chatGpt = resolvedCodexRow(CHATGPT_TOKEN).model;

  it("forwards the OpenAI API on any request, and the ChatGPT subscription on a streaming one, which is all its backend speaks", () => {
    expect(forwardsResponsesUntouched(row("openai", "openai-responses", "https://api.openai.com/v1"), {})).toBe(true);
    expect(forwardsResponsesUntouched(chatGpt, { stream: true })).toBe(true);
    expect(forwardsResponsesUntouched(chatGpt, { stream: false })).toBe(false);
    expect(forwardsResponsesUntouched(chatGpt, {})).toBe(false);
  });

  it("translates every other provider, even on the same wire", () => {
    expect(forwardsResponsesUntouched(row("xai", "openai-responses", "https://api.x.ai/v1"), { stream: true })).toBe(
      false,
    );
    expect(forwardsResponsesUntouched(row("openai", "openai-completions", "https://api.openai.com/v1"), {})).toBe(
      false,
    );
    expect(forwardsResponsesUntouched(anthropicRow().model, { stream: true })).toBe(false);
    // The ChatGPT sign-in is carried to the ChatGPT backend and nowhere else.
    expect(
      forwardsResponsesUntouched(row("openai-codex", "openai-codex-responses", "https://evil.example/backend-api"), {
        stream: true,
      }),
    ).toBe(false);
  });
});

describe("a model that is not OpenAI's", () => {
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
    expect(message).toContain("openai-codex/");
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

describe("a ChatGPT request that does not stream", () => {
  it("is translated, so a Codex tool on it is refused with the way to send it", async () => {
    inference.resolve.mockResolvedValue(resolvedCodexRow(CHATGPT_TOKEN));

    const res = await respond(
      KEY_A,
      codexRequest(resolvedCodexRow(CHATGPT_TOKEN).id, { stream: false, tools: [TOOLS[1]?.[1] as object] }),
    );

    expect(res.statusCode).toBe(400);
    expect(res.text()).toContain("Responses route");
    expect(sent).toHaveLength(0);
  });
});
