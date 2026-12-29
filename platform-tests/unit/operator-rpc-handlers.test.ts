/**
 * Characterisation pins for the eleven `operator.*` runtime methods
 * (plugin-migration chunk 16, section A of the chunk's TESTS.md).
 *
 * The methods are the operator inbox's whole API: the bell, the reply box, the
 * one-click nudges and the Communication settings page all speak nothing else.
 * Nine of the eleven had no test of any kind, and every one of them answers
 * through `respond(ok, payload)` with a hand-shaped payload -- an error key and
 * a message, never the runtime's `ErrorShape` -- so a "tidier" envelope during
 * the move would break the UI silently rather than loudly.
 *
 * Written against the plugin registrations before they become core handlers.
 * The registry and its SQLite are real; the config store, the flow bridge and
 * the outbound send are doubled because they leave the process.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  emitProviderEvent: vi.fn(),
  readOperatorChannelConfig: vi.fn(),
  writeOperatorChannelConfig: vi.fn(),
  sendRuntimeChannelMessage: vi.fn(),
  isConversationLocked: vi.fn(),
  projectIdForOperatorRequest: vi.fn(),
}));

// The doubles name the modules the code under test actually imports. The
// eleven handlers are runtime modules now and reach the store, the project
// lookup, the outbound send and the conversation locks DIRECTLY; a `vi.mock`
// of `player-one/plugin-sdk/player-one-operator-channel` would be inert against them and
// the real store would read this machine's operator.json. Mocking the runtime
// modules covers the plugin registrar too, because the seam re-exports them.
vi.mock("../../runtime/src/flowdown/runtime/provider-events.js", () => ({
  emitProviderEvent: mocks.emitProviderEvent,
}));

vi.mock("../../runtime/src/channels/operator/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOperatorChannelConfig: mocks.readOperatorChannelConfig,
  writeOperatorChannelConfig: mocks.writeOperatorChannelConfig,
  resolveOperatorChannelConfigPaths: () => ({ canonical: "", legacy: "" }),
}));

vi.mock("../../runtime/src/projects/notification-projects.js", () => ({
  isInstallationWideSource: () => false,
  projectIdForOperatorRequest: mocks.projectIdForOperatorRequest,
  projectIdForJobNotification: vi.fn(),
  projectIdsForJobNotifications: vi.fn(),
}));

// importOriginal: these two modules carry more than the one function each case
// replaces, and the seam re-exports the rest of them.
vi.mock("../../runtime/src/channels/runtime-channel-send.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendRuntimeChannelMessage: mocks.sendRuntimeChannelMessage,
}));

vi.mock("../../runtime/src/channels/flow-conversation-locks.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isConversationLocked: mocks.isConversationLocked,
}));

import {
  askOperator,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  notifyOperator,
  OPERATOR_EXPLAIN_INTERVAL_MS,
  respondToOperatorRequest,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "../../runtime/src/channels/operator/registry.js";
import {
  installOperatorChatBridge,
  type OperatorChatBridge,
} from "../../runtime/src/channels/operator/request-entries.js";
import { setupOperatorChannel } from "../../runtime/src/channels/operator/setup.js";
import { GATEWAY_CLIENT_IDS } from "../../runtime/src/gateway/protocol/client-info.js";
import { operatorHandlers } from "../../runtime/src/gateway/server-methods/operator.js";
import type { GatewayClient } from "../../runtime/src/gateway/server-methods/types.js";
import {
  closeOrchestrationDb as closeDb,
  getOrchestrationDb as getDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";

type Responded = { ok: boolean; payload: unknown };
type Handler = (opts: {
  params: unknown;
  client?: GatewayClient;
  respond: (ok: boolean, payload?: unknown) => void;
}) => unknown;

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.write", "operator.admin"],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      mode: "webchat",
      version: "1.0.0",
      platform: "web",
    },
  },
} as GatewayClient;

/** The owner's own page: an admin operator connection, the owner flag `operator.setConfig` asks for. */
const OWNER_CLIENT = {
  ...OPERATOR_CLIENT,
  connect: { ...OPERATOR_CLIENT.connect!, scopes: ["operator.write", "operator.admin"] },
} as GatewayClient;

let tmpDb: string;
let handlers: Record<string, Handler>;

/**
 * The eleven methods are CORE handlers now. The plugin registrar still installs
 * the config reader, the outbound sender and the return adapters, so it is run
 * first: the handlers below then answer against the real wiring rather than a
 * hand-built approximation, exactly as they do in a live runtime.
 */
