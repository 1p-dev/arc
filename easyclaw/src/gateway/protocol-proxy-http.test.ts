process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedGatewayAuth } from "./auth.js";

vi.mock("../agents/model-auth.js", () => ({
  resolveApiKeyForProvider: vi.fn(),
}));

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(),
}));

vi.mock("../agents/tools/model-config.helpers.js", () => ({
  hasAuthForProvider: vi.fn(),
}));

vi.mock("../commands/agent.js", () => ({
  agentCommandFromIngress: vi.fn(),
}));

type ProxyModule = typeof import("./protocol-proxy-http.js");
type ApiKeysStoreModule = typeof import("./api-keys-store.js");
type EasyDbModule = typeof import("../easy-db/database.js");
type AgentCommandModule = typeof import("../commands/agent.js");
type ModelCatalogModule = typeof import("../agents/model-catalog.js");
type ModelConfigHelpersModule = typeof import("../agents/tools/model-config.helpers.js");

let proxy: ProxyModule;
let apiKeys: ApiKeysStoreModule; // secret-scan-ok
let easyDb: EasyDbModule;
let agentCommand: AgentCommandModule;
let modelCatalog: ModelCatalogModule;
let modelConfigHelpers: ModelConfigHelpersModule;
let directory = "";

const gatewayAuth: ResolvedGatewayAuth = {
  mode: "token",
  token: "gw-secret",
  password: undefined,
  allowTailscale: false,
};

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "protocol-proxy-http-"));
  easyDb = await import("../easy-db/database.js");
  easyDb.setEasyDbPathForTests(join(directory, "easy.db"));
  apiKeys = await import("./api-keys-store.js");
  agentCommand = await import("../commands/agent.js");
  modelCatalog = await import("../agents/model-catalog.js");
  modelConfigHelpers = await import("../agents/tools/model-config.helpers.js");
  proxy = await import("./protocol-proxy-http.js");
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(agentCommand.agentCommandFromIngress).mockResolvedValue({
    payloads: [{ text: "ok" }],
    meta: { agentMeta: { usage: { input: 1, output: 1, total: 2 } } },
  } as never);
  vi.mocked(modelCatalog.loadModelCatalog).mockResolvedValue([
    { provider: "openai-codex", id: "gpt-5.6-sol", name: "GPT-5.6 Sol" },
    { provider: "anthropic", id: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { provider: "custom", id: "team/model", name: "Team Model" },
  ]);
  vi.mocked(modelConfigHelpers.hasAuthForProvider).mockImplementation(
    ({ provider }) => provider !== "custom",
  );
});

afterAll(() => {
  easyDb.closeEasyDb();
  easyDb.setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function makeReq(params: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = params.method ?? "POST";
  req.url = params.url;
  req.headers = {};
  for (const [name, value] of Object.entries(params.headers ?? {})) {
    req.headers[name.toLowerCase()] = value;
  }
  if (params.body !== undefined) {
    req.push(JSON.stringify(params.body));
  }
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
  res.flushHeaders = () => {};
  res.bodyText = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function runRequest(params: {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}) {
  const req = makeReq(params);
  const res = makeRes();
  const claimed = await proxy.handleProtocolProxyHttpRequest(req, res, { auth: gatewayAuth });
  if (res.writableEnded) {
    await res.settled;
  }
  return { claimed, res };
}

describe("generic scoped completion endpoint", () => {
  it("does not claim the removed Anthropic-native route", async () => {
    const { claimed } = await runRequest({ method: "GET", url: "/proxy/anthropic/v1/models" });
    expect(claimed).toBe(false);
  });

  it("rejects an invalid scoped key with an OpenAI-shaped error", async () => {
    const { res } = await runRequest({
      url: "/proxy/openai/v1/chat/completions",
      headers: { authorization: "Bearer ek_invalid" },
      body: { model: "openai-codex/gpt-5.6-sol", messages: [] },
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.bodyText())).toMatchObject({
      error: { type: "invalid_request_error" },
    });
  });

  it("decodes provider/model and delegates execution to Pi", async () => {
    const { record, token } = apiKeys.createApiKey({ name: "test" });
    const { res } = await runRequest({
      url: "/proxy/openai/v1/chat/completions",
      headers: { authorization: `Bearer ${token}` },
      body: {
        model: "openai-codex/gpt-5.6-sol",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "read", parameters: {} } }],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(agentCommand.agentCommandFromIngress).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "openai-codex",
        model: "gpt-5.6-sol",
        senderIsOwner: false,
        allowCatalogModelOverride: true,
        clientTools: [
          expect.objectContaining({ function: expect.objectContaining({ name: "read" }) }),
        ],
      }),
      expect.anything(),
      expect.anything(),
    );
    expect(JSON.parse(res.bodyText())).toMatchObject({ model: "openai-codex/gpt-5.6-sol" });
    expect(apiKeys.listApiKeys().find((entry) => entry.id === record.id)?.useCount).toBe(1);
  });

  it("lists qualified models from the shared runtime catalogue", async () => {
    const { token } = apiKeys.createApiKey({ name: "models" });
    const { res } = await runRequest({
      method: "GET",
      url: "/proxy/openai/v1/models",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.bodyText()) as { data: Array<{ id: string }> };
    expect(body.data.map((entry) => entry.id)).toEqual([
      "openai-codex/gpt-5.6-sol",
      "anthropic/claude-opus-4-8",
    ]);
    expect(modelCatalog.loadModelCatalog).toHaveBeenCalledTimes(1);
  });
});
