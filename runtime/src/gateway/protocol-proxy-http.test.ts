process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import { randomUUID } from "node:crypto";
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
  anthropicMessages: vi.fn(),
  anthropicModels: vi.fn(),
  anthropicCountUnsupported: vi.fn(),
  strictForward: vi.fn(),
  strictCount: vi.fn(),
}));

vi.mock("./protocol-proxy-openai.js", () => ({
  handleProtocolProxyChatRequest: rawHandlers.chat,
  handleProtocolProxyModelsRequest: rawHandlers.models,
  handleProtocolProxyResponsesRequest: rawHandlers.responses,
}));

vi.mock("./protocol-proxy-anthropic.js", () => ({
  handleProtocolProxyAnthropicMessagesRequest: rawHandlers.anthropicMessages,
  handleProtocolProxyAnthropicModelsRequest: rawHandlers.anthropicModels,
  handleProtocolProxyAnthropicCountTokensUnsupported: rawHandlers.anthropicCountUnsupported,
}));

vi.mock("./protocol-proxy-anthropic-strict.js", () => ({
  handleProtocolProxyAnthropicForwardRequest: rawHandlers.strictForward,
  handleProtocolProxyAnthropicCountTokensRequest: rawHandlers.strictCount,
}));

type ProxyModule = typeof import("./protocol-proxy-http.js");
type ApiKeysStoreModule = typeof import("./api-keys-store.js");
type PlayerOneDbModule = typeof import("../player-one-db/database.js");

let proxy: ProxyModule;
let apiKeys: ApiKeysStoreModule; // secret-scan-ok
let playerOneDb: PlayerOneDbModule;
let directory = "";

const gatewayAuth: ResolvedGatewayAuth = {
  mode: "token",
  token: "gw-secret",
  password: undefined,
  allowTailscale: false,
};

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "protocol-proxy-http-"));
  playerOneDb = await import("../player-one-db/database.js");
  playerOneDb.setPlayerOneDbPathForTests(join(directory, "1p.db"));
  apiKeys = await import("./api-keys-store.js");
  proxy = await import("./protocol-proxy-http.js");
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const handler of [
    rawHandlers.chat,
    rawHandlers.models,
    rawHandlers.responses,
    rawHandlers.anthropicMessages,
    rawHandlers.strictForward,
    rawHandlers.strictCount,
  ]) {
    handler.mockImplementation((_req: unknown, res: ServerResponse) => {
      res.statusCode = 200;
      res.end();
      return Promise.resolve();
    });
  }
  // The unsupported-count reply needs no request, so it is shaped like the
  // listing handlers rather than the forwarding ones.
  for (const handler of [rawHandlers.models, rawHandlers.anthropicModels, rawHandlers.anthropicCountUnsupported]) {
    handler.mockImplementation((res: ServerResponse) => {
      res.statusCode = 200;
      res.end();
      return Promise.resolve();
    });
  }
});

