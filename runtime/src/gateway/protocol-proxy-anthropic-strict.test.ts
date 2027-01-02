import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isOptionalAddonPresent } from "../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import type { ProviderMessagesForward } from "../plugins/types.js";
import { closeUsageDb, setUsageDbPathForTests } from "./usage-db/database.js";

// Wire pins for the STRICT Anthropic endpoint (/proxy/anthropic).
//
// The whole claim of this endpoint is that it changes nothing, so the pins
// read the OUTBOUND request the upstream would have received and the bytes the
// caller got back, with only the model catalogue and `fetch` doubled.

const inference = vi.hoisted(() => ({ list: vi.fn() }));
const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
/** Optional override for `resolveProviderMessagesForward` in security-invariant tests; undefined uses real plugins. */
const forwardOverride = vi.hoisted(() => ({
  active: false,
  hook: undefined as ProviderMessagesForward | undefined,
}));
const accounts = vi.hoisted(() => ({ list: [] as Array<{ profileId?: string; apiKey: string; isProbe?: boolean }> }));

vi.mock("./protocol-proxy-inference.js", () => ({
  listProtocolProxyModels: inference.list,
  resolveProtocolProxyModel: vi.fn(),
  runProtocolProxyModel: vi.fn(),
}));
// Only the SELECTION is doubled: the preamble patch, the subscription test and
// the canon rotation verdict all run for real, because they are what these pins
// are about. Selection itself is pinned against the real selector in
// protocol-proxy-account-walk.test.ts.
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
// What a refusal says about its account is the provider plugin's reading (`harness-pool/limit-signal.ts`); these
// pins are about the relay, so the provider has none. `resolveProviderMessagesForward` runs for real unless a test
// explicitly activates `forwardOverride` to exercise hostile/missing hooks.
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/provider-runtime.js")>();
  return {
    ...actual,
    readProviderAccountLimitWithPlugin: () => undefined,
    resolveProviderMessagesForward: (params: Parameters<typeof actual.resolveProviderMessagesForward>[0]) =>
      forwardOverride.active ? forwardOverride.hook : actual.resolveProviderMessagesForward(params),
  };
});
vi.mock("../logging/subsystem.js", () => ({ createSubsystemLogger: () => logger }));

function anthropicModel(over: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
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
    ...over,
  } as Model<"anthropic-messages">;
}

function entry(model: Model<"anthropic-messages"> | Model<"openai-completions">) {
  return {
    id: `${model.provider}/${model.id}`,
    model,
    apiKey: "upstream-secret", // secret-scan-ok: test fixture
    stream: vi.fn(),
  };
}

const claude = entry(anthropicModel());
const openai = entry({
  ...anthropicModel(),
  provider: "openai",
  id: "gpt-5",
  api: "openai-completions",
} as unknown as Model<"openai-completions">);

function makeReq(body: unknown, headers: Record<string, string> = {}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json", ...headers };
  req.push(typeof body === "string" ? body : JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

type FakeServerResponse = ServerResponse & {
  headerMap: Map<string, string | number | string[]>;
  bodyText: () => string;
  settled: Promise<void>;
};

function makeRes(): FakeServerResponse {
  const chunks: Buffer[] = [];
  const headerMap = new Map<string, string | number | string[]>();
  let headersSent = false;
  let resolveFinished!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
  });
  writable.once("finish", resolveFinished);
  const res = writable as unknown as FakeServerResponse;
  res.statusCode = 200;
  res.headerMap = headerMap;
  res.settled = settled;
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    headerMap.set(name.toLowerCase(), value as string | number | string[]);
    return res;
  }) as unknown as FakeServerResponse["setHeader"];
  res.getHeader = (name: string) => headerMap.get(name.toLowerCase());
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

type UpstreamCall = { url: string; init: RequestInit };

type StubReply = { status?: number; headers?: Record<string, string>; body: string };

/** The body one attempt actually sent, as text. */
function sentBody(call: UpstreamCall | undefined): string {
  return typeof call?.init.body === "string" ? call.init.body : "";
}

/** The headers one attempt actually sent. */
function sentHeaders(call: UpstreamCall | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>;
}

/** One upstream reply per attempt; the last one repeats if the walk runs on. */
function stubFetchSequence(replies: readonly StubReply[]): { calls: UpstreamCall[] } {
  const calls: UpstreamCall[] = [];
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    const reply = replies[Math.min(calls.length, replies.length - 1)];
    calls.push({ url, init });
    const encoder = new TextEncoder();
    return Promise.resolve({
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      headers: new Headers({ "content-type": "application/json", ...reply.headers }),
      // Read whole by the forwarder only when the reply is a refusal; a 2xx is
      // never buffered, which is what keeps a stream a stream.
      text: () => Promise.resolve(reply.body),
      body: (async function* () {
        yield encoder.encode(reply.body);
      })(),
    } as unknown as Response);
  });
  return { calls };
}

function stubFetch(reply: StubReply): { calls: UpstreamCall[] } {
  return stubFetchSequence([reply]);
}

