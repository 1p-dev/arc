import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const TEST_GATEWAY_TOKEN = "test-gateway-token-1234567890";

let cfg: Record<string, unknown> = {};
const authMock = vi.fn(async () => ({ ok: true }) as { ok: boolean; rateLimited?: boolean });
const isDirectLoopbackRequestMock = vi.fn(() => true);
const loadSessionEntryMock = vi.fn();
const getSubagentRunByChildSessionKeyMock = vi.fn();
const resolveSubagentControllerMock = vi.fn();
const killControlledSubagentRunMock = vi.fn();
const killSubagentRunAdminMock = vi.fn();
const sessionRunViewForKeyMock = vi.fn();

vi.mock("../config/config.js", () => ({
  loadConfig: () => cfg,
}));

vi.mock("./auth.js", () => ({
  authorizeHttpGatewayConnect: authMock,
}));

vi.mock("./net.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./net.js")>();
  return {
    ...actual,
    isDirectLoopbackRequest: isDirectLoopbackRequestMock,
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

const { REQUESTER_SESSION_KEY_HEADER } = await import("../canon/wire-headers.js");
const { handleSessionKillHttpRequest } = await import("./session-kill-http.js");

let port = 0;
let server: ReturnType<typeof createServer> | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handleSessionKillHttpRequest(req, res, {
      auth: { mode: "token", token: TEST_GATEWAY_TOKEN, allowTailscale: false },
    }).then((handled) => {
      if (!handled) {
        res.statusCode = 404;
        res.end("not found");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1", () => {
      const address = server?.address() as AddressInfo | null;
      if (!address) {
        reject(new Error("server missing address"));
        return;
      }
      port = address.port;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server?.close((err) => (err ? reject(err) : resolve()));
  });
});

beforeEach(() => {
  cfg = {};
  authMock.mockReset();
  authMock.mockResolvedValue({ ok: true });
  isDirectLoopbackRequestMock.mockReset();
  isDirectLoopbackRequestMock.mockReturnValue(true);
  loadSessionEntryMock.mockReset();
  getSubagentRunByChildSessionKeyMock.mockReset();
  resolveSubagentControllerMock.mockReset();
  resolveSubagentControllerMock.mockReturnValue({ controllerSessionKey: "agent:main:main" });
  killControlledSubagentRunMock.mockReset();
  killSubagentRunAdminMock.mockReset();
  sessionRunViewForKeyMock.mockReset();
});

async function post(pathname: string, token = TEST_GATEWAY_TOKEN, extraHeaders?: Record<string, string>) {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  Object.assign(headers, extraHeaders ?? {});
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method: "POST",
    headers,
  });
}