function install(): Record<string, Handler> {
  setupOperatorChannel({
    id: "team-orchestration",
    name: "Job Orchestration",
    source: "/plugins/team-orchestration",
    rootDir: "/plugins/team-orchestration",
    registerGatewayMethod: (method: string) => {
      throw new Error(`the plugin must not register ${method} any more`);
    },
    on: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as never);
  return operatorHandlers as unknown as Record<string, Handler>;
}

async function call(method: string, params?: unknown, client?: GatewayClient): Promise<Responded> {
  const captured: Responded[] = [];
  await handlers[method]({
    params,
    ...(client ? { client } : {}),
    respond: (ok, payload) => captured.push({ ok, payload }),
  });
  expect(captured, `${method} answered ${captured.length} times`).toHaveLength(1);
  return captured[0];
}

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "operator-rpc-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.readOperatorChannelConfig.mockReturnValue({});
  mocks.writeOperatorChannelConfig.mockResolvedValue(undefined);
  mocks.sendRuntimeChannelMessage.mockResolvedValue({
    ok: true,
    channel: "telegram",
    to: "1",
    accountId: null,
    conversationId: "1",
    messageId: "m-1",
  });
  mocks.isConversationLocked.mockReturnValue(null);
  mocks.projectIdForOperatorRequest.mockReturnValue(undefined);
  mocks.emitProviderEvent.mockResolvedValue({ matchedFlowNames: [] });
  clearOperatorChannelAdapters();
  handlers = install();
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  setOperatorConfigReader(null);
  setOperatorOutboundSender(null);
  clearOperatorChannelAdapters();
  try {
    nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe("the operator.* method set (A12)", () => {
  it("is exactly these twenty-three core handlers", () => {
    expect(Object.keys(handlers).toSorted()).toEqual([
      "operator.ask",
      "operator.cancelRequest",
      "operator.claimAction",
      "operator.discardHeldReply",
      "operator.dismissRequest",
      "operator.explainRequest",
      "operator.finaliseAction",
      "operator.getConfig",
      "operator.getRequest",
      "operator.inboxList",
      "operator.inboxListAll",
      "operator.inboxThread",
      "operator.inboxThreadAll",
      "operator.listRequests",
      "operator.markNoticesRead",
      "operator.notify",
      "operator.releaseAction",
      "operator.replyToRequest",
      "operator.respondToRequest",
      "operator.retryHeldReply",
      "operator.setConfig",
      "operator.testChannel",
      "operator.undoDismiss",
    ]);
  });
});

describe("operator.ask (A1)", () => {
  it("answers the ask result and defaults the source to the UI agent", async () => {
    const { ok, payload } = await call("operator.ask", { question: "ship it?" });

    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      notifiedChannels: ["in-app"],
      failedChannels: [],
      deduplicated: false,
    });
    const requestId = (payload as { requestId: string }).requestId;
    expect(getOperatorRequest(requestId)).toMatchObject({
      question: "ship it?",
      urgency: "normal",
      source: { kind: "agent", agentId: "ui" },
    });
  });

  it("coerces the question to a string and drops non-numeric timeouts and non-array channels", async () => {
    const { payload } = await call("operator.ask", {
      question: 42,
      context: "ctx",
      source: { kind: "job", jobId: "j-1" },
      urgency: "critical",
      reason: "Job deadline is now.",
      timeoutMs: "soon",
      channels: "telegram",
    });

    const request = getOperatorRequest((payload as { requestId: string }).requestId);
    expect(request).toMatchObject({
      question: "42",
      context: "ctx",
      urgency: "urgent",
      reason: "Job deadline is now.",
      source: { kind: "job", jobId: "j-1" },
      channels: ["in-app"],
    });
    expect(request?.deadline).toBeUndefined();
  });

  it("refuses urgent operator.ask when reason is missing with a helpful missing-field message", async () => {
    const { ok, payload } = await call("operator.ask", {
      question: "Wake up?",
      urgency: "urgent",
    });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "urgent_reason_required" });
    expect(String((payload as { message?: string }).message)).toContain("reason");
  });

  it("answers a missing question as the empty string rather than refusing", async () => {
    const { ok, payload } = await call("operator.ask", {});
    expect(ok).toBe(true);
    expect(getOperatorRequest((payload as { requestId: string }).requestId)?.question).toBe("");
  });

  it("reports a failure as ask_failed with the thrown message", async () => {
    mocks.readOperatorChannelConfig.mockImplementation(() => {
      throw new Error("config unreadable");
    });
    const fresh = install();
    const captured: Responded[] = [];
    await fresh["operator.ask"]({
      params: { question: "x" },
      respond: (ok, payload) => captured.push({ ok, payload }),
    });
    expect(captured[0]).toEqual({
      ok: false,
      payload: { error: "ask_failed", message: "config unreadable" },
    });
  });
});

describe("operator.respondToRequest (A2)", () => {
  it("answers the request, defaults `via` to in-app and coerces the answer", async () => {
    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });

    const { ok, payload } = await call("operator.respondToRequest", { requestId, answer: 7 });

    expect(ok).toBe(true);
    expect(payload).toMatchObject({ ok: true, sourceHandled: false });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "answered",
      answer: "7",
      answeredVia: "in-app",
    });
  });

  it("passes the caller's via and from through", async () => {
    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await call("operator.respondToRequest", {
      requestId,
      answer: "yes",
      via: "telegram",
      from: { conversationId: "c-1", senderId: "s-1" },
    });
    expect(getOperatorRequest(requestId)).toMatchObject({
      answeredVia: "telegram",
      answeredFrom: { conversationId: "c-1", senderId: "s-1" },
    });
  });

  it("mirrors the registry's ok flag rather than always answering true", async () => {
    const { ok, payload } = await call("operator.respondToRequest", {
      requestId: "op_absent",
      answer: "yes",
    });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ ok: false, error: "not_found" });
  });

  it("refuses with missing_identifier when neither id nor token is given", async () => {
    const { ok, payload } = await call("operator.respondToRequest", { answer: "yes" });
    expect(ok).toBe(false);
    expect(payload).toMatchObject({ error: "missing_identifier" });
  });
});