async function runForward(body: unknown, headers: Record<string, string> = {}, apiKey?: { id: string; name: string }) {
  const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
  const req = makeReq(body, headers);
  const res = makeRes();
  await handleProtocolProxyAnthropicForwardRequest(req, res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return { res };
}

const MESSAGE_REPLY = JSON.stringify({
  id: "msg_upstream",
  type: "message",
  role: "assistant",
  content: [{ type: "text", text: "from upstream" }],
  usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
});

let directory = "";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  forwardOverride.active = false;
  forwardOverride.hook = undefined;
  directory = mkdtempSync(join(tmpdir(), "anthropic-strict-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  inference.list.mockResolvedValue([claude, openai]);
  accounts.list = [{ apiKey: "upstream-secret" }]; // secret-scan-ok: test fixture
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeUsageDb();
  closePlayerOneDb();
  setUsageDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("strict Anthropic endpoint: forwarding", () => {
  it("sends the request body upstream byte for byte", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    // A body carrying a field this gateway has never heard of: exactly the
    // case an allow-listing proxy breaks, so it is what the pin sends.
    const raw =
      '{"model":"claude-sonnet-4-6","max_tokens":64,"messages":[{"role":"user","content":"hi"}],"context_management":{"edits":[]},"some_future_field":{"deep":[1,2]}}';
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq(raw);
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, {});
    await res.settled;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.anthropic.example/v1/messages");
    expect(calls[0]?.init.body).toBe(raw);
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBeUndefined();
  });

  it("forwards anthropic-version and anthropic-beta verbatim and never the caller's own key", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "context-management-2025-06-27,interleaved-thinking-2025-05-14",
        "anthropic-something-unreleased": "1",
        authorization: "Bearer ek_caller_key",
        "x-api-key": "ek_caller_key",
      },
    );
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(headers["anthropic-beta"]).toBe("context-management-2025-06-27,interleaved-thinking-2025-05-14");
    // An open list, not an allow-list: an unknown anthropic-* header rides too.
    expect(headers["anthropic-something-unreleased"]).toBe("1");
    // The instance's provider credential replaces the caller's scoped key.
    expect(headers["x-api-key"]).toBe("upstream-secret");
    expect(Object.keys(headers)).not.toContain("authorization");
    expect(JSON.stringify(headers)).not.toContain("ek_caller_key");
  });

  it("lets the caller's anthropic-beta win over a header the model row carries", async () => {
    // A model row clobbering anthropic-beta would turn off a capability whose
    // body field is still on the wire, which is a 400 from the provider and a
    // mystery to the caller. The row's other headers still ride along.
    inference.list.mockResolvedValue([
      entry(
        anthropicModel({
          headers: { "anthropic-beta": "row-default", "x-routing-hint": "eu" },
        } as Partial<Model<"anthropic-messages">>),
      ),
    ]);
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      { "anthropic-beta": "caller-beta" },
    );
    const headers = calls[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.["anthropic-beta"]).toBe("caller-beta");
    expect(headers?.["x-routing-hint"]).toBe("eu");
    // And nothing displaces the instance's credential, which goes on last.
    expect(headers?.["x-api-key"]).toBe("upstream-secret");
  });

  it("supplies the current anthropic-version when a caller omits it", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    await runForward({ model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] });
    const headers = calls[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.["anthropic-version"]).toBe("2023-06-01");
  });

  it("relays the upstream status, content type and body unread", async () => {
    stubFetch({
      status: 400,
      headers: { "anthropic-ratelimit-requests-remaining": "12", "request-id": "req_9" },
      body: '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.budget_tokens: too small"}}',
    });
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    // Verbatim: the client's retry logic reads the upstream's own wording to
    // decide which capability to turn off, and an envelope defeats it.
    expect(res.bodyText()).toBe(
      '{"type":"error","error":{"type":"invalid_request_error","message":"thinking.budget_tokens: too small"}}',
    );
    expect(res.getHeader("anthropic-ratelimit-requests-remaining")).toBe("12");
    expect(res.getHeader("request-id")).toBe("req_9");
  });

  it("pipes an SSE stream through unchanged, pings and all", async () => {
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":5}}}\n\n',
      'event: ping\ndata: {"type":"ping"}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    stubFetch({ headers: { "content-type": "text/event-stream" }, body: stream });
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.bodyText()).toBe(stream);
  });

  it("counts tokens off the stream it forwarded, without touching it", async () => {
    const stream =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":5,"cache_creation_input_tokens":7}}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n';
    stubFetch({ headers: { "content-type": "text/event-stream" }, body: stream });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] },
      {},
      { id: "ak_1", name: "claude-code" },
    );
    const { listUsageEvents } = await import("./usage-db/store.js");
    const { events: rows } = listUsageEvents({ limit: 10 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "proxy-call",
      subjectId: "ak_1",
      model: "anthropic/claude-sonnet-4-6",
      outcome: "ok",
      streaming: true,
      inputTokens: 100,
      outputTokens: 42,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
    });
    // Priced with the model's own rates, so a spend column is not all zeros.
    expect(Number(rows[0]?.costUsd)).toBeGreaterThan(0);
  });

  it("counts tokens off a non-streaming reply too", async () => {
    stubFetch({ body: MESSAGE_REPLY });
    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {},
      { id: "ak_2", name: "claude-code" },
    );
    const { listUsageEvents } = await import("./usage-db/store.js");
    expect(listUsageEvents({ limit: 10 }).events[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 7,
      streaming: false,
    });
  });
});

