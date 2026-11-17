import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatGptToken,
  installCodexNetwork,
  resolvedCodexRow,
  type CodexNetwork,
} from "../../test/helpers/codex-network.js";

/**
 * One path, whole: a non-streaming Responses request to a ChatGPT-subscription
 * row, through the real handler, `runProtocolProxyModel` and the real Codex
 * adapter, to a faked ChatGPT backend. A streaming request to that row is the
 * provider's to forward (protocol-proxy-responses-forward.ts, tested there and
 * beside the OpenAI hook); here the provider's hook is absent, so it is
 * translated. The other tests stop at a mocked run function or start below the
 * handlers; this is the one that fails when the translating route and the real
 * adapter disagree about how the call is sent.
 */

const inference = vi.hoisted(() => ({ resolve: vi.fn() }));

// Only model resolution is replaced; the run function is the real one.
vi.mock("./protocol-proxy-inference.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./protocol-proxy-inference.js")>()),
  resolveProtocolProxyModel: inference.resolve,
}));
vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderResponsesForward: () => undefined,
}));
vi.mock("./usage-db/store.js", () => ({ recordUsageEvent: vi.fn() }));
vi.mock("./client-usage-store.js", () => ({ recordClientUsage: vi.fn() }));

const KEY_A = { id: "key-a", name: "Key A" };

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