// Frank, 26 Nov 2026: "Explain more" on a question card. It is not an answer: the chat that asked is asked to explain
// the question in plain words, at most once a minute, and the question stays open.
describe("operator.explainRequest", () => {
  const ASKING_CHAT = "agent:main:aa:chat-1";
  const T0 = Date.parse("2026-11-26T15:00:00.000Z");
  type Delivered = Parameters<OperatorChatBridge["deliverTurn"]>[0];
  let delivered: Delivered[];
  let uninstall: () => void;

  beforeEach(() => {
    delivered = [];
    uninstall = installOperatorChatBridge({
      appendPassive: async () => {},
      deliverTurn: async (params) => {
        delivered.push(params);
      },
      chatTitle: () => undefined,
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => {
    // A question with a short deadline arms the real deadline timer on the faked clock; it must not outlive the case.
    stopOperatorDeadlineTimer();
    vi.useRealTimers();
    uninstall();
  });

  async function question(fields: Partial<Parameters<typeof askOperator>[0]> = {}): Promise<string> {
    const { requestId } = await askOperator({
      question: "Ship the release?",
      options: ["Ship", "Hold"],
      source: { kind: "agent", agentId: "main", sessionKey: ASKING_CHAT },
      ...fields,
    });
    return requestId;
  }

  function explains(): Delivered[] {
    return delivered.filter((turn) => turn.input.data.event === "explain");
  }

  it("asks the chat that asked to explain, as an explain turn, and leaves the question open", async () => {
    const requestId = await question();

    expect(await call("operator.explainRequest", { requestId })).toEqual({
      ok: true,
      payload: { ok: true, explained: true },
    });

    // Not an answer: the question still waits, and the only turn is the explain one.
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "pending" });
    expect(getOperatorRequest(requestId)?.answer).toBeUndefined();
    expect(delivered.map((turn) => turn.input.data.event)).toEqual(["explain"]);
    const [turn] = delivered;
    expect(turn).toMatchObject({
      sessionKey: ASKING_CHAT,
      steerMode: "interrupt",
      input: {
        kind: "system",
        type: "operator-request",
        rollupKey: `operator-request:${requestId}:explain`,
        data: { source: "operator-request", event: "explain", requestId, kind: "ask", via: "in-app" },
      },
    });
    expect(turn.input.text).toContain(`pressed "Explain more" on your question (operator request ${requestId})`);
    expect(turn.input.text).toContain("Question: Ship the release?");
    expect(turn.input.text).toContain('"Explain more" is not an answer and settles nothing: leave the entry open.');
    expect(turn.input.text).toContain("rewriting the entry with the full information through `update`");
    expect(turn.input.text).not.toContain("—");
  });

  it("writes nothing for a second press within a minute, and answers explained: false", async () => {
    const requestId = await question();
    await call("operator.explainRequest", { requestId });

    vi.setSystemTime(T0 + OPERATOR_EXPLAIN_INTERVAL_MS - 1);
    expect(await call("operator.explainRequest", { requestId })).toEqual({
      ok: true,
      payload: { ok: true, explained: false },
    });

    expect(explains()).toHaveLength(1);
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "pending",
      explainRequestedAt: new Date(T0).toISOString(),
    });
  });

  it("writes again a minute after the last press, as a turn of its own", async () => {
    const requestId = await question();
    await call("operator.explainRequest", { requestId });

    vi.setSystemTime(T0 + OPERATOR_EXPLAIN_INTERVAL_MS);
    expect(await call("operator.explainRequest", { requestId })).toEqual({
      ok: true,
      payload: { ok: true, explained: true },
    });

    expect(explains()).toHaveLength(2);
    expect(new Set(explains().map((turn) => turn.idempotencyKey)).size).toBe(2);
    expect(getOperatorRequest(requestId)?.explainRequestedAt).toBe(
      new Date(T0 + OPERATOR_EXPLAIN_INTERVAL_MS).toISOString(),
    );
  });

  it("refuses a notice, an answered or expired question, one from no chat and an unknown id", async () => {
    const source = { kind: "agent" as const, agentId: "main", sessionKey: ASKING_CHAT };
    const { requestId: notice } = await notifyOperator({ message: "The build is green.", source });
    const { requestId: bell } = await askOperator({ question: "Someone asks to join.", source, expectReply: false });
    const answered = await question();
    await respondToOperatorRequest({ requestId: answered, answer: "Ship", via: "in-app" });
    const expired = await question({ timeoutMs: 60_000 });
    const noChat = await question({ source: { kind: "agent", agentId: "main" } });
    vi.setSystemTime(T0 + 2 * 60_000);

    for (const [id, error] of [
      [notice, "not_a_question"],
      [bell, "not_a_question"],
      [answered, "already_answered"],
      [expired, "already_timed_out"],
      [noChat, "no_chat"],
      ["op_absent", "not_found"],
    ]) {
      expect(await call("operator.explainRequest", { requestId: id }), id).toEqual({
        ok: false,
        payload: { ok: false, error },
      });
    }
    expect(explains()).toEqual([]);
    for (const id of [notice, bell, answered, expired, noChat]) {
      expect(getOperatorRequest(id), id).not.toHaveProperty("explainRequestedAt");
    }
    expect(getOperatorRequest(answered)).toMatchObject({ status: "answered", answer: "Ship" });
  });

  it("takes an id and nothing else, so no answer rides on it", async () => {
    const requestId = await question();

    expect(await call("operator.explainRequest", {})).toEqual({
      ok: false,
      payload: { error: "missing_param", message: "requestId is required" },
    });
    expect(await call("operator.explainRequest", { requestId, answer: "Ship" })).toMatchObject({
      ok: false,
      payload: { error: "invalid_params" },
    });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "pending" });
    expect(explains()).toEqual([]);
  });

  it("is answered by operator.getRequest and operator.listRequests once pressed, and absent before", async () => {
    const pressed = await question();
    const untouched = await question({ question: "Hold the release?" });
    await call("operator.explainRequest", { requestId: pressed });

    const { payload } = await call("operator.listRequests", { status: "pending" });
    const byId = new Map(
      (payload as { requests: Array<Record<string, unknown>> }).requests.map((request) => [request.id, request]),
    );
    expect(byId.get(pressed)).toMatchObject({ status: "pending", explainRequestedAt: new Date(T0).toISOString() });
    expect(byId.get(untouched)).not.toHaveProperty("explainRequestedAt");
    expect((await call("operator.getRequest", { requestId: pressed })).payload).toMatchObject({
      request: { explainRequestedAt: new Date(T0).toISOString() },
    });
  });
});