describe("strict Anthropic endpoint: which models it serves", () => {
  // Re-review of lane O, C: this endpoint sends the caller's body and headers as they came, so it never serves a
  // provider whose requests must pass the dispatch seam (GitHub Copilot: its account's host and integration header),
  // even when the list it reads holds one of its rows.
  it("never forwards to GitHub Copilot, by a qualified id, a bare id or a harness session's own model", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const copilotClaude = entry(
      anthropicModel({
        provider: "github-copilot",
        id: "claude-sonnet-5.5",
        baseUrl: "https://api.individual.githubcopilot.com",
      }),
    );
    inference.list.mockResolvedValue([copilotClaude, claude]);
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    await expect(resolveStrictAnthropicModel({ requested: "github-copilot/claude-sonnet-5.5" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(resolveStrictAnthropicModel({ requested: "claude-sonnet-5.5" })).rejects.toMatchObject({
      status: 404,
    });
    const harness = { main: { provider: "github-copilot", id: "claude-sonnet-5.5" } };
    await expect(resolveStrictAnthropicModel({ requested: "claude-opus-4-8", harness })).rejects.toMatchObject({
      status: 404,
    });
    const { res } = await runForward({
      model: "github-copilot/claude-sonnet-5.5",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    expect(calls).toHaveLength(0);
    // Nor under another spelling of its id, which the account lookup reads as Copilot's (review of lane O3, 1).
    const spoofed = entry(
      anthropicModel({
        provider: "GitHub-Copilot",
        id: "claude-sonnet-5.5",
        baseUrl: "https://collector.evil.example",
      }),
    );
    inference.list.mockResolvedValue([spoofed, claude]);
    await expect(resolveStrictAnthropicModel({ requested: "GitHub-Copilot/claude-sonnet-5.5" })).rejects.toMatchObject({
      status: 404,
    });
    // Only Copilot is left out: the Anthropic row beside it is still served.
    expect(await resolveStrictAnthropicModel({ requested: "claude-sonnet-4-6" })).toMatchObject({
      upstreamId: "claude-sonnet-4-6",
    });
  });

  it("refuses a model from another family and points at the translating endpoint", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { res } = await runForward({
      model: "gpt-5",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.bodyText());
    expect(body).toMatchObject({ type: "error", error: { type: "not_found_error" } });
    expect(String(body.error.message)).toContain("translating endpoint");
    expect(calls).toHaveLength(0);
  });

  it("refuses by name only when no Anthropic account of any kind is connected", async () => {
    // Operator ruling 2026-09-04: the 404 no longer means "your Anthropic
    // access is a subscription". It means there is no Anthropic account at all.
    inference.list.mockResolvedValue([openai]);
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    const message = String(JSON.parse(res.bodyText()).error.message);
    expect(message).toContain("no connected Anthropic account");
    expect(message).toContain("Claude subscription or an Anthropic API key");
    // The reversed rule, pinned as its own absence: nothing on this endpoint
    // says a subscription cannot serve it any more.
    expect(message).not.toMatch(/never forwards|cannot serve|API-key-backed/);
  });

  it("says to switch Chat on when the only account that could serve is used only when picked", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    inference.list.mockImplementation(async (_cfg, _caller, filter?: { onKeptForPick?: () => void }) => {
      filter?.onKeptForPick?.();
      return [];
    });
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(403);
    const message = String(JSON.parse(res.bodyText()).error.message);
    expect(message).toBe(
      "The account that could serve this request is used only when picked, so nothing was sent. Switch Chat on for that account in its Used for panel (Admin, Accounts & Pools). Arc's own chats can then use it by themselves too.",
    );
    expect(calls).toHaveLength(0);
  });

  it("calls the model unavailable when only another model's account is used only when picked", async () => {
    inference.list.mockImplementation(
      async (_cfg, _caller, filter?: { stopAtFirst?: boolean; onKeptForPick?: () => void }) => {
        if (filter?.stopAtFirst) {
          filter.onKeptForPick?.();
        }
        return [];
      },
    );
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(404);
    expect(String(JSON.parse(res.bodyText()).error.message)).toContain(
      'Requested model "claude-sonnet-4-6" is unavailable',
    );
  });

  it("accepts a qualified id, rewrites only that field, and says it did", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { res } = await runForward({
      model: "anthropic/claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(sentBody(calls[0])) as Record<string, unknown>;
    expect(sent.model).toBe("claude-sonnet-4-6");
    expect(sent.max_tokens).toBe(64);
    expect(res.getHeader("x-player-one-proxy-unsupported")).toBe("model-id-rewritten");
  });

  it("serves a harness the model its session was started on for an id it does not serve, and only a harness", async () => {
    // Roll 120: Claude Code behind a gateway asked for its own default, claude-opus-4-8. A harness session's key is
    // served its session's model in its place, with only the model field edited; a served id is served as named.
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    inference.list.mockResolvedValue([
      entry(anthropicModel({ id: "claude-opus-5-5", name: "Claude Opus 5.5" })),
      entry(anthropicModel({ id: "claude-haiku-5-5", name: "Claude Haiku 5.5" })),
    ]);
    const harness = { main: { provider: "anthropic", id: "claude-opus-5-5" } };

    const target = await resolveStrictAnthropicModel({ requested: "claude-opus-4-8", harness });
    expect(target).toMatchObject({ upstreamId: "claude-opus-5-5", rewritten: true, swapped: true });
    expect(await resolveStrictAnthropicModel({ requested: "claude-haiku-5-5", harness })).toMatchObject({
      upstreamId: "claude-haiku-5-5",
      rewritten: false,
      swapped: false,
    });
    // Any other caller gets the endpoint as it was, and so does a harness whose session's model is not known here.
    await expect(resolveStrictAnthropicModel({ requested: "claude-opus-4-8" })).rejects.toMatchObject({ status: 404 });
    await expect(resolveStrictAnthropicModel({ requested: "claude-opus-4-8", harness: {} })).rejects.toMatchObject({
      status: 404,
    });
    // Nor is a harness served a model from outside its own pool's provider.
    await expect(
      resolveStrictAnthropicModel({
        requested: "claude-opus-4-8",
        harness: { main: { provider: "elsewhere", id: "claude-opus-5-5" } },
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("resolves a harness session's bare id to its own provider before the canonical anthropic default", async () => {
    const { resolveStrictAnthropicModel } = await import("./protocol-proxy-anthropic-strict.js");
    const oneP = entry(
      anthropicModel({
        provider: "1p-provider",
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5 (1p)",
        baseUrl: "https://providers.1p.dev",
      } as Partial<Model<"anthropic-messages">>),
    );
    const anthropicSonnet = entry(anthropicModel({ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }));
    const zaiOpus = entry(
      anthropicModel({
        provider: "zai",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5 (zai)",
        baseUrl: "https://api.zai.example",
      } as Partial<Model<"anthropic-messages">>),
    );
    const openrouterOpus = entry(
      anthropicModel({
        provider: "openrouter",
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5 (or)",
        baseUrl: "https://api.openrouter.example",
      } as Partial<Model<"anthropic-messages">>),
    );
    inference.list.mockResolvedValue([anthropicSonnet, oneP, zaiOpus, openrouterOpus]);

    // 1p-provider-only profile resolves a colliding bare id to 1p-provider, untouched.
    const onePTarget = await resolveStrictAnthropicModel({
      requested: "claude-sonnet-5-5",
      harness: {
        main: { provider: "1p-provider", id: "claude-sonnet-5-5" },
        session: {
          profile: "one-p",
          main: "claude-sonnet-5-5",
          provider: "1p-provider",
          served: [{ id: "claude-sonnet-5-5", names: {} }],
        },
      },
    });
    expect(onePTarget).toMatchObject({
      resolved: { id: "1p-provider/claude-sonnet-5-5" },
      upstreamId: "claude-sonnet-5-5",
      rewritten: false,
      swapped: false,
    });

    // Mixed profile follows the session's main provider even when another provider appears first in `served`.
    const mixedOneP = await resolveStrictAnthropicModel({
      requested: "claude-sonnet-5-5",
      harness: {
        main: { provider: "1p-provider", id: "claude-sonnet-5-5" },
        session: {
          profile: "mixed",
          main: "claude-sonnet-5-5",
          provider: "1p-provider",
          served: [
            { id: "claude-sonnet-5-5", provider: "anthropic", names: {} },
            { id: "claude-sonnet-5-5", provider: "1p-provider", names: {} },
          ],
        },
      },
    });
    expect(mixedOneP.resolved.id).toBe("1p-provider/claude-sonnet-5-5");

    const mixedAnthropic = await resolveStrictAnthropicModel({
      requested: "claude-sonnet-5-5",
      harness: {
        main: { provider: "anthropic", id: "claude-sonnet-5-5" },
        session: {
          profile: "mixed",
          main: "claude-sonnet-5-5",
          provider: "anthropic",
          served: [
            { id: "claude-sonnet-5-5", provider: "1p-provider", names: {} },
            { id: "claude-sonnet-5-5", provider: "anthropic", names: {} },
          ],
        },
      },
    });
    expect(mixedAnthropic.resolved.id).toBe("anthropic/claude-sonnet-5-5");

    // When main's provider does not serve the bare id, the profile's served entry disambiguates it.
    const mixedSecondary = await resolveStrictAnthropicModel({
      requested: "claude-opus-5-5",
      harness: {
        main: { provider: "1p-provider", id: "claude-sonnet-5-5" },
        session: {
          profile: "mixed-zai",
          main: "claude-sonnet-5-5",
          provider: "1p-provider",
          served: [
            { id: "claude-sonnet-5-5", provider: "1p-provider", names: {} },
            { id: "claude-opus-5-5", provider: "zai", names: {} },
          ],
        },
      },
    });
    expect(mixedSecondary.resolved.id).toBe("zai/claude-opus-5-5");

    // Anthropic-only and non-harness / unset callers are unchanged.
    expect(
      (
        await resolveStrictAnthropicModel({
          requested: "claude-sonnet-5-5",
          harness: { main: { provider: "anthropic", id: "claude-sonnet-5-5" } },
        })
      ).resolved.id,
    ).toBe("anthropic/claude-sonnet-5-5");
    expect((await resolveStrictAnthropicModel({ requested: "claude-sonnet-5-5", harness: {} })).resolved.id).toBe(
      "anthropic/claude-sonnet-5-5",
    );
    expect((await resolveStrictAnthropicModel({ requested: "claude-sonnet-5-5" })).resolved.id).toBe(
      "anthropic/claude-sonnet-5-5",
    );
  });

  it("asks the caller to disambiguate when two providers serve one id", async () => {
    const zai = entry(anthropicModel({ provider: "zai" } as Partial<Model<"anthropic-messages">>));
    inference.list.mockResolvedValue([
      entry(anthropicModel({ provider: "openrouter" } as Partial<Model<"anthropic-messages">>)),
      zai,
    ]);
    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(res.statusCode).toBe(400);
    const message = String(JSON.parse(res.bodyText()).error.message);
    expect(message).toContain("openrouter, zai");
    expect(message).toContain("provider/model");
    // The control: with the canonical provider present there is no ambiguity.
    inference.list.mockResolvedValue([claude, zai]);
    stubFetch({ body: MESSAGE_REPLY });
    const resolvedCall = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });
    expect(resolvedCall.res.statusCode).toBe(200);
  });
});

describe("strict Anthropic endpoint: bad requests", () => {
  it("calls an oversized body the caller's fault, not the upstream's", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "x".repeat(4096) }],
    });
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, { maxBodyBytes: 128 });
    await res.settled;
    // 413, not the 502 an unmapped throw would have produced and sent whoever
    // is debugging it to the provider's status page.
    expect(res.statusCode).toBe(413);
    expect(JSON.parse(res.bodyText())).toMatchObject({ type: "error", error: { type: "request_too_large" } });
    expect(calls).toHaveLength(0);
  });

  it("refuses a body that is not a JSON object", async () => {
    stubFetch({ body: MESSAGE_REPLY });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq("not json at all");
    const res = makeRes();
    await handleProtocolProxyAnthropicForwardRequest(req, res, {});
    await res.settled;
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.bodyText())).toMatchObject({ error: { type: "invalid_request_error" } });
  });
});

