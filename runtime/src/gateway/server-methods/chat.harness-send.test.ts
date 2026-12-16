import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A coding harness's `chat.send`, through the REAL session-input queue.
 *
 * A harness calls through `/mcp` with its API key, and the method sees a client
 * whose `internal.apiKeyCaller` names the key (private-repo/1p/plans/easy-mcp/PLAN.md).
 * Its words must never be the operator's: they go through the attributed-peer
 * door onto the durable queue as `remote_peer` with the harness named, never
 * through the direct run below it. This file pins that through the real
 * handler, the real door, the real queue store and the gateway's own delivery
 * service, as `a2a/conversation/ingress-queue.test.ts` does for the A2A side:
 * only the two things a unit test cannot have are doubled, a pi run to steer
 * into (`steerIntoActiveRun`) and the run itself (`runFromStoredAuthority`).
 *
 * The chat, its transcript and its catalogue row are real, made the way a
 * queue target is made (`ensureSessionInputTarget`), so the missing-chat
 * refusal, the participant write and the cursor all read real stores.
 */

const doubles = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(),
  steerIntoActiveRun: vi.fn((_sessionId: string, _text: string, _opts?: Record<string, unknown>): boolean => false),
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: doubles.dispatchInboundMessage,
}));

vi.mock("../../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/steering.js")>()),
  steerIntoActiveRun: doubles.steerIntoActiveRun,
}));

const { chatHandlers } = await import("./chat.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { recordExternalUserActivity, setChatCatalogDbPathForTests, closeChatCatalogDbForTests } =
  await import("../../chat-catalog/store.js");
const { sessionIndexGet } = await import("../../chat-catalog/session-index.js");
const { buildA2aHostedTurnContext } = await import("../../a2a/conversation/hosted-turn.js");
const { countA2aOtherSides } = await import("../../a2a/conversation/participants.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { addChannel, createContact } = await import("../../flowdown/runtime/contacts.js");
const { createGatewayBoundSessionInputRuntime } = await import("../session-input-runtime.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");
const { loadSessionEntry } = await import("../session-utils.js");

type SubagentRunParams = import("../../plugins/runtime/types.js").SubagentRunParams;

const CHAT = "agent:research:aa:harness-chat";

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let runs: SubagentRunParams[];
let steers: Array<{ text: string; opts: Record<string, unknown> }>;

function createContext(activeRunFor?: string): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(activeRunFor ? [["run-operator", { sessionKey: activeRunFor }]] : []),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function harnessClient(scopes: string[] = ["mcp.chat"]) {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.write"],
      client: { id: "gateway-client", displayName: "Claude Code (laptop)" },
    },
    internal: {
      apiKeyCaller: {
        keyId: "ak_laptop",
        contactId: "contact_laptop",
        displayName: "Claude Code (laptop)",
        scopes,
        allowedMethods: new Set(["chat.send", "sessions.create"]),
      },
    },
  };
}

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string; details?: unknown } };

async function send(
  params: { sessionKey?: string; message?: string; idempotencyKey?: string; attachments?: unknown[] },
  options: { client?: unknown; context?: GatewayRequestContext } = {},
): Promise<Answer> {
  let answer: Answer | undefined;
  await chatHandlers["chat.send"]({
    params: {
      sessionKey: params.sessionKey ?? CHAT,
      message: params.message ?? "the build is green",
      idempotencyKey: params.idempotencyKey ?? `send-${Math.random()}`,
      ...(params.attachments ? { attachments: params.attachments } : {}),
    },
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method: "chat.send" },
    client: (options.client ?? harnessClient()) as never,
    isWebchatConnect: () => false,
    context: options.context ?? createContext(),
  });
  if (!answer) {
    throw new Error("chat.send did not answer");
  }
  return answer;
}

async function settle(): Promise<void> {
  await service?.drainNow();
  await service?.waitForIdle();
}

/** A run is streaming in the chat: every steer offered to it lands. */
function runningTurn(): void {
  doubles.steerIntoActiveRun.mockImplementation((_sessionId, text, opts = {}) => {
    steers.push({ text, opts });
    (opts.onQueued as (() => void) | undefined)?.();
    void (opts.onDrained as (() => void | Promise<void>) | undefined)?.();
    return true;
  });
}

