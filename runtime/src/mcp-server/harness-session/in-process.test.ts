import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { MCP_BUDGET } from "../budget.js";
import { resetMcpRateLimitsForTests } from "../request-budget.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "./credential.js";
import {
  answerHarnessSessionMcp,
  HARNESS_MCP_ERROR,
  type HarnessMcpDeps,
  readHarnessMcpMessage,
} from "./in-process.js";

/**
 * Arc's MCP door inside the gateway (`in-process.ts`): the HTTP door's guards in its order, then the server (doubled
 * here; `harness-session-door*.test.ts` drive the real one). Who is answered is the session's own credential, read
 * by its key, never anything a message says.
 */

const SESSION = "agent:codex:acp:door-unit";

beforeEach(() => {
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
});

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  resetMcpRateLimitsForTests();
});

function served() {
  return vi.fn<NonNullable<HarnessMcpDeps["serve"]>>(async (params) => {
    const id = "id" in params.message ? params.message.id : undefined;
    return id === undefined ? undefined : { jsonrpc: "2.0", id, result: { ok: true } };
  });
}

describe("Arc's MCP door inside the gateway", () => {
  it("answers as the session's own credential, and as none without one", async () => {
    const serve = served();
    const message = { jsonrpc: "2.0" as const, id: 1, method: "tools/list" };
    expect(await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve })).toEqual({ kind: "none" });
    ensureHarnessSessionCredential({ sessionKey: SESSION, starterSessionKey: "agent:main:main", agent: "codex" });
    const answer = await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve });
    expect(answer).toEqual({ kind: "answer", message: { jsonrpc: "2.0", id: 1, result: { ok: true } } });
    expect(serve.mock.calls[0]?.[0].session).toMatchObject({ sessionKey: SESSION, agentId: "codex", agent: "codex" });
    revokeHarnessSessionCredential(SESSION);
    expect(await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve })).toEqual({ kind: "none" });
    expect(serve).toHaveBeenCalledTimes(1);
  });

  it("answers none to a caller bound to a run the credential no longer belongs to (review of lane L, M1)", async () => {
    const serve = served();
    const message = { jsonrpc: "2.0" as const, id: 1, method: "tools/list" };
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const run = readHarnessSessionMcpAccess(SESSION)?.harnessRun;
    expect(
      await answerHarnessSessionMcp({ sessionKey: SESSION, message, ...(run ? { harnessRun: run } : {}) }, { serve }),
    ).toMatchObject({ kind: "answer" });
    revokeHarnessSessionCredential(SESSION);
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    expect(
      await answerHarnessSessionMcp({ sessionKey: SESSION, message, ...(run ? { harnessRun: run } : {}) }, { serve }),
    ).toEqual({ kind: "none" });
    expect(serve).toHaveBeenCalledTimes(1);
  });

  it("refuses a request over the body cap before the server is reached", async () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const serve = served();
    const message = {
      jsonrpc: "2.0" as const,
      id: 2,
      method: "tools/call",
      params: { name: "journal", arguments: { note: "x".repeat(MCP_BUDGET.maxBodyBytes) } },
    };
    const answer = await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve });
    expect(answer).toMatchObject({ kind: "answer", message: { id: 2, error: { code: HARNESS_MCP_ERROR.tooLarge } } });
    expect(serve).not.toHaveBeenCalled();
  });

  it("holds a session to the request budget, counted by its key across credentials", async () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const serve = served();
    const message = { jsonrpc: "2.0" as const, id: 3, method: "ping" };
    for (let call = 0; call < MCP_BUDGET.requestsPerKey; call += 1) {
      await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve });
    }
    // A credential minted again is the same session's budget.
    revokeHarnessSessionCredential(SESSION);
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const answer = await answerHarnessSessionMcp({ sessionKey: SESSION, message }, { serve });
    expect(answer).toMatchObject({ kind: "answer", message: { id: 3, error: { code: HARNESS_MCP_ERROR.overBudget } } });
    expect(serve).toHaveBeenCalledTimes(MCP_BUDGET.requestsPerKey);
  });

  it("answers a notification with nothing", async () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const answer = await answerHarnessSessionMcp(
      { sessionKey: SESSION, message: { jsonrpc: "2.0", method: "notifications/initialized" } },
      { serve: served() },
    );
    expect(answer).toEqual({ kind: "answer" });
  });

  it("detaches tool serving from an ambient role: node gateway request scope (T-1211)", async () => {
    ensureHarnessSessionCredential({ sessionKey: SESSION, agent: "codex" });
    const seenScopes: Array<PluginRuntimeGatewayRequestScope | undefined> = [];
    const serve: NonNullable<HarnessMcpDeps["serve"]> = async (params) => {
      seenScopes.push(getPluginRuntimeGatewayRequestScope());
      const id = "id" in params.message ? params.message.id : undefined;
      return id === undefined ? undefined : { jsonrpc: "2.0", id, result: { ok: true } };
    };
    const nodeScope: PluginRuntimeGatewayRequestScope = {
      client: { connect: { role: "node", scopes: [] } } as unknown as PluginRuntimeGatewayRequestScope["client"],
      isWebchatConnect: () => false,
    };

    const answer = await withPluginRuntimeGatewayRequestScope(nodeScope, () =>
      answerHarnessSessionMcp(
        { sessionKey: SESSION, message: { jsonrpc: "2.0", id: 9, method: "tools/list" } },
        { serve },
      ),
    );

    expect(answer).toEqual({ kind: "answer", message: { jsonrpc: "2.0", id: 9, result: { ok: true } } });
    expect(seenScopes).toEqual([undefined]);
  });
});

describe("what the door takes as a message", () => {
  it("takes one JSON-RPC request or notification object", () => {
    expect(readHarnessMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).toBeDefined();
    expect(readHarnessMcpMessage({ jsonrpc: "2.0", id: "a", method: "tools/call", params: {} })).toBeDefined();
    expect(
      readHarnessMcpMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
    ).toBeDefined();
  });

  it.each([
    ["a batch", [{ jsonrpc: "2.0", id: 1, method: "ping" }]],
    ["a response", { jsonrpc: "2.0", id: 1, result: {} }],
    ["a response with a method", { jsonrpc: "2.0", id: 1, method: "ping", error: { code: 1 } }],
    ["another JSON-RPC version", { jsonrpc: "1.0", id: 1, method: "ping" }],
    ["a method that is not a string", { jsonrpc: "2.0", id: 1, method: 7 }],
    ["a method with a line break", { jsonrpc: "2.0", id: 1, method: "tools/list\nx" }],
    ["a method too long", { jsonrpc: "2.0", id: 1, method: "m".repeat(129) }],
    ["params that are not an object", { jsonrpc: "2.0", id: 1, method: "ping", params: [1] }],
    ["an id that is an object", { jsonrpc: "2.0", id: { a: 1 }, method: "ping" }],
    ["an id that is a fraction", { jsonrpc: "2.0", id: 1.5, method: "ping" }],
    ["nothing at all", null],
  ])("refuses %s", (_label, value) => {
    expect(readHarnessMcpMessage(value)).toBeUndefined();
  });
});