describe("operator.cancelRequest (A3)", () => {
  it("cancels with the default reason and mirrors ok", async () => {
    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });

    const { ok, payload } = await call("operator.cancelRequest", { requestId });

    expect(ok).toBe(true);
    expect(payload).toEqual({ ok: true });
    const row = getDb().prepare("SELECT cancelReason FROM operator_requests WHERE id = ?").get(requestId) as {
      cancelReason: string;
    };
    expect(row.cancelReason).toBe("cancelled_by_operator");
  });

  it("takes the caller's reason, and reports an unknown id as not_found", async () => {
    const { requestId } = await askOperator({
      question: "ok?",
      source: { kind: "agent", agentId: "a" },
    });
    await call("operator.cancelRequest", { requestId, reason: "superseded" });
    expect(
      (
        getDb().prepare("SELECT cancelReason FROM operator_requests WHERE id = ?").get(requestId) as {
          cancelReason: string;
        }
      ).cancelReason,
    ).toBe("superseded");

    expect(await call("operator.cancelRequest", { requestId: "op_absent" })).toEqual({
      ok: false,
      payload: { ok: false, error: "not_found" },
    });
  });
});

describe("the in-app action lease: claim, finalise, release (A4, A5, A6)", () => {
  async function pendingNudge(): Promise<string> {
    const { requestId } = await askOperator({
      question: "learn this",
      source: { kind: "agent", agentId: "a" },
      action: { kind: "open_chat", prompt: "explain" },
    });
    return requestId;
  }

  it("claims a pending action and hands the token only to the claimant", async () => {
    const requestId = await pendingNudge();
    const { ok, payload } = await call("operator.claimAction", { requestId });

    expect(ok).toBe(true);
    expect(payload).toMatchObject({ ok: true, claim: { requestId } });
    const token = (payload as { claim: { claimToken: string } }).claim.claimToken;
    expect(token).toBeTruthy();

    // The token is never in an ordinary read.
    const got = await call("operator.getRequest", { requestId });
    expect(JSON.stringify(got.payload)).not.toContain(token);
  });

  it("coerces a non-string requestId to the empty string and answers not_found", async () => {
    for (const requestId of [undefined, 42, null, { id: "x" }]) {
      expect(await call("operator.claimAction", { requestId })).toEqual({
        ok: false,
        payload: { ok: false, error: "not_found" },
      });
    }
  });

  it("finalises once with the claim token and treats the retry as idempotent", async () => {
    const requestId = await pendingNudge();
    const claim = await call("operator.claimAction", { requestId });
    const claimToken = (claim.payload as { claim: { claimToken: string } }).claim.claimToken;

    expect(await call("operator.finaliseAction", { requestId, claimToken })).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(await call("operator.finaliseAction", { requestId, claimToken })).toEqual({
      ok: true,
      payload: { ok: true, idempotent: true },
    });
    expect(getOperatorRequest(requestId)).toMatchObject({
      status: "cancelled",
      cancelReason: "action_opened",
    });
  });

  it("refuses a finalise with the wrong token as claim_lost, and a missing token too", async () => {
    const requestId = await pendingNudge();
    await call("operator.claimAction", { requestId });

    expect(await call("operator.finaliseAction", { requestId, claimToken: "wrong" })).toEqual({
      ok: false,
      payload: { ok: false, error: "claim_lost" },
    });
    expect(await call("operator.finaliseAction", { requestId })).toEqual({
      ok: false,
      payload: { ok: false, error: "claim_lost" },
    });
  });

  it("releases a lease so another browser can claim immediately", async () => {
    const requestId = await pendingNudge();
    const first = await call("operator.claimAction", { requestId });
    const claimToken = (first.payload as { claim: { claimToken: string } }).claim.claimToken;

    expect(await call("operator.claimAction", { requestId })).toMatchObject({
      ok: false,
      payload: { ok: false, error: "action_already_claimed" },
    });

    expect(await call("operator.releaseAction", { requestId, claimToken })).toEqual({
      ok: true,
      payload: { ok: true },
    });
    expect(await call("operator.claimAction", { requestId })).toMatchObject({ ok: true });
  });
});