function queueRows(): Array<{ idempotency_key: string }> {
  return getPlayerOneDb()
    .prepare(
      "SELECT idempotency_key FROM session_input_queue UNION ALL SELECT idempotency_key FROM session_input_receipts",
    )
    .all() as Array<{ idempotency_key: string }>;
}

beforeEach(async () => {
  env = createA2aTestEnvironment("mcp-harness-send-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  runs = [];
  steers = [];
  doubles.dispatchInboundMessage.mockReset();
  doubles.steerIntoActiveRun.mockReset();
  doubles.steerIntoActiveRun.mockImplementation(() => false);
  const started = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: (async (params: SubagentRunParams) => {
      runs.push(params);
      return { runId: `run-${runs.length}` };
    }) as never,
  });
  started.start();
  service = started;
  createGatewayBoundSessionInputRuntime(started);
  await recordExternalUserActivity({ sessionKey: CHAT, agentId: "research" });
  await ensureSessionInputTarget({ sessionKey: CHAT });
});

afterEach(() => {
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("a harness's message through chat.send", () => {
  it("lands on the queue as the harness, never through the operator's direct run", async () => {
    const answer = await send({ message: "the build is green" });
    await settle();

    expect(answer).toMatchObject({ ok: true, payload: { status: "started", sessionKey: CHAT } });
    expect(typeof answer.payload?.cursor).toBe("number");
    expect(doubles.dispatchInboundMessage).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ sessionKey: CHAT, message: "the build is green" });
    expect(runs[0]?.inputProvenance).toEqual({
      kind: "remote_peer",
      sourceChannel: "mcp",
      sourceTool: "player-one-mcp",
      remoteAuthor: { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" },
    });
  });

  it("defers behind a running turn without mcp.owner, rather than steering into it", async () => {
    // A steered message joins a run whose tools were fixed when it started, so
    // a harness steered into the operator's running turn would reach the
    // owner's tools. Without the owner switch it takes a turn of its own.
    runningTurn();

    const answer = await send({}, { context: createContext(CHAT) });
    await settle();

    expect(answer.payload?.status).toBe("queued");
    expect(steers).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  it("steers into the running turn with mcp.owner", async () => {
    runningTurn();

    await send({}, { client: harnessClient(["mcp.chat", "mcp.owner"]), context: createContext(CHAT) });
    await settle();

    expect(steers).toHaveLength(1);
    expect(steers[0]?.opts.source).toBe("remote_peer");
    expect(runs).toEqual([]);
  });

  it("delivers a retry once, and says it was a duplicate", async () => {
    const first = await send({ idempotencyKey: "tool-call-1" });
    await settle();
    const retry = await send({ idempotencyKey: "tool-call-1" });
    await settle();

    expect(first.payload?.status).toBe("started");
    expect(retry.payload?.status).toBe("duplicate");
    expect(runs).toHaveLength(1);
    // Scoped to the key, so another harness's "tool-call-1" is its own message.
    expect(queueRows().map((row) => row.idempotency_key)).toContain("mcp:ak_laptop:tool-call-1");
  });

  it("carries a command's text as words, never as a command", async () => {
    // Nothing on this path runs `/reset` or `/stop`: the queue is handed the
    // text, and the `agent` method skips its command parsing for a harness turn
    // (`agent.mcp-harness-turn.test.ts`).
    const answer = await send({ message: "/reset" });
    await settle();

    expect(answer.ok).toBe(true);
    expect(doubles.dispatchInboundMessage).not.toHaveBeenCalled();
    expect(runs.map((run) => run.message)).toEqual(["/reset"]);
  });

  it("refuses a chat that does not exist, and never falls back to main", async () => {
    for (const sessionKey of ["agent:research:aa:nobody-made-this", "main", "nobody-made-this"]) {
      const answer = await send({ sessionKey });
      expect(answer.ok, sessionKey).toBe(false);
      expect(answer.error?.details).toMatchObject({ reason: "not_found" });
    }
    await settle();
    expect(runs).toEqual([]);
    expect(queueRows()).toEqual([]);
  });

  it("files the harness as one of the chat's participants, so its contact tag resolves", async () => {
    const contact = createContact({ displayName: "Claude Code (laptop)", kind: "external", isAgent: true });
    const channel = addChannel({ contactId: contact.id, channel: "mcp", address: "ak_laptop", verified: true });

    await send({});

    expect(loadSessionEntry(CHAT).entry?.participants).toEqual([
      {
        id: "mcp:ak_laptop",
        speaker: "mcp:ak_laptop",
        kind: "agent",
        displayName: "Claude Code (laptop)",
        peerId: "mcp:ak_laptop",
        contactId: contact.id,
        channelId: channel.id,
        isAgent: true,
      },
    ]);
  });

  it("marks the harness's contact as heard from, once a minute at most", async () => {
    const contact = createContact({ displayName: "Claude Code (laptop)", kind: "external", isAgent: true });
    addChannel({ contactId: contact.id, channel: "mcp", address: "ak_laptop", verified: true });
    const { getContact } = await import("../../flowdown/runtime/contacts.js");
    expect(getContact(contact.id)).not.toHaveProperty("lastSeenAt");

    await send({});
    await vi.waitFor(() => expect(getContact(contact.id)?.lastSeenAt).toEqual(expect.any(String)));
    const first = getContact(contact.id)?.lastSeenAt;

    // Within the minute: the read the send already made says so, and nothing moves.
    await send({});
    await settle();
    expect(getContact(contact.id)?.lastSeenAt).toBe(first);
  });

  it("leaves an ordinary chat an ordinary one: no shared marker, no shared-chat reminder", async () => {
    // The harness is kept as a participant so its face and tag resolve, but it
    // is the operator's own tool and reads the whole chat, so the chat is not
    // shared with anybody. The list's room marker is derived from the
    // catalogue's count, and the shared-chat line the agent is given from the
    // chat being a hosted conversation's.
    const contact = createContact({ displayName: "Claude Code (laptop)", kind: "external", isAgent: true });
    addChannel({ contactId: contact.id, channel: "mcp", address: "ak_laptop", verified: true });

    await send({});

    expect(loadSessionEntry(CHAT).entry?.participants).toHaveLength(1);
    expect(sessionIndexGet(CHAT)).toMatchObject({ participantCount: 0, room: null });
    expect(buildA2aHostedTurnContext(CHAT)).toBeUndefined();
  });

  it("counts connections as other sides and a harness as none", () => {
    const harness = {
      id: "mcp:ak_laptop",
      kind: "agent",
      displayName: "Claude Code",
      peerId: "mcp:ak_laptop",
    } as const;
    const rae = { id: "grant-1:ctx-1", kind: "agent", displayName: "Rae", peerId: "peer-acme" } as const;
    const dana = { id: "grant-2:ctx-9", kind: "human", displayName: "Dana", peerId: "peer-other" } as const;

    expect(countA2aOtherSides([harness])).toBe(0);
    expect(countA2aOtherSides([rae, harness])).toBe(1);
    expect(countA2aOtherSides([rae, dana, harness])).toBe(2);
  });

  it("takes text only", async () => {
    const answer = await send({ attachments: [{ type: "image", mimeType: "image/png", content: "AAAA" }] });

    expect(answer.ok).toBe(false);
    expect(queueRows()).toEqual([]);
  });

  it("leaves the operator's own send exactly as it was", async () => {
    // The control: a client with no key caller takes the direct run (not the
    // harness queue), while still writing its durable receipt on settlement.
    doubles.dispatchInboundMessage.mockResolvedValue(undefined);
    await send({}, { client: { connect: { role: "operator", scopes: ["operator.write"], client: { id: "cli" } } } });
    await settle();

    expect(doubles.dispatchInboundMessage).toHaveBeenCalled();
    expect(runs).toEqual([]);
    const queuedOnly = getPlayerOneDb().prepare("SELECT idempotency_key FROM session_input_queue").all() as Array<{
      idempotency_key: string;
    }>;
    expect(queuedOnly).toEqual([]);
  });
});
