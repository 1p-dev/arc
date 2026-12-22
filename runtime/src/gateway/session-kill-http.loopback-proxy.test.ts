import type { ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayRequest } from "./hooks-test-helpers.js";

function createResponse(): {
  res: ServerResponse;
  getBody: () => string;
} {
  let body = "";
  const res = {
    headersSent: false,
    statusCode: 200,
    setHeader: vi.fn(),
    end: vi.fn((chunk?: unknown) => {
      body = typeof chunk === "string" ? chunk : chunk == null ? "" : JSON.stringify(chunk);
    }),
  } as unknown as ServerResponse;
  return { res, getBody: () => body };
}

// Fake fixture value: no real credential appears in this file.
const TEST_GATEWAY_TOKEN = "session-kill-loopback-fixture"; // secret-scan-ok: test fixture

const PROXIED_HEADERS: Array<Record<string, string>> = [
  { "x-forwarded-for": "127.0.0.1" },
  { "x-forwarded-for": "203.0.113.10" },
  { "x-real-ip": "127.0.0.1" },
  { forwarded: "for=127.0.0.1" },
  { "x-forwarded-proto": "https" },
  { via: "1.1 proxy" },
];

let cfg: Record<string, unknown> = {
  gateway: {
    trustedProxies: ["127.0.0.1", "::1"],
  },
};

const loadSessionEntryMock = vi.fn();
const killSubagentRunAdminMock = vi.fn();
const killControlledSubagentRunMock = vi.fn();
const getSubagentRunByChildSessionKeyMock = vi.fn();
const resolveSubagentControllerMock = vi.fn();
const sessionRunViewForKeyMock = vi.fn();

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => cfg,
  };
});

vi.mock("./session-utils.js", () => ({
  loadSessionEntry: loadSessionEntryMock,
}));

vi.mock("../agents/subagent-registry.js", () => ({
  getSubagentRunByChildSessionKey: getSubagentRunByChildSessionKeyMock,
}));

vi.mock("../agents/subagent-control.js", () => ({
  killControlledSubagentRun: killControlledSubagentRunMock,
  killSubagentRunAdmin: killSubagentRunAdminMock,
  resolveSubagentController: resolveSubagentControllerMock,
  sessionRunViewForKey: sessionRunViewForKeyMock,
}));

const { handleSessionKillHttpRequest } = await import("./session-kill-http.js");

const SESSION_PATH = "/sessions/agent%3Amain%3Asubagent%3Aworker/kill";

beforeEach(() => {
  cfg = {
    gateway: {
      trustedProxies: ["127.0.0.1", "::1"],
    },
  };
  loadSessionEntryMock.mockReset();
  loadSessionEntryMock.mockReturnValue({
    entry: { sessionId: "sess-worker", updatedAt: Date.now() },
    canonicalKey: "agent:main:subagent:worker",
  });
  killSubagentRunAdminMock.mockReset();
  killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: true });
  killControlledSubagentRunMock.mockReset();
  getSubagentRunByChildSessionKeyMock.mockReset();
  resolveSubagentControllerMock.mockReset();
  sessionRunViewForKeyMock.mockReset();
});

describe("POST /sessions/:sessionKey/kill behind a loopback trusted proxy", () => {
  it("allows a direct loopback admin kill when auth mode is none", async () => {
    for (const reqParams of [
      { remoteAddress: "127.0.0.1", host: "127.0.0.1:18789" },
      { remoteAddress: "::1", host: "[::1]:18789" },
      { remoteAddress: "127.0.0.1", host: "localhost:18789" },
    ]) {
      killSubagentRunAdminMock.mockClear();
      const req = createGatewayRequest({
        method: "POST",
        path: SESSION_PATH,
        ...reqParams,
      });
      const { res, getBody } = createResponse();
      const handled = await handleSessionKillHttpRequest(req, res, {
        auth: { mode: "none", allowTailscale: false },
      });

      expect(handled).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(getBody())).toEqual({ ok: true, killed: true });
      expect(killSubagentRunAdminMock).toHaveBeenCalledWith({
        cfg,
        sessionKey: "agent:main:subagent:worker",
      });
    }
  });

  it("refuses proxied kills carrying any forwarding header when auth mode is none", async () => {
    for (const headers of PROXIED_HEADERS) {
      killSubagentRunAdminMock.mockClear();
      const req = createGatewayRequest({
        method: "POST",
        path: SESSION_PATH,
        remoteAddress: "127.0.0.1",
        host: "127.0.0.1:18789",
        headers,
      });
      const { res } = createResponse();
      const handled = await handleSessionKillHttpRequest(req, res, {
        auth: { mode: "none", allowTailscale: false },
      });

      expect(handled).toBe(true);
      expect(res.statusCode, JSON.stringify(Object.keys(headers))).toBe(403);
      expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
    }
  });

  it("refuses loopback kills with a non-loopback Host when auth mode is none", async () => {
    for (const host of ["gateway.test", "box.tail1234.ts.net"]) {
      killSubagentRunAdminMock.mockClear();
      const req = createGatewayRequest({
        method: "POST",
        path: SESSION_PATH,
        remoteAddress: "127.0.0.1",
        host,
      });
      const { res } = createResponse();
      const handled = await handleSessionKillHttpRequest(req, res, {
        auth: { mode: "none", allowTailscale: false },
      });

      expect(handled).toBe(true);
      expect(res.statusCode, host).toBe(403);
      expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
    }
  });

  it("still enforces bearer auth on direct loopback when auth mode is token", async () => {
    const req = createGatewayRequest({
      method: "POST",
      path: SESSION_PATH,
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:18789",
    });
    const { res } = createResponse();
    const handled = await handleSessionKillHttpRequest(req, res, {
      auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false },
    });

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(401);
    expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
  });

  it("allows direct loopback kill with a valid bearer token when auth mode is token", async () => {
    const req = createGatewayRequest({
      method: "POST",
      path: SESSION_PATH,
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:18789",
      authorization: `Bearer ${TEST_GATEWAY_TOKEN}`,
    });
    const { res, getBody } = createResponse();
    const handled = await handleSessionKillHttpRequest(req, res, {
      auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false },
    });

    expect(handled).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(getBody())).toEqual({ ok: true, killed: true });
    expect(killSubagentRunAdminMock).toHaveBeenCalledWith({
      cfg,
      sessionKey: "agent:main:subagent:worker",
    });
  });
});