describe("operator.listRequests (A7)", () => {
  it("answers `{requests}` and decorates each row with its project id", async () => {
    mocks.projectIdForOperatorRequest.mockReturnValue("proj-1");
    await askOperator({ question: "a?", source: { kind: "agent", agentId: "a" } });

    const { ok, payload } = await call("operator.listRequests", {});

    expect(ok).toBe(true);
    const requests = (payload as { requests: Array<Record<string, unknown>> }).requests;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ question: "a?", projectId: "proj-1" });
  });

  it("answers a question's recommendation when it has one, and no such key when it has none", async () => {
    await askOperator({ question: "a?", source: { kind: "agent", agentId: "a" } });
    await askOperator({
      question: "b?",
      options: ["Ship", "Hold"],
      recommendation: "ship",
      source: { kind: "agent", agentId: "a" },
    });

    const { payload } = await call("operator.listRequests", {});

    const byQuestion = new Map(
      (payload as { requests: Array<Record<string, unknown>> }).requests.map((request) => [request.question, request]),
    );
    expect(byQuestion.get("b?")).toMatchObject({ options: ["Ship", "Hold"], recommendation: "Ship" });
    expect(byQuestion.get("a?")).not.toHaveProperty("recommendation");
  });

  // Frank, 26 Nov 2026: the bell draws "Explain more" only where a press can reach a chat, from this flag.
  it("says which requests Explain more can reach: a question from a chat, not a flow's or a notice", async () => {
    const fromChat = await askOperator({
      question: "a?",
      source: { kind: "agent", agentId: "a", sessionKey: "agent:a:aa:chat-1" },
    });
    const fromFlow = await askOperator({
      question: "b?",
      source: { kind: "flow", runId: "run-1", dispatchId: "d-1", stepName: "Ask" },
    });
    const fromNoChat = await askOperator({ question: "c?", source: { kind: "agent", agentId: "a" } });
    const notice = await notifyOperator({
      message: "d",
      source: { kind: "agent", agentId: "a", sessionKey: "agent:a:aa:chat-1" },
    });

    const { payload } = await call("operator.listRequests", {});

    const byId = new Map(
      (payload as { requests: Array<Record<string, unknown>> }).requests.map((request) => [request.id, request]),
    );
    expect(byId.get(fromChat.requestId)).toMatchObject({ explainable: true });
    for (const id of [fromFlow.requestId, fromNoChat.requestId, notice.requestId]) {
      expect(byId.get(id), id).toBeDefined();
      expect(byId.get(id), id).not.toHaveProperty("explainable");
    }
    expect((await call("operator.getRequest", { requestId: fromChat.requestId })).payload).toMatchObject({
      request: { explainable: true },
    });
    expect((await call("operator.getRequest", { requestId: fromFlow.requestId })).payload).not.toHaveProperty(
      "request.explainable",
    );
    // Worked out on the read, never stored.
    const columns = getDb().prepare("PRAGMA table_info(operator_requests)").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain("explainable");
  });

  it("prefers an open_chat action's own projectId over the source lookup", async () => {
    mocks.projectIdForOperatorRequest.mockReturnValue("from-source");
    await askOperator({
      question: "nudge",
      source: { kind: "agent", agentId: "a" },
      action: { kind: "open_chat", prompt: "go", projectId: "from-action" },
    });

    const { payload } = await call("operator.listRequests", {});
    expect((payload as { requests: Array<{ projectId?: string }> }).requests[0].projectId).toBe("from-action");
  });

  it("filters by status and takes only a numeric limit", async () => {
    const first = await askOperator({ question: "a?", source: { kind: "agent", agentId: "a" } });
    await askOperator({ question: "b?", source: { kind: "agent", agentId: "a" } });
    await call("operator.cancelRequest", { requestId: first.requestId });

    const pending = await call("operator.listRequests", { status: "pending" });
    expect((pending.payload as { requests: unknown[] }).requests).toHaveLength(1);

    const limited = await call("operator.listRequests", { limit: 1 });
    expect((limited.payload as { requests: unknown[] }).requests).toHaveLength(1);

    const ignored = await call("operator.listRequests", { limit: "1" });
    expect((ignored.payload as { requests: unknown[] }).requests).toHaveLength(2);
  });

  it("reports a failure as list_failed", async () => {
    mocks.projectIdForOperatorRequest.mockImplementation(() => {
      throw new Error("projects down");
    });
    await askOperator({ question: "a?", source: { kind: "agent", agentId: "a" } });

    expect(await call("operator.listRequests", {})).toEqual({
      ok: false,
      payload: { error: "list_failed", message: "projects down" },
    });
  });

  // `after` is how a coding harness catches up on the operator's decisions
  // (private-repo/1p/plans/easy-mcp/PLAN.md, `decisions_list`): forward from the last one
  // it saw, each new one once. Without it the order stays newest first, which
  // the bell and the Activity view rely on.
  describe("with an after cursor", () => {
    async function askAt(question: string, createdAt: string): Promise<string> {
      const { requestId } = await askOperator({ question, source: { kind: "agent", agentId: "a" } });
      getDb().prepare("UPDATE operator_requests SET createdAt = ? WHERE id = ?").run(createdAt, requestId);
      return requestId;
    }

    type Listed = { requests: Array<{ id: string; question: string; createdAt: string }> };

    it("reads forward from the cursor, oldest first, and leaves the newest-first order alone without one", async () => {
      await askAt("first?", "2026-09-23T10:00:00.000Z");
      const second = await askAt("second?", "2026-09-23T10:01:00.000Z");
      await askAt("third?", "2026-09-23T10:02:00.000Z");
      await askAt("fourth?", "2026-09-23T10:03:00.000Z");

      const newestFirst = await call("operator.listRequests", {});
      expect((newestFirst.payload as Listed).requests.map((request) => request.question)).toEqual([
        "fourth?",
        "third?",
        "second?",
        "first?",
      ]);

      const forward = await call("operator.listRequests", {
        after: { createdAt: "2026-09-23T10:01:00.000Z", id: second },
      });
      expect(forward.ok).toBe(true);
      expect((forward.payload as Listed).requests.map((request) => request.question)).toEqual(["third?", "fourth?"]);

      const limited = await call("operator.listRequests", {
        after: { createdAt: "2026-09-23T10:01:00.000Z", id: second },
        limit: 1,
      });
      expect((limited.payload as Listed).requests.map((request) => request.question)).toEqual(["third?"]);
    });

    it("breaks a tie on createdAt by id, so two requests made in one millisecond are each seen once", async () => {
      const ids = [await askAt("a?", "2026-09-23T10:00:00.000Z"), await askAt("b?", "2026-09-23T10:00:00.000Z")];
      const [lower, higher] = ids.toSorted();

      const afterLower = await call("operator.listRequests", {
        after: { createdAt: "2026-09-23T10:00:00.000Z", id: lower },
      });
      expect((afterLower.payload as Listed).requests.map((request) => request.id)).toEqual([higher]);

      const afterHigher = await call("operator.listRequests", {
        after: { createdAt: "2026-09-23T10:00:00.000Z", id: higher },
      });
      expect((afterHigher.payload as Listed).requests).toEqual([]);
    });

    it("keeps the status filter with the cursor", async () => {
      const first = await askAt("first?", "2026-09-23T10:00:00.000Z");
      const cancelled = await askAt("withdrawn?", "2026-09-23T10:01:00.000Z");
      await askAt("waiting?", "2026-09-23T10:02:00.000Z");
      await call("operator.cancelRequest", { requestId: cancelled });

      const pending = await call("operator.listRequests", {
        status: "pending",
        after: { createdAt: "2026-09-23T10:00:00.000Z", id: first },
      });
      expect((pending.payload as Listed).requests.map((request) => request.question)).toEqual(["waiting?"]);
    });

    it("refuses a cursor that is not one it handed out", async () => {
      for (const after of [null, "2026-09-23", { createdAt: "2026-09-23T10:00:00.000Z" }, { id: "x" }, []]) {
        expect(await call("operator.listRequests", { after })).toEqual({
          ok: false,
          payload: {
            error: "invalid_after",
            message: "after must be { createdAt, id } from a request this method returned.",
          },
        });
      }
    });
  });
});