describe("POST /sessions/:sessionKey/kill", () => {
  it("returns 401 when auth fails", async () => {
    authMock.mockResolvedValueOnce({ ok: false, rateLimited: false });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill");
    expect(response.status).toBe(401);
  });

  it("returns 404 when the session key is not in the session store", async () => {
    loadSessionEntryMock.mockReturnValue({ entry: undefined });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill");
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { type: "not_found" },
    });
    expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
  });

  it("kills a matching session via the admin kill helper using the canonical key", async () => {
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: true });

    const response = await post("/sessions/agent%3AMain%3ASubagent%3AWorker/kill");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: true });
    expect(killSubagentRunAdminMock).toHaveBeenCalledWith({
      cfg,
      sessionKey: "agent:main:subagent:worker",
    });
  });

  it("returns killed=false when the target exists but nothing was stopped", async () => {
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: false });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: false });
  });

  // A kill ends an idle session too: no turn was cut, so killed is false, and ended says the session is ended.
  it("says whether the session was ended, for a kill that cut no turn", async () => {
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: false, ended: true });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: false, ended: true });
  });

  it("rejects the generic kill route for a reserved Engram session", async () => {
    cfg = {
      agents: {
        list: [{ id: "main", default: true }, { id: "engram" }],
      },
    };
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-engram", updatedAt: Date.now() },
      canonicalKey: "agent:engram:sleep:test-memory:queue-1",
    });

    const response = await post("/sessions/agent%3Aengram%3Asleep%3Atest-memory%3Aqueue-1/kill");
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { type: "invalid_request", message: "engram_session_read_only" },
    });
    expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
    expect(killControlledSubagentRunMock).not.toHaveBeenCalled();
  });

  it("allows remote admin kills with an authorized bearer token", async () => {
    isDirectLoopbackRequestMock.mockReturnValue(false);
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: true });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: true });
    expect(killSubagentRunAdminMock).toHaveBeenCalledWith({
      cfg,
      sessionKey: "agent:main:subagent:worker",
    });
  });

  // The requester-owned route, for a caller with neither local access nor an operator token: it may kill what is
  // below it, a teammate's start included, which the registry never held (roll 103).
  describe("a kill by a requester session, with no admin right", () => {
    const view = { runId: "agent:main:subagent:worker", childSessionKey: "agent:main:subagent:worker" };
    const asRequester = () =>
      post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill", "", {
        [REQUESTER_SESSION_KEY_HEADER]: "agent:main:main",
      });

    beforeEach(() => {
      isDirectLoopbackRequestMock.mockReturnValue(false);
      loadSessionEntryMock.mockReturnValue({
        entry: { sessionId: "sess-worker", updatedAt: Date.now() },
        canonicalKey: "agent:main:subagent:worker",
      });
    });

    it("kills a session the registry never held through its own row, as the requester's reach allows", async () => {
      getSubagentRunByChildSessionKeyMock.mockReturnValue(undefined);
      sessionRunViewForKeyMock.mockReturnValue(view);
      killControlledSubagentRunMock.mockResolvedValue({ status: "ok" });

      const response = await asRequester();

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, killed: true });
      expect(killControlledSubagentRunMock).toHaveBeenCalledWith(expect.objectContaining({ entry: view }));
      expect(sessionRunViewForKeyMock).toHaveBeenCalledWith({ cfg, sessionKey: "agent:main:subagent:worker" });
    });

    it("prefers the registry's run when it holds one", async () => {
      const registryRun = { runId: "run-1", childSessionKey: "agent:main:subagent:worker" };
      getSubagentRunByChildSessionKeyMock.mockReturnValue(registryRun);
      killControlledSubagentRunMock.mockResolvedValue({ status: "ok" });

      await asRequester();

      expect(killControlledSubagentRunMock).toHaveBeenCalledWith(expect.objectContaining({ entry: registryRun }));
      expect(sessionRunViewForKeyMock).not.toHaveBeenCalled();
    });

    it("refuses a session that is not below the requester, with the reason", async () => {
      getSubagentRunByChildSessionKeyMock.mockReturnValue(undefined);
      sessionRunViewForKeyMock.mockReturnValue(view);
      killControlledSubagentRunMock.mockResolvedValue({ status: "forbidden", error: "Not below you." });

      const response = await asRequester();

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { type: "forbidden", message: "Not below you." } });
    });

    it("kills nothing for a session with no lead, which no one is above", async () => {
      getSubagentRunByChildSessionKeyMock.mockReturnValue(undefined);
      sessionRunViewForKeyMock.mockReturnValue(undefined);

      const response = await asRequester();

      await expect(response.json()).resolves.toEqual({ ok: true, killed: false });
      expect(killControlledSubagentRunMock).not.toHaveBeenCalled();
    });
  });

  it("rejects remote kills without requester ownership or an authorized token", async () => {
    isDirectLoopbackRequestMock.mockReturnValue(false);
    authMock.mockResolvedValueOnce({ ok: true });
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill", "", {
      authorization: "",
    });
    expect(response.status).toBe(403);
    expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
  });

  it("uses requester ownership checks when a requester session header is provided without admin bypass", async () => {
    isDirectLoopbackRequestMock.mockReturnValue(false);
    authMock.mockResolvedValueOnce({ ok: true });
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    getSubagentRunByChildSessionKeyMock.mockReturnValue({
      runId: "run-1",
      childSessionKey: "agent:main:subagent:worker",
    });
    killControlledSubagentRunMock.mockResolvedValue({ status: "ok" });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill", "", {
      "x-player-one-requester-session-key": "agent:main:main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: true });
    expect(resolveSubagentControllerMock).toHaveBeenCalledWith({
      cfg,
      agentSessionKey: "agent:main:main",
    });
    expect(getSubagentRunByChildSessionKeyMock).toHaveBeenCalledWith("agent:main:subagent:worker");
    expect(killSubagentRunAdminMock).not.toHaveBeenCalled();
  });

  it("prefers admin kill when a valid bearer token is present alongside requester headers", async () => {
    isDirectLoopbackRequestMock.mockReturnValue(false);
    loadSessionEntryMock.mockReturnValue({
      entry: { sessionId: "sess-worker", updatedAt: Date.now() },
      canonicalKey: "agent:main:subagent:worker",
    });
    killSubagentRunAdminMock.mockResolvedValue({ found: true, killed: true });

    const response = await post("/sessions/agent%3Amain%3Asubagent%3Aworker/kill", TEST_GATEWAY_TOKEN, {
      "x-player-one-requester-session-key": "agent:other:main",
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, killed: true });
    expect(killSubagentRunAdminMock).toHaveBeenCalledWith({
      cfg,
      sessionKey: "agent:main:subagent:worker",
    });
    expect(killControlledSubagentRunMock).not.toHaveBeenCalled();
  });
});
