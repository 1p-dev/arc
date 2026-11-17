import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatGptToken,
  CODEX_URL,
  installCodexNetwork,
  resolvedCodexRow,
  type CodexNetwork,
} from "../../test/helpers/codex-network.js";
import { scopePromptCacheKey } from "./protocol-proxy-responses-compat.js";

/**
 * One path, whole: a Responses request with a `prompt_cache_key`, through the
 * real handler to a faked ChatGPT backend. The streaming cases are forwarded
 * (protocol-proxy-responses-forward.ts); the non-streaming one goes through
 * `runProtocolProxyModel` and the real Codex adapter. The other tests stop at a
 * mocked run function or start below the handlers; this is the one that fails
 * when the halves disagree about what the cache key is, who it belongs to, or
 * how the call is sent.
 */

const inference = vi.hoisted(() => ({ resolve: vi.fn() }));

// Only model resolution is replaced; the run function is the real one.
vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: inference.resolve,
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn() }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));

const KEY_A = { id: "key-a", name: "Key A" };
const KEY_B = { id: "key-b", name: "Key B" };

function makeReq(body: unknown): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify(body));
  req.complete = true;
  req.push(null);
  return req;
}

function makeRes() {
  const chunks: Buffer[] = [];
  let headersSent = false;
  let finished!: () => void;
  const settled = new Promise<void>((resolve) => (finished = resolve));
  const res = new Writable({
    write(chunk, _encoding, callback) {
      headersSent = true;
      chunks.push(Buffer.from(chunk));
      callback();
    },
  }) as unknown as ServerResponse & { text: () => string; settled: Promise<void> };
  res.once("finish", finished);
  res.statusCode = 200;
  res.settled = settled;
  res.setHeader = (() => res) as never;
  res.getHeader = () => undefined;
  Object.defineProperty(res, "headersSent", { get: () => headersSent });
  res.flushHeaders = () => {
    headersSent = true;
  };
  res.text = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function respond(apiKey: { id: string; name: string }, body: Record<string, unknown>) {
  const { handleProtocolProxyResponsesRequest } = await import("./protocol-proxy-openai.js");
  const res = makeRes();
  await handleProtocolProxyResponsesRequest(makeReq(body), res, { apiKey });
  if (res.writableEnded) {
    await res.settled;
  }
  return res;
}

describe("a Responses request to a ChatGPT-subscription row, handler to backend", () => {
  let network: CodexNetwork;
  const token = chatGptToken("acct-operator"); // secret-scan-ok: a fake JWT the test builds

  beforeEach(() => {
    network = installCodexNetwork();
    inference.resolve.mockResolvedValue(resolvedCodexRow(token));
  });

  afterEach(() => {
    network.restore();
  });

  it("carries the caller's prompt_cache_key to the backend scoped to the calling key, over SSE, with no socket", async () => {
    const request = {
      model: resolvedCodexRow(token).id,
      stream: true,
      input: "fix the bug",
      instructions: "be brief",
      reasoning: { effort: "high" },
      prompt_cache_key: "019a1c0e-6f4b-7c3a-9d2e-5b8a4c7e1f20",
    };

    const res = await respond(KEY_A, request);

    expect(res.statusCode).toBe(200);
    expect(res.text()).toContain("response.completed");
    expect(network.sockets).toEqual([]);
    expect(network.fetches).toHaveLength(1);
    const [call] = network.fetches;
    const scoped = scopePromptCacheKey(KEY_A.id, request.prompt_cache_key);
    expect(call?.url).toBe(CODEX_URL);
    expect(call?.body).toMatchObject({
      store: false,
      stream: true,
      instructions: "be brief",
      reasoning: { effort: "high" },
      prompt_cache_key: scoped,
    });
    expect(call?.headers.get("session-id")).toBe(scoped);
    expect(call?.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(scoped).not.toContain(request.prompt_cache_key);
  });

  it("sends two keys that name the same prompt_cache_key two different ids, and the same key the same one", async () => {
    const request = { model: resolvedCodexRow(token).id, stream: true, input: "hi", prompt_cache_key: "shared" };

    await respond(KEY_A, request);
    await respond(KEY_B, request);
    await respond(KEY_A, request);

    const sent = network.fetches.map((call) => call.body.prompt_cache_key);
    expect(sent[0]).not.toBe(sent[1]);
    expect(sent[0]).toBe(sent[2]);
    expect(network.sockets).toEqual([]);
  });

  it("makes one request, and no retry, when the backend refuses the call", async () => {
    network.refuse();

    const res = await respond(KEY_A, {
      model: resolvedCodexRow(token).id,
      stream: false,
      input: "hi",
      prompt_cache_key: "refused",
    });

    expect(res.statusCode).toBe(502);
    expect(network.fetches).toHaveLength(1);
    expect(network.sockets).toEqual([]);
  });
});