describe("operator.getRequest (A8)", () => {
  it("answers `{request}` decorated with its project id", async () => {
    mocks.projectIdForOperatorRequest.mockReturnValue("proj-1");
    const { requestId } = await askOperator({
      question: "a?",
      source: { kind: "agent", agentId: "a" },
    });

    const { ok, payload } = await call("operator.getRequest", { requestId });
    expect(ok).toBe(true);
    expect((payload as { request: Record<string, unknown> }).request).toMatchObject({
      id: requestId,
      projectId: "proj-1",
    });
  });

  // verify-44: this was pinned as a bare `not_found` with no message key, back
  // when a refusal's message went nowhere. It reaches CLI callers and plugin
  // subagents now, and a caller reading "not_found" learns nothing about what
  // was not found. The code is unchanged; the sentence is new.
  it("names the request it could not find, keeping the not_found code", async () => {
    const { ok, payload } = await call("operator.getRequest", { requestId: "op_absent" });
    expect(ok).toBe(false);
    expect(payload).toEqual({
      error: "not_found",
      message: "Operator request op_absent not found.",
    });
  });
});

describe("operator.getConfig (A9)", () => {
  it("normalises the stored channels and defaults routing to an empty object", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: { chat_id: 12345 } },
    });

    expect(await call("operator.getConfig", {})).toEqual({
      ok: true,
      payload: {
        channels: { telegram: [{ chat_id: "12345" }] },
        routing: {},
        inboxHoldMinutes: 10,
        inboxHoldMaxMinutes: 60,
      },
    });
  });

  it("reports a failure as get_config_failed", async () => {
    mocks.readOperatorChannelConfig.mockImplementation(() => {
      throw new Error("disk gone");
    });
    expect(await call("operator.getConfig", {})).toEqual({
      ok: false,
      payload: { error: "get_config_failed", message: "disk gone" },
    });
  });
});