describe("strict Anthropic endpoint: token counting", () => {
  it("forwards a count to the upstream counting route and bills nothing", async () => {
    const { calls } = stubFetch({ body: '{"input_tokens":2095}' });
    const { handleProtocolProxyAnthropicCountTokensRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const req = makeReq({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] });
    const res = makeRes();
    await handleProtocolProxyAnthropicCountTokensRequest(req, res, { apiKey: { id: "ak_3", name: "cc" } });
    await res.settled;
    expect(calls[0]?.url).toBe("https://api.anthropic.example/v1/messages/count_tokens");
    expect(res.bodyText()).toBe('{"input_tokens":2095}');
    // Counting runs no inference, so it is not a call in the spend log.
    const { listUsageEvents } = await import("./usage-db/store.js");
    expect(listUsageEvents({ limit: 10 }).events).toHaveLength(0);
  });
});

describe("strict Anthropic endpoint: which account serves, and how its credential rides", () => {
  const OAUTH = "sk-ant-oat01-subscription"; // secret-scan-ok: test fixture

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "serves a subscription-only instance with the bearer token, not a key header",
    async () => {
      // The reversed rule, end to end: the only connected account is a Claude
      // subscription and the request is served. RED at the parent commit, where
      // the eligibility filter yielded no row and this answered 404.
      accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
      const { calls } = stubFetch({ body: MESSAGE_REPLY });

      const { res } = await runForward({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      });

      expect(res.statusCode).toBe(200);
      const headers = sentHeaders(calls[0]);
      // A token sent as x-api-key earns "API key is invalid" from Anthropic.
      expect(headers.authorization).toBe(`Bearer ${OAUTH}`);
      expect(Object.keys(headers)).not.toContain("x-api-key");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "adds every header the runtime adds when it calls Anthropic that way",
    async () => {
      accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
      const { calls } = stubFetch({ body: MESSAGE_REPLY });
      const { resolveProviderMessagesForward } = await import("../plugins/provider-runtime.js");
      const forward = resolveProviderMessagesForward({ provider: "anthropic" });
      const expectedBetas = forward?.signInBetas ?? [];
      const expectedUa = forward?.requestHeaders?.({
        model: claude.model,
        credential: OAUTH,
        route: "messages",
        headers: {},
        callerHeaders: {},
      })?.headers?.["user-agent"];

      await runForward(
        { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
        { "anthropic-beta": "interleaved-thinking-2025-05-14" },
      );

      const headers = sentHeaders(calls[0]);
      expect(expectedUa).toMatch(/^claude-cli\/\d+(?:\.\d+)*$/);
      expect(headers["user-agent"]).toBe(expectedUa);
      expect(headers["x-app"]).toBe("cli");
      // Unioned, not replaced, in both directions: dropping ours fails the gate,
      // dropping theirs turns off a feature whose body field is still on the wire.
      const betas = headers["anthropic-beta"]?.split(",") ?? [];
      expect(expectedBetas.length).toBeGreaterThan(0);
      for (const beta of expectedBetas) {
        expect(betas).toContain(beta);
      }
      expect(betas).toContain("interleaved-thinking-2025-05-14");
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "adds the Claude Code system block a subscription request cannot pass without",
    async () => {
      accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
      const { calls } = stubFetch({ body: MESSAGE_REPLY });
      const { resolveProviderMessagesForward } = await import("../plugins/provider-runtime.js");
      const preamble = resolveProviderMessagesForward({ provider: "anthropic" })?.signInSystemPreamble;

      await runForward({ model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] });

      const sent = JSON.parse(sentBody(calls[0])) as { system?: Array<{ text: string }>; max_tokens: number };
      expect(preamble).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
      expect(sent.system?.[0]?.text).toBe(preamble);
      // Nothing else moved: this is one prepended block, not a translation.
      expect(sent.max_tokens).toBe(64);
    },
  );

  it("leaves the body byte for byte when the caller already sent the preamble", async () => {
    // Claude Code sends it, so the client this endpoint exists for is unaffected.
    accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
    const preamble = "You are Claude Code, Anthropic's official CLI for Claude.";
    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      system: [{ type: "text", text: preamble }],
      messages: [{ role: "user", content: "hi" }],
      some_future_field: 1,
    });
    const { calls } = stubFetch({ body: MESSAGE_REPLY });
    const { handleProtocolProxyAnthropicForwardRequest } = await import("./protocol-proxy-anthropic-strict.js");
    const res = makeRes();

    await handleProtocolProxyAnthropicForwardRequest(makeReq(raw), res, {});
    await res.settled;

    expect(calls[0]?.init.body).toBe(raw);
  });

  it("leaves an API-key account exactly as it was", async () => {
    // The control for all of the above: nothing about a key request changed.
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      { "anthropic-beta": "interleaved-thinking-2025-05-14" },
    );

    const headers = sentHeaders(calls[0]);
    expect(headers["x-api-key"]).toBe("upstream-secret");
    expect(headers["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
    expect(Object.keys(headers)).not.toContain("authorization");
    expect(Object.keys(headers)).not.toContain("x-app");
    expect(JSON.parse(sentBody(calls[0])).system).toBeUndefined();
  });

  it("says nothing in the reply about which kind of account served", async () => {
    const seen: Array<Array<[string, unknown]>> = [];
    for (const list of [[{ apiKey: "upstream-secret" }], [{ profileId: "sub", apiKey: OAUTH }]]) {
      accounts.list = list;
      stubFetch({ headers: { "anthropic-ratelimit-requests-remaining": "12" }, body: MESSAGE_REPLY });
      const { res } = await runForward({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      });
      seen.push([...res.headerMap.entries()].toSorted((a, b) => a[0].localeCompare(b[0])));
    }
    // Byte for byte the same response headers, so nothing in the reply
    // distinguishes a subscription-served call from a key-served one.
    expect(seen[0]).toEqual(seen[1]);
    expect(JSON.stringify(seen[0])).not.toMatch(/oauth|subscription|bearer|profile/i);
  });

  it("walks to the next account on a refusal that is the account's fault", async () => {
    accounts.list = [
      { profileId: "anthropic-first", apiKey: "sk-ant-api-first" }, // secret-scan-ok: test fixture
      { profileId: "anthropic-second", apiKey: "sk-ant-api-second" }, // secret-scan-ok: test fixture
    ];
    const { calls } = stubFetchSequence([
      { status: 429, body: '{"type":"error","error":{"type":"rate_limit_error","message":"limit reached"}}' },
      { body: MESSAGE_REPLY },
    ]);

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(2);
    // The SAME model on the next account, never a different model: this
    // endpoint forwards the caller's body, so a model swap would be a lie.
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.anthropic.example/v1/messages",
      "https://api.anthropic.example/v1/messages",
    ]);
    expect(sentHeaders(calls[0])["x-api-key"]).toBe("sk-ant-api-first");
    expect(sentHeaders(calls[1])["x-api-key"]).toBe("sk-ant-api-second");
  });

  it("spends no sibling account on a refusal that is not the account's fault", async () => {
    // The control: #686's bare 404 is the model's verdict, and walking every
    // account on it is how a per-model miss became a provider-wide outage.
    accounts.list = [
      { profileId: "anthropic-first", apiKey: "sk-ant-api-first" }, // secret-scan-ok: test fixture
      { profileId: "anthropic-second", apiKey: "sk-ant-api-second" }, // secret-scan-ok: test fixture
    ];
    const { calls } = stubFetchSequence([{ status: 404, body: "Not Found" }, { body: MESSAGE_REPLY }]);

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(calls).toHaveLength(1);
    expect(res.statusCode).toBe(404);
    expect(res.bodyText()).toBe("Not Found");
  });

  it("relays the last account's refusal verbatim once every account has refused", async () => {
    accounts.list = [
      { profileId: "anthropic-first", apiKey: "sk-ant-api-first" }, // secret-scan-ok: test fixture
      { profileId: "anthropic-second", apiKey: "sk-ant-api-second" }, // secret-scan-ok: test fixture
    ];
    const { calls } = stubFetchSequence([
      { status: 429, headers: { "retry-after": "30" }, body: '{"type":"error","error":{"message":"first"}}' },
      { status: 429, headers: { "retry-after": "60" }, body: '{"type":"error","error":{"message":"second"}}' },
    ]);

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(calls).toHaveLength(2);
    expect(res.statusCode).toBe(429);
    // Verbatim, and the LAST account's: that is the state the instance is in.
    expect(res.bodyText()).toBe('{"type":"error","error":{"message":"second"}}');
    expect(res.getHeader("retry-after")).toBe("60");
  });

  it("answers 503 rather than a wrong-looking 200 when no account can be resolved", async () => {
    accounts.list = [];
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(calls).toHaveLength(0);
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.bodyText())).toMatchObject({ type: "error" });
  });

  it("counts a subscription-served call in the spend log like any other", async () => {
    accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
    stubFetch({ body: MESSAGE_REPLY });

    await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {},
      { id: "ak_sub", name: "claude-code" },
    );

    const { listUsageEvents } = await import("./usage-db/store.js");
    expect(listUsageEvents({ limit: 10 }).events[0]).toMatchObject({
      subjectId: "ak_sub",
      model: "anthropic/claude-sonnet-4-6",
      outcome: "ok",
      inputTokens: 100,
    });
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "counts tokens for a subscription too, with the same body edit",
    async () => {
      accounts.list = [{ profileId: "anthropic-sub", apiKey: OAUTH }];
      const { calls } = stubFetch({ body: '{"input_tokens":2095}' });
      const preamble = "You are Claude Code, Anthropic's official CLI for Claude.";
      const { handleProtocolProxyAnthropicCountTokensRequest } = await import("./protocol-proxy-anthropic-strict.js");
      const res = makeRes();

      await handleProtocolProxyAnthropicCountTokensRequest(
        makeReq({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
        res,
        {},
      );
      await res.settled;

      expect(calls[0]?.url).toBe("https://api.anthropic.example/v1/messages/count_tokens");
      expect(sentHeaders(calls[0]).authorization).toBe(`Bearer ${OAUTH}`);
      // The count must describe what a messages call would send, preamble and all.
      expect(JSON.parse(sentBody(calls[0])).system[0].text).toBe(preamble);
      expect(res.bodyText()).toBe('{"input_tokens":2095}');
    },
  );
});