afterAll(() => {
  playerOneDb.closePlayerOneDb();
  playerOneDb.setPlayerOneDbPathForTests(null);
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

/** A live scoped key, in the header the proxy accepts it on. */
function keyHeader(): Record<string, string> {
  const { token } = apiKeys.createApiKey({ name: `route-${randomUUID()}` });
  return { authorization: `Bearer ${token}` };
}

describe("scoped raw inference endpoint", () => {
  // Was "claims only the OpenAI proxy namespace" while /proxy/anthropic was
  // the route removed in 2026-07. It exists again, as two endpoints, so the
  // assertion inverts here and keeps its controls.
  it("claims every registered proxy namespace and nothing else", async () => {
    for (const url of ["/proxy/openai/v1/models", "/proxy/anthropic/v1/models", "/proxy/anthropic-any/v1/models"]) {
      expect((await runRequest({ method: "GET", url })).claimed).toBe(true);
    }
    expect((await runRequest({ method: "GET", url: "/v1/models" })).claimed).toBe(false);
    expect((await runRequest({ method: "GET", url: "/proxy/gemini/v1/models" })).claimed).toBe(false);
    expect((await runRequest({ method: "GET", url: "/proxy/anthropic" })).claimed).toBe(false);
  });

  it("keeps the two Anthropic namespaces apart despite the shared prefix", async () => {
    // `/proxy/anthropic-any/...` must never be claimed by `/proxy/anthropic`:
    // the match is on the base path plus a slash, and that is the only thing
    // stopping every translating call from being forwarded strictly instead.
    await runRequest({ method: "POST", url: "/proxy/anthropic-any/v1/messages", headers: keyHeader() });
    expect(rawHandlers.anthropicMessages).toHaveBeenCalledTimes(1);
    expect(rawHandlers.strictForward).not.toHaveBeenCalled();

    await runRequest({ method: "POST", url: "/proxy/anthropic/v1/messages", headers: keyHeader() });
    expect(rawHandlers.strictForward).toHaveBeenCalledTimes(1);
    expect(rawHandlers.anthropicMessages).toHaveBeenCalledTimes(1);
  });

  it("routes each Anthropic path to the handler its descriptor names", async () => {
    await runRequest({ method: "POST", url: "/proxy/anthropic/v1/messages/count_tokens", headers: keyHeader() });
    expect(rawHandlers.strictCount).toHaveBeenCalledTimes(1);

    await runRequest({ method: "POST", url: "/proxy/anthropic-any/v1/messages/count_tokens", headers: keyHeader() });
    expect(rawHandlers.anthropicCountUnsupported).toHaveBeenCalledTimes(1);
    expect(rawHandlers.strictCount).toHaveBeenCalledTimes(1);

    // An OpenAI route on an Anthropic endpoint is not a route at all.
    const { res } = await runRequest({
      method: "POST",
      url: "/proxy/anthropic/v1/chat/completions",
      headers: keyHeader(),
    });
    expect(res.statusCode).toBe(404);
    expect(rawHandlers.chat).not.toHaveBeenCalled();
  });

  it("shapes a wrapper-level failure in the protocol the caller speaks", async () => {
    const openAi = await runRequest({ method: "GET", url: "/proxy/openai/v1/models" });
    expect(openAi.res.statusCode).toBe(401);
    expect(JSON.parse(openAi.res.bodyText())).toMatchObject({ error: { type: "invalid_request_error" } });

    for (const url of ["/proxy/anthropic/v1/models", "/proxy/anthropic-any/v1/models"]) {
      const { res } = await runRequest({ method: "GET", url });
      expect(res.statusCode).toBe(401);
      // An Anthropic client parsing an OpenAI envelope reports nothing useful.
      expect(JSON.parse(res.bodyText())).toEqual({
        type: "error",
        error: { type: "authentication_error", message: "Unauthorized." },
      });
    }
  });

  it("lists models per wire", async () => {
    await runRequest({ method: "GET", url: "/proxy/anthropic/v1/models", headers: keyHeader() });
    expect(rawHandlers.anthropicModels).toHaveBeenCalledTimes(1);
    expect(rawHandlers.anthropicModels.mock.calls[0]?.[1]).toMatchObject({ endpoint: { id: "anthropic" } });
    expect(rawHandlers.models).not.toHaveBeenCalled();

    await runRequest({ method: "GET", url: "/proxy/openai/v1/models", headers: keyHeader() });
    expect(rawHandlers.models).toHaveBeenCalledTimes(1);
  });

  it("requires a scoped key independently of gateway auth mode", async () => {
    for (const auth of [gatewayAuth, { mode: "none", allowTailscale: false } as const]) {
      for (const headers of [undefined, { authorization: "Bearer gw-secret" }, { authorization: "Bearer arbitrary" }]) {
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
      "x-player-one-agent-id",
      "x-player-one-session-key",
      "x-player-one-routing-surface",
      "x-player-one-transport",
      // The prefixes from before the rename: every reader still falls back to
      // them, so they are internal routing too (ruling 45).
      "x-easy-agent-id",
      "x-easy-session-key",
      "X-Easy-Routing-Surface",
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
    const { token, record } = apiKeys.createApiKey({ name: "routes" });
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
    expect(rawHandlers.chat).toHaveBeenCalledWith(chat.req, chat.res, expect.objectContaining({ maxBodyBytes: 321 }));
    expect(rawHandlers.responses).toHaveBeenCalledWith(
      responses.req,
      responses.res,
      expect.objectContaining({ maxBodyBytes: 654 }),
    );
    // The key's id goes along, so the list can leave out what only a harness session's key is served.
    expect(rawHandlers.models).toHaveBeenCalledWith(models.res, { cfg: undefined, apiKey: { id: record.id } });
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

// A routing profile named in the address (`<base>/p/<profile>/<route>`, lane W): the name never decides what a caller
// reaches. Only a harness session's key bound to that profile at its start may call such an address; any other key, a
// key of another profile, and a segment that is no profile id are refused before any handler runs.
describe("a routing profile in the endpoint's address", () => {
  const registry = () => import("../seat-keys/harness-session-registry.js");

  async function boundKey(profile: string | undefined): Promise<{ headers: Record<string, string>; keyId: string }> {
    const { record, token } = apiKeys.createApiKey({ name: `harness-${randomUUID()}` });
    const sessionKey = `agent:robin:acp:${randomUUID()}`;
    (await registry()).holdHarnessSessionKey({
      keyId: record.id,
      sessionKey,
      harness: "claude",
      access: {
        token,
        endpoints: {},
        models: { main: "gpt-6.2-sol", provider: "openai-codex", served: [], ...(profile ? { profile } : {}) },
      },
    });
    return { headers: { authorization: `Bearer ${token}` }, keyId: record.id };
  }

  it("serves the key bound to that profile on the route after it, with the profile taken out of the path", async () => {
    const { headers } = await boundKey("gpt-coding");
    const { res } = await runRequest({ url: "/proxy/anthropic-any/p/gpt-coding/v1/messages", headers });
    expect(res.statusCode).toBe(200);
    expect(rawHandlers.anthropicMessages).toHaveBeenCalledTimes(1);

    await runRequest({ url: "/proxy/openai/v1/p/gpt-coding/chat/completions", headers });
    expect(rawHandlers.chat).toHaveBeenCalledTimes(1);
  });

  it("refuses a key bound to another profile, a session key with none, and an ordinary key", async () => {
    for (const headers of [(await boundKey("codex")).headers, (await boundKey(undefined)).headers, keyHeader()]) {
      const { res } = await runRequest({ url: "/proxy/anthropic-any/p/gpt-coding/v1/messages", headers });
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.bodyText())).toMatchObject({
        error: { message: 'This key is not bound to the routing profile "gpt-coding".' },
      });
    }
    expect(rawHandlers.anthropicMessages).not.toHaveBeenCalled();
  });

  it("refuses a profile no key is bound to, as it would one that does not exist", async () => {
    const { headers } = await boundKey("gpt-coding");
    const { res } = await runRequest({ url: "/proxy/anthropic-any/p/no-such-profile/v1/messages", headers });
    expect(res.statusCode).toBe(403);
    expect(rawHandlers.anthropicMessages).not.toHaveBeenCalled();
  });

  it("reads a segment that is no profile id as an unknown path, never decoding it into one", async () => {
    const { headers } = await boundKey("gpt-coding");
    for (const url of [
      "/proxy/anthropic-any/p/gpt%2dcoding/v1/messages",
      "/proxy/anthropic-any/p/GPT-CODING/v1/messages",
      "/proxy/anthropic-any/p/gpt-coding%2fv1/messages",
      "/proxy/anthropic-any/p/gpt-coding%5cv1/messages",
      "/proxy/anthropic-any/p/gpt.coding/v1/messages",
      "/proxy/anthropic-any/p/gpt-coding%00/v1/messages",
      "/proxy/anthropic-any/p//v1/messages",
      "/proxy/anthropic-any/p/gpt-coding",
      `/proxy/anthropic-any/p/${"x".repeat(49)}/v1/messages`,
    ]) {
      const { res } = await runRequest({ url, headers });
      expect(res.statusCode, url).toBe(404);
    }
    expect(rawHandlers.anthropicMessages).not.toHaveBeenCalled();
    expect(rawHandlers.strictForward).not.toHaveBeenCalled();
  });

  it("reads the path the URL parser resolved: a dot segment or a backslash names no profile of its own", async () => {
    // `..`, `%2e%2e` and `\` are resolved before the profile is read, so what is left is an ordinary address, served
    // by the key's own binding (here the same profile), never a way to name another.
    const { headers } = await boundKey("gpt-coding");
    for (const url of [
      "/proxy/anthropic-any/p/../v1/messages",
      "/proxy/anthropic-any/p/%2e%2e/v1/messages",
      "/proxy/anthropic-any/p/gpt-coding\\v1/messages",
    ]) {
      const { res } = await runRequest({ url, headers });
      expect(res.statusCode, url).toBe(200);
    }
    const other = await boundKey("codex");
    const { res } = await runRequest({
      url: "/proxy/anthropic-any/p/codex/../gpt-coding/v1/messages",
      headers: other.headers,
    });
    expect(res.statusCode).toBe(403);
  });

  it("does not let a profile segment move a request onto another surface's routes", async () => {
    const { headers } = await boundKey("gpt-coding");
    // The strict surface's own route under the translating one's base, and the reverse, are no routes.
    const { res } = await runRequest({ url: "/proxy/anthropic/p/gpt-coding/../../anthropic-any/v1/messages", headers });
    expect(res.statusCode).toBe(404);
    expect(rawHandlers.anthropicMessages).not.toHaveBeenCalled();
  });

  it("leaves an address with no profile exactly as it was, for every key", async () => {
    const bound = await boundKey("gpt-coding");
    await runRequest({ url: "/proxy/anthropic-any/v1/messages", headers: bound.headers });
    await runRequest({ url: "/proxy/anthropic-any/v1/messages", headers: keyHeader() });
    expect(rawHandlers.anthropicMessages).toHaveBeenCalledTimes(2);
  });
});