describe("operator.setConfig (A10)", () => {
  function written(): Record<string, unknown> {
    expect(mocks.writeOperatorChannelConfig).toHaveBeenCalledTimes(1);
    return mocks.writeOperatorChannelConfig.mock.calls[0][0] as Record<string, unknown>;
  }

  it("merges into the stored config, canonicalizes legacy routing keys, and answers the merged document", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] },
      routing: { default: ["telegram"], critical: ["telegram"] },
    });

    const { ok, payload } = await call(
      "operator.setConfig",
      {
        channels: { telegram: [{ chat_id: "2", label: "work" }] },
        routing: { critical: ["telegram", "slack"] },
      },
      OWNER_CLIENT,
    );

    expect(ok).toBe(true);
    expect(payload).toEqual({
      channels: { telegram: [{ chat_id: "2", label: "work" }], slack: [{ user_id: "u" }] },
      routing: { default: ["telegram"], urgent: ["telegram", "slack"] },
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
    expect(written()).toEqual(payload);
  });

  it("toggling Urgent on a legacy-only config clears critical and still routes urgent and critical sends", async () => {
    let stored: Record<string, unknown> = {
      channels: { telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] },
      routing: { critical: ["telegram"] },
    };
    mocks.readOperatorChannelConfig.mockImplementation(() => stored as any);
    mocks.writeOperatorChannelConfig.mockImplementation(async (doc: Record<string, unknown>) => {
      stored = doc;
    });

    const { ok, payload } = await call(
      "operator.setConfig",
      {
        routing: { urgent: ["telegram", "slack"] },
      },
      OWNER_CLIENT,
    );

    expect(ok).toBe(true);
    expect((payload as { routing: Record<string, unknown> }).routing).toEqual({
      urgent: ["telegram", "slack"],
    });
    expect((payload as { routing: Record<string, unknown> }).routing).not.toHaveProperty("critical");

    setOperatorConfigReader(() => stored as any);
    const sent: Array<{ channel: string }> = [];
    setOperatorOutboundSender(async (p) => {
      sent.push({ channel: p.channel });
      return { ok: true, messageId: `m-${p.channel}` };
    });

    const res = await askOperator({
      question: "Outage response?",
      urgency: "critical",
      reason: "Primary API down",
      source: { kind: "agent", agentId: "ops" },
    });
    expect(res.notifiedChannels).toEqual(expect.arrayContaining(["telegram", "slack", "in-app"]));
    expect(sent.map((s) => s.channel)).toEqual(["telegram", "slack"]);
  });

  it("deletes a channel on null and on an empty array", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1" }], slack: [{ user_id: "u" }] },
    });
    const { payload } = await call(
      "operator.setConfig",
      {
        channels: { telegram: null, slack: [] },
      },
      OWNER_CLIENT,
    );
    expect(payload).toEqual({ channels: {}, routing: {}, inboxHoldMinutes: 10, inboxHoldMaxMinutes: 60 });
  });

  it("wraps a bare target object into a one-element array and stringifies its values", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({});
    const { payload } = await call(
      "operator.setConfig",
      {
        channels: { telegram: { chat_id: 12345, muted: false, gone: null } },
      },
      OWNER_CLIENT,
    );
    expect(payload).toEqual({
      channels: { telegram: [{ chat_id: "12345", muted: "false" }] },
      routing: {},
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
  });

  it("merges routing only for array values and leaves other tiers alone", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ routing: { default: ["in-app"] } });
    const { payload } = await call(
      "operator.setConfig",
      {
        routing: { critical: ["telegram"], fyi: "telegram" },
      },
      OWNER_CLIENT,
    );
    expect(payload).toMatchObject({
      routing: { default: ["in-app"], urgent: ["telegram"] },
    });
    expect((payload as { routing: Record<string, unknown> }).routing).not.toHaveProperty("critical");
    expect((payload as { routing: Record<string, unknown> }).routing).not.toHaveProperty("fyi");
    expect((payload as { routing: Record<string, unknown> }).routing).not.toHaveProperty("low");
  });

  it("writes the existing config unchanged when the caller sends nothing", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1" }] },
      routing: { default: ["telegram"] },
    });
    const { payload } = await call("operator.setConfig", {}, OWNER_CLIENT);
    expect(payload).toEqual({
      channels: { telegram: [{ chat_id: "1" }] },
      routing: { default: ["telegram"] },
      inboxHoldMinutes: 10,
      inboxHoldMaxMinutes: 60,
    });
  });

  it("reports a failed write as set_config_failed and does not answer ok", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({});
    mocks.writeOperatorChannelConfig.mockRejectedValue(new Error("read-only fs"));
    expect(await call("operator.setConfig", { channels: {} }, OWNER_CLIENT)).toEqual({
      ok: false,
      payload: { error: "set_config_failed", message: "read-only fs" },
    });
  });
});

/**
 * #880: a notice (operator_notify) is closed the moment it is sent, since
 * nothing waits on it, and the bell listed only open questions, so an instance
 * routing notices to in-app alone told the operator nothing. A notice is now
 * unread in the bell until the operator reads or dismisses it, and stays in the
 * history either way.
 */