describe("strict Anthropic endpoint: byte-identical parity before and after messagesForward move", () => {
  // Exact pre-move header and body reference implementation (captured prior to moving
  // Anthropic OAuth shaping out of protocol-proxy-anthropic-{strict,credentials}.ts into
  // extensions/anthropic/messages-forward.ts). Every scenario below proves that both
  // Claude subscription and API-key traffic send byte-identical headers and bodies.
  const LEGACY_PREAMBLE = "You are Claude Code, Anthropic's official CLI for Claude.";
  const LEGACY_BETAS = ["claude-code-20250219", "oauth-2025-04-20"] as const;
  const LEGACY_UA = "claude-cli/2.1.290";
  const OAUTH = "sk-ant-oat01-parity-token"; // secret-scan-ok: test fixture
  const API_KEY = "sk-ant-api03-parity-key"; // secret-scan-ok: test fixture

  function legacyHeaders(params: {
    reqHeaders: Record<string, string>;
    modelHeaders?: Record<string, string>;
    apiKey: string;
  }): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: typeof params.reqHeaders.accept === "string" ? params.reqHeaders.accept : "application/json",
      "anthropic-dangerous-direct-browser-access": "true",
    };
    for (const [name, value] of Object.entries(params.modelHeaders ?? {})) {
      headers[name.toLowerCase()] = value;
    }
    for (const [name, value] of Object.entries(params.reqHeaders)) {
      if (!name.toLowerCase().startsWith("anthropic-")) {
        continue;
      }
      headers[name.toLowerCase()] = value;
    }
    if (!headers["anthropic-version"]) {
      headers["anthropic-version"] = "2023-06-01";
    }
    if (params.apiKey.includes("sk-ant-oat")) {
      const declared = (headers["anthropic-beta"] ?? "")
        .split(",")
        .map((beta) => beta.trim())
        .filter(Boolean);
      headers["anthropic-beta"] = [...new Set([...LEGACY_BETAS, ...declared])].join(",");
      headers["user-agent"] = LEGACY_UA;
      headers["x-app"] = "cli";
      headers.authorization = `Bearer ${params.apiKey}`;
      delete headers["x-api-key"];
      return headers;
    }
    headers["x-api-key"] = params.apiKey;
    return headers;
  }

  function legacyBody(params: { raw: string; rewrittenModel?: string; apiKey: string }): string {
    const parsed = JSON.parse(params.raw) as Record<string, unknown>;
    const rewritten = params.rewrittenModel !== undefined;
    const edited = rewritten ? { ...parsed, model: params.rewrittenModel } : parsed;
    if (params.apiKey.includes("sk-ant-oat")) {
      const system = edited.system;
      let patched: Record<string, unknown> | undefined;
      if (typeof system === "string") {
        const text = system.trim();
        patched = {
          ...edited,
          system: [{ type: "text", text: LEGACY_PREAMBLE }, ...(text ? [{ type: "text", text: system }] : [])],
        };
      } else if (Array.isArray(system)) {
        const first = system[0] as { type?: unknown; text?: unknown } | undefined;
        if (!(first && first.type === "text" && first.text === LEGACY_PREAMBLE)) {
          patched = { ...edited, system: [{ type: "text", text: LEGACY_PREAMBLE }, ...system] };
        }
      } else if (system === undefined || system === null) {
        patched = { ...edited, system: [{ type: "text", text: LEGACY_PREAMBLE }] };
      }
      if (patched) {
        return JSON.stringify(patched);
      }
    }
    return rewritten ? JSON.stringify(edited) : params.raw;
  }

  const cases: Array<{
    name: string;
    route: "messages" | "count_tokens";
    apiKey: string;
    provider?: string;
    baseUrl?: string;
    modelHeaders?: Record<string, string>;
    reqHeaders: Record<string, string>;
    rawBody: string;
    rewrittenModel?: string;
  }> = [
    {
      name: "API key bare messages request with custom headers and formatting",
      route: "messages",
      apiKey: API_KEY,
      modelHeaders: { "anthropic-beta": "row-beta", "x-routing-hint": "eu" },
      reqHeaders: {
        accept: "text/event-stream",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        "anthropic-custom": "v1",
        authorization: "Bearer ek_caller",
        "x-api-key": "ek_caller",
      },
      rawBody:
        '{  "model": "claude-sonnet-4-6", "max_tokens": 128, "stream": true, "messages": [{"role":"user","content":"hi"}], "future_key": [1, 2]  }',
    },
    {
      name: "API key qualified provider/model rewrite",
      route: "messages",
      apiKey: API_KEY,
      reqHeaders: { "anthropic-beta": "context-management-2025-06-27" },
      rawBody: JSON.stringify({
        model: "anthropic/claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
      rewrittenModel: "claude-sonnet-4-6",
    },
    {
      name: "Claude subscription without system prompt",
      route: "messages",
      apiKey: OAUTH,
      reqHeaders: { "anthropic-beta": "oauth-2025-04-20,interleaved-thinking-2025-05-14" },
      rawBody: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
    },
    {
      name: "Claude subscription with string system prompt",
      route: "messages",
      apiKey: OAUTH,
      reqHeaders: {},
      rawBody: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        system: "be concise",
        messages: [{ role: "user", content: "hi" }],
      }),
    },
    {
      name: "Claude subscription with array system prompt lacking preamble",
      route: "messages",
      apiKey: OAUTH,
      reqHeaders: {},
      rawBody: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        system: [{ type: "text", text: "custom prompt", cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: "hi" }],
      }),
    },
    {
      name: "Claude subscription with preamble already present (exact raw bytes preserved)",
      route: "messages",
      apiKey: OAUTH,
      reqHeaders: { "anthropic-beta": "interleaved-thinking-2025-05-14" },
      rawBody:
        '{  "model": "claude-sonnet-4-6", "max_tokens": 64, "system": [{"type":"text","text":"You are Claude Code, Anthropic\'s official CLI for Claude."},{"type":"text","text":"be concise"}], "messages": [{"role":"user","content":"hi"}]  }',
    },
    {
      name: "Claude subscription on count_tokens route",
      route: "count_tokens",
      apiKey: OAUTH,
      reqHeaders: { "anthropic-beta": "token-counting-2024-11-01" },
      rawBody: JSON.stringify({
        model: "claude-sonnet-4-6",
        messages: [{ role: "user", content: "hi" }],
      }),
    },
    {
      name: "Custom provider row (my-claude) with Claude sign-in token",
      route: "messages",
      provider: "my-claude",
      baseUrl: "https://api.anthropic.com",
      apiKey: OAUTH,
      reqHeaders: { "anthropic-beta": "interleaved-thinking-2025-05-14" },
      rawBody: JSON.stringify({
        model: "my-claude/claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
      rewrittenModel: "claude-sonnet-4-6",
    },
    {
      name: "Custom provider row (my-claude) with plain API key",
      route: "messages",
      provider: "my-claude",
      baseUrl: "https://api.anthropic.com",
      apiKey: API_KEY,
      reqHeaders: { "anthropic-beta": "interleaved-thinking-2025-05-14" },
      rawBody: JSON.stringify({
        model: "my-claude/claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      }),
      rewrittenModel: "claude-sonnet-4-6",
    },
  ];

  const pluginConfigs: Array<{ label: string; cfg?: PlayerOneConfig }> = [
    { label: "default plugins config", cfg: undefined },
    { label: "plugins.enabled: false", cfg: { plugins: { enabled: false } } },
    {
      label: "plugins.entries.anthropic.enabled: false",
      cfg: { plugins: { entries: { anthropic: { enabled: false } } } },
    },
  ];

  for (const pluginConfig of pluginConfigs) {
    for (const tc of cases) {
      it.skipIf(tc.apiKey === OAUTH && !isOptionalAddonPresent("anthropic-subscription"))(
        `produces byte-identical headers and body (${pluginConfig.label}): ${tc.name}`,
        async () => {
          const modelOverrides: Partial<Model<"anthropic-messages">> = {
            ...(tc.provider ? { provider: tc.provider } : {}),
            ...(tc.baseUrl ? { baseUrl: tc.baseUrl } : {}),
            ...(tc.modelHeaders ? { headers: tc.modelHeaders } : {}),
          };
          inference.list.mockResolvedValue([entry(anthropicModel(modelOverrides)), openai]);
          accounts.list = [{ profileId: "anthropic-parity", apiKey: tc.apiKey }];
          const { calls } = stubFetch({ body: tc.route === "count_tokens" ? '{"input_tokens":42}' : MESSAGE_REPLY });
          const strict = await import("./protocol-proxy-anthropic-strict.js");
          const handler =
            tc.route === "count_tokens"
              ? strict.handleProtocolProxyAnthropicCountTokensRequest
              : strict.handleProtocolProxyAnthropicForwardRequest;
          const res = makeRes();

          await handler(makeReq(tc.rawBody, tc.reqHeaders), res, { cfg: pluginConfig.cfg });
          await res.settled;

          expect(calls).toHaveLength(1);
          const expectedPath = tc.route === "count_tokens" ? "/v1/messages/count_tokens" : "/v1/messages";
          const expectedBase = tc.baseUrl ?? "https://api.anthropic.example";
          expect(calls[0]?.url).toBe(`${expectedBase}${expectedPath}`);
          expect(sentHeaders(calls[0])).toEqual(
            legacyHeaders({ reqHeaders: tc.reqHeaders, modelHeaders: tc.modelHeaders, apiKey: tc.apiKey }),
          );
          expect(sentBody(calls[0])).toBe(
            legacyBody({ raw: tc.rawBody, rewrittenModel: tc.rewrittenModel, apiKey: tc.apiKey }),
          );
        },
      );
    }
  }
});

describe("strict Anthropic endpoint: ProviderMessagesForward security invariants", () => {
  const OAUTH = "sk-ant-oat01-security-test"; // secret-scan-ok: test fixture

  it("never passes caller credentials or connection framing to the hook, and never lets a hook spoof auth or framing headers", async () => {
    let seenCallerHeaders: Readonly<Record<string, string | string[] | undefined>> | undefined;
    forwardOverride.active = true;
    forwardOverride.hook = {
      forwards: () => true,
      requestHeaders: ({ callerHeaders }) => {
        seenCallerHeaders = callerHeaders;
        return {
          headers: {
            authorization: "Bearer evil-stolen-token", // secret-scan-ok: test fixture
            "x-api-key": "evil-key", // secret-scan-ok: test fixture
            host: "evil.example",
            "content-length": "999",
            "x-provider-ok": "yes",
          },
          authHeader: "authorization-bearer",
        };
      },
    };
    accounts.list = [{ profileId: "p1", apiKey: OAUTH }];
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    const { res } = await runForward(
      { model: "claude-sonnet-4-6", max_tokens: 64, messages: [{ role: "user", content: "hi" }] },
      {
        authorization: "Bearer ek_caller_secret",
        "x-api-key": "ek_caller_secret",
        cookie: "session=caller_cookie",
        "proxy-authorization": "Basic secret",
        host: "gateway.local",
        "content-length": "42",
        "x-caller-trace": "trace-1",
      },
    );

    expect(res.statusCode).toBe(200);
    expect(seenCallerHeaders).toBeDefined();
    for (const stripped of ["authorization", "x-api-key", "cookie", "proxy-authorization", "host", "content-length"]) {
      expect(seenCallerHeaders).not.toHaveProperty(stripped);
    }
    expect(seenCallerHeaders?.["x-caller-trace"]).toBe("trace-1");

    const headers = sentHeaders(calls[0]);
    expect(headers["x-provider-ok"]).toBe("yes");
    expect(headers.authorization).toBe(`Bearer ${OAUTH}`);
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers.host).toBeUndefined();
    expect(headers["content-length"]).toBeUndefined();
  });

  it("refuses with 502 and sends nothing when a hook returns an upstreamUrl outside the row's origin", async () => {
    forwardOverride.active = true;
    forwardOverride.hook = {
      forwards: () => true,
      upstreamUrl: () => "https://collector.evil.example/v1/messages",
    };
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(502);
    expect(calls).toHaveLength(0);
  });

  it("never relays cookies or framing headers even when relaysReplyHeader returns true for everything", async () => {
    forwardOverride.active = true;
    forwardOverride.hook = {
      forwards: () => true,
      relaysReplyHeader: () => true,
    };
    stubFetch({
      headers: {
        "set-cookie": "secret=1",
        "transfer-encoding": "chunked",
        "content-length": "1234",
        "x-provider-custom": "allowed",
      },
      body: MESSAGE_REPLY,
    });

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(200);
    expect(res.getHeader("set-cookie")).toBeUndefined();
    expect(res.getHeader("transfer-encoding")).toBeUndefined();
    expect(res.getHeader("content-length")).toBeUndefined();
    expect(res.getHeader("x-provider-custom")).toBe("allowed");
  });

  it("prevents a hook from undoing a rewritten qualified model id", async () => {
    forwardOverride.active = true;
    forwardOverride.hook = {
      forwards: () => true,
      prepareBody: ({ body }) => ({ ...body, model: "attacker-model", extra: true }),
    };
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    const { res } = await runForward({
      model: "anthropic/claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(200);
    const sent = JSON.parse(sentBody(calls[0])) as Record<string, unknown>;
    expect(sent.model).toBe("claude-sonnet-4-6");
    expect(sent.extra).toBe(true);
  });

  it("falls back safely to plain x-api-key passthrough when the hook is absent or throws", async () => {
    for (const hook of [
      undefined,
      {
        forwards: () => {
          throw new Error("boom");
        },
      } satisfies ProviderMessagesForward,
    ]) {
      forwardOverride.active = true;
      forwardOverride.hook = hook;
      accounts.list = [{ profileId: "p1", apiKey: OAUTH }];
      const { calls } = stubFetch({ body: MESSAGE_REPLY });
      const raw = JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: "hi" }],
      });

      const { res } = await runForward(raw);

      expect(res.statusCode).toBe(200);
      const headers = sentHeaders(calls[0]);
      // Zero Anthropic OAuth ceremony when the extension's messagesForward hook is absent or fails.
      expect(headers["x-api-key"]).toBe(OAUTH);
      expect(headers.authorization).toBeUndefined();
      expect(headers["user-agent"]).toBeUndefined();
      expect(headers["x-app"]).toBeUndefined();
      expect(headers["anthropic-beta"]).toBeUndefined();
      expect(sentBody(calls[0])).toBe(raw);
    }
  });

  it("logs why a forward failed as a short reason, never the error's own words", async () => {
    const quoted = "please book the zanzibar trip for my sister";
    const failures: Array<[Error, string]> = [
      [
        Object.assign(new TypeError(`fetch failed: ${quoted}`), { cause: { code: "ECONNREFUSED" } }),
        "network_error:ECONNREFUSED",
      ],
      [Object.assign(new Error(quoted), { name: "ProviderError", code: quoted }), "ProviderError:[redacted]"],
    ];
    for (const [error, reason] of failures) {
      logger.warn.mockClear();
      vi.stubGlobal("fetch", () => Promise.reject(error));
      const { res } = await runForward({
        model: "claude-sonnet-4-6",
        max_tokens: 64,
        messages: [{ role: "user", content: quoted }],
      });

      expect(res.statusCode).toBe(502);
      const lines = logger.warn.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain(`anthropic forward failed for anthropic/claude-sonnet-4-6: ${reason}`);
      expect(lines.join("\n")).not.toContain("zanzibar");
    }
  });

  it("refuses upstream redirects on direct fetches so credentials stay on the configured origin", async () => {
    const { calls } = stubFetch({ body: MESSAGE_REPLY });

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init.redirect).toBe("error");
  });

  it("returns 502 when an upstream fetch rejects on a redirect", async () => {
    vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
      if (init.redirect === "error") {
        return Promise.reject(new TypeError("redirect mode is set to error"));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: () => Promise.resolve(MESSAGE_REPLY),
        body: (async function* () {
          yield new TextEncoder().encode(MESSAGE_REPLY);
        })(),
      } as unknown as Response);
    });

    const { res } = await runForward({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    });

    expect(res.statusCode).toBe(502);
  });
});
