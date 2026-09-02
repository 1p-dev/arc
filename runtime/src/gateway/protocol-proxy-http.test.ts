process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";

import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedGatewayAuth } from "./auth.js";

const rawHandlers = vi.hoisted(() => ({
  chat: vi.fn(),
  models: vi.fn(),
  responses: vi.fn(),
}));

vi.mock("./protocol-proxy-openai.js", () => ({
  handleProtocolProxyChatRequest: rawHandlers.chat,
  handleProtocolProxyModelsRequest: rawHandlers.models,
  handleProtocolProxyResponsesRequest: rawHandlers.responses,
}));

type ProxyModule = typeof import("./protocol-proxy-http.js");
type ApiKeysStoreModule = typeof import("./api-keys-store.js");
type EasyDbModule = typeof import("../easy-db/database.js");

let proxy: ProxyModule;
let apiKeys: ApiKeysStoreModule; // secret-scan-ok
let easyDb: EasyDbModule;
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
  proxy = await import("./protocol-proxy-http.js");
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const handler of [rawHandlers.chat, rawHandlers.models, rawHandlers.responses]) {
    handler.mockImplementation((_req: unknown, res: ServerResponse) => {
      res.statusCode = 200;
      res.end();
      return Promise.resolve();
    });
  }
  rawHandlers.models.mockImplementation((res: ServerResponse) => {
    res.statusCode = 200;
    res.end();
    return Promise.resolve();
  });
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
  auth?: ResolvedGatewayAuth;
  maxBodyBytes?: number;
}) {
  const req = makeReq(params);
  const res = makeRes();
  const claimed = await proxy.handleProtocolProxyHttpRequest(req, res, {
    auth: params.auth ?? gatewayAuth,
    config: params.maxBodyBytes === undefined ? undefined : { maxBodyBytes: params.maxBodyBytes },
  });
  if (res.writableEnded) {
    await res.settled;
  }
  return { claimed, req, res };
}

describe("scoped raw inference endpoint", () => {
  it("claims only the OpenAI proxy namespace", async () => {
    expect((await runRequest({ method: "GET", url: "/proxy/anthropic/v1/models" })).claimed).toBe(
      false,
    );
    expect((await runRequest({ method: "GET", url: "/v1/models" })).claimed).toBe(false);
  });

  it("requires a scoped key independently of gateway auth mode", async () => {
    for (const auth of [gatewayAuth, { mode: "none", allowTailscale: false } as const]) {
      for (const headers of [
        undefined,
        { authorization: "Bearer gw-secret" },
        { authorization: "Bearer arbitrary" },
      ]) {
        const { res } = await runRequest({
          method: "GET",
          url: "/proxy/openai/v1/models",
          headers,
          auth,
        });
        expect(res.statusCode).toBe(401);
      }
    }
    expect(rawHandlers.models).not.toHaveBeenCalled();
  });

  it("rejects invalid, revoked, expired, and wrong-scope scoped keys", async () => {
    const revoked = apiKeys.createApiKey({ name: "revoked" });
    apiKeys.revokeApiKey(revoked.record.id);
    const expired = apiKeys.createApiKey({ name: "expired", expiresAt: Date.now() - 1 });
    const wrongScope = apiKeys.createApiKey({ name: "history", scopes: ["history.read"] });

    for (const token of ["ek_invalid", revoked.token, expired.token, wrongScope.token]) {
      const { res } = await runRequest({
        method: "GET",
        url: "/proxy/openai/v1/models",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.bodyText())).toMatchObject({
        error: { type: "invalid_request_error" },
      });
    }
    expect(rawHandlers.models).not.toHaveBeenCalled();
  });

  it("accepts scoped keys through bearer and x-api-key and meters once", async () => {
    for (const headerName of ["authorization", "x-api-key"] as const) {
      const { record, token } = apiKeys.createApiKey({ name: headerName });
      const value = headerName === "authorization" ? `Bearer ${token}` : token;
      const { res } = await runRequest({
        method: "GET",
        url: "/proxy/openai/v1/models",
        headers: { [headerName]: value },
      });
      expect(res.statusCode).toBe(200);
      expect(apiKeys.listApiKeys().find((entry) => entry.id === record.id)?.useCount).toBe(1);
    }
    expect(rawHandlers.models).toHaveBeenCalledTimes(2);
  });

  it("rejects all internal routing headers before raw dispatch", async () => {
    const { token } = apiKeys.createApiKey({ name: "routing" });
    for (const header of [
      "x-easy-agent-id",
      "x-easy-session-key",
      "x-easy-routing-surface",
      "x-openclaw-agent-id",
      "x-openclaw-session-key",
      "x-openclaw-transport",
    ]) {
      const { res } = await runRequest({
        url: "/proxy/openai/v1/chat/completions",
        headers: { authorization: `Bearer ${token}`, [header]: "main" },
        body: { model: "provider/model", messages: [{ role: "user", content: "hi" }] },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(rawHandlers.chat).not.toHaveBeenCalled();
  });

  it("dispatches Chat, Responses, and models only to raw handlers", async () => {
    const { token } = apiKeys.createApiKey({ name: "routes" });
    const headers = { authorization: `Bearer ${token}` };
    const chat = await runRequest({
      url: "/proxy/openai/v1/chat/completions",
      headers,
      body: { model: "provider/model", messages: [{ role: "user", content: "hi" }] },
      maxBodyBytes: 321,
    });
    const responses = await runRequest({
      url: "/proxy/openai/v1/responses",
      headers,
      body: { model: "provider/model", input: "hi" },
      maxBodyBytes: 654,
    });
    const models = await runRequest({
      method: "GET",
      url: "/proxy/openai/v1/models",
      headers,
    });

    expect(chat.res.statusCode).toBe(200);
    expect(responses.res.statusCode).toBe(200);
    expect(models.res.statusCode).toBe(200);
    expect(rawHandlers.chat).toHaveBeenCalledWith(
      chat.req,
      chat.res,
      expect.objectContaining({ maxBodyBytes: 321 }),
    );
    expect(rawHandlers.responses).toHaveBeenCalledWith(
      responses.req,
      responses.res,
      expect.objectContaining({ maxBodyBytes: 654 }),
    );
    expect(rawHandlers.models).toHaveBeenCalledWith(models.res, { cfg: undefined });
  });

  it("returns route-local 404 and 405 errors without dispatch", async () => {
    const { token } = apiKeys.createApiKey({ name: "methods" });
    const headers = { authorization: `Bearer ${token}` };
    const unknown = await runRequest({
      method: "GET",
      url: "/proxy/openai/v1/unknown",
      headers,
    });
    const wrongMethod = await runRequest({
      method: "GET",
      url: "/proxy/openai/v1/responses",
      headers,
    });

    expect(unknown.res.statusCode).toBe(404);
    expect(wrongMethod.res.statusCode).toBe(405);
    expect(wrongMethod.res.getHeader("allow")).toBe("POST");
    expect(rawHandlers.chat).not.toHaveBeenCalled();
    expect(rawHandlers.responses).not.toHaveBeenCalled();
    expect(rawHandlers.models).not.toHaveBeenCalled();
  });
});