describe("notices in the bell (#880)", () => {
  type Listed = { requests: Array<Record<string, unknown>> };

  async function notice(message = "the build is green"): Promise<string> {
    const { payload } = await call("operator.notify", { message });
    return (payload as { requestId: string }).requestId;
  }

  it("lists a notice sent to in-app as unread, marked as expecting no answer", async () => {
    const requestId = await notice();

    const { ok, payload } = await call("operator.listRequests", { unreadNotices: true });

    expect(ok).toBe(true);
    expect((payload as Listed).requests).toEqual([
      expect.objectContaining({
        id: requestId,
        question: "the build is green",
        status: "cancelled",
        cancelReason: "notify_only",
        expectReply: false,
        unread: true,
      }),
    ]);
  });

  it("reading it takes it out of the bell and keeps it in the history, with when it was read", async () => {
    const requestId = await notice();

    expect(await call("operator.markNoticesRead", { requestIds: [requestId] })).toEqual({
      ok: false,
      payload: expect.objectContaining({ error: "operator_only" }),
    });
    expect(await call("operator.markNoticesRead", { requestIds: [requestId] }, OWNER_CLIENT)).toEqual({
      ok: true,
      payload: { marked: 1 },
    });

    const bell = await call("operator.listRequests", { unreadNotices: true });
    expect((bell.payload as Listed).requests).toEqual([]);
    const history = await call("operator.listRequests", { status: "cancelled" });
    const row = (history.payload as Listed).requests.find((request) => request.id === requestId);
    expect(row).toMatchObject({ id: requestId, expectReply: false, readAt: expect.any(String) });
    expect(row).toMatchObject({ unread: false });
    // Reading it again changes nothing.
    expect(await call("operator.markNoticesRead", { requestIds: [requestId] }, OWNER_CLIENT)).toEqual({
      ok: true,
      payload: { marked: 0 },
    });
  });

  it("leaves questions as they were: pending, expecting an answer, never in the notices", async () => {
    const { requestId } = await askOperator({ question: "ship it?", source: { kind: "agent", agentId: "a" } });
    await notice();

    const pending = await call("operator.listRequests", { status: "pending" });
    expect((pending.payload as Listed).requests).toEqual([
      expect.objectContaining({ id: requestId, status: "pending", expectReply: true }),
    ]);
    const bell = await call("operator.listRequests", { unreadNotices: true });
    expect((bell.payload as Listed).requests.map((request) => request.id)).not.toContain(requestId);
    // A new question starts unread, so marking it read marks one while keeping it pending.
    expect(await call("operator.markNoticesRead", { requestIds: [requestId] }, OWNER_CLIENT)).toEqual({
      ok: true,
      payload: { marked: 1 },
    });
    expect(getOperatorRequest(requestId)).toMatchObject({ status: "pending" });
  });

  it("puts no test send to another channel in the bell, and does put an in-app test there", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: { telegram: [{ chat_id: "1" }] } });
    await call("operator.testChannel", { channel: "telegram" });
    expect(((await call("operator.listRequests", { unreadNotices: true })).payload as Listed).requests).toEqual([]);

    await call("operator.testChannel", { channel: "in-app" });
    expect(((await call("operator.listRequests", { unreadNotices: true })).payload as Listed).requests).toHaveLength(1);
  });

  it("refuses to mark nothing", async () => {
    expect(await call("operator.markNoticesRead", {}, OWNER_CLIENT)).toEqual({
      ok: false,
      payload: { error: "missing_param", message: "requestIds is required" },
    });
  });
});

describe("operator.testChannel (A11)", () => {
  it("refuses without a channel", async () => {
    expect(await call("operator.testChannel", {})).toEqual({
      ok: false,
      payload: { error: "missing_param", message: "channel is required" },
    });
  });

  it("sends a one-way fyi ask on that channel only, then closes it as test_send", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: { telegram: [{ chat_id: "1" }] } });

    const { ok, payload } = await call("operator.testChannel", { channel: "telegram" });

    expect(ok).toBe(true);
    expect(payload).toMatchObject({ ok: true, notified: ["telegram"], failed: [] });
    expect(mocks.sendRuntimeChannelMessage).toHaveBeenCalledTimes(1);
    const [, sent] = mocks.sendRuntimeChannelMessage.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(sent).toMatchObject({ channel: "telegram", to: "1", sessionKeyPrefix: "operator" });
    // One-way: no reply footer on the test message.
    expect(String(sent.text)).not.toContain("Reply here to answer");

    const rows = getDb().prepare("SELECT status, cancelReason FROM operator_requests").all() as Array<{
      status: string;
      cancelReason: string;
    }>;
    expect(rows).toEqual([{ status: "cancelled", cancelReason: "test_send" }]);
  });

  it("reports the per-target failure for the channel under test", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({
      channels: { telegram: [{ chat_id: "1", label: "personal" }] },
    });
    mocks.sendRuntimeChannelMessage.mockResolvedValue({ ok: false, error: "chat not found" });

    const { ok, payload } = await call("operator.testChannel", { channel: "telegram" });

    expect(ok).toBe(true);
    expect(payload).toMatchObject({
      ok: false,
      notified: [],
      failed: [{ channel: "telegram[personal]", error: "chat not found" }],
      error: "chat not found",
    });
  });

  it("falls back to send_failed when no failure names the channel", async () => {
    mocks.readOperatorChannelConfig.mockReturnValue({ channels: {} });

    const { payload } = await call("operator.testChannel", { channel: "telegram" });
    expect(payload).toMatchObject({
      ok: false,
      failed: [{ channel: "telegram", error: "no_target_configured" }],
      error: "no_target_configured",
    });
  });

  it("reports a thrown failure as test_failed", async () => {
    mocks.readOperatorChannelConfig.mockImplementation(() => {
      throw new Error("config unreadable");
    });
    const fresh = install();
    const captured: Responded[] = [];
    await fresh["operator.testChannel"]({
      params: { channel: "telegram" },
      respond: (ok, payload) => captured.push({ ok, payload }),
    });
    expect(captured[0]).toEqual({
      ok: false,
      payload: { error: "test_failed", message: "config unreadable" },
    });
  });
});
