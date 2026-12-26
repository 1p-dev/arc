import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

/**
 * A coding harness's `/model`, through the REAL `chat.send`, door, queue and
 * `sessions.patch` (`chat-send-harness-model.ts`). The pin is the operator's own
 * pin path: the double for `callGateway` hands the call to the real
 * `sessions.patch` handler, so what is asserted is the chat's stored pin and
 * the line the chat shows, not a mock's arguments. Only the run itself and the
 * two things a unit test cannot have (a public chat, a pi run to steer into)
 * are doubled.
 */

const doubles = vi.hoisted(() => ({
  dispatchInboundMessage: vi.fn(),
  steerIntoActiveRun: vi.fn((_sessionId: string, _text: string, _opts?: Record<string, unknown>): boolean => false),
  callGateway: vi.fn(),
  publicChats: new Set<string>(),
}));

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: doubles.dispatchInboundMessage,
}));

vi.mock("../../agents/steering.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/steering.js")>()),
  steerIntoActiveRun: doubles.steerIntoActiveRun,
}));

vi.mock("../call.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../call.js")>()),
  callGateway: doubles.callGateway,
}));

vi.mock("../../sessions/public-chat.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/public-chat.js")>()),
  isPublicChat: (sessionKey: string) => doubles.publicChats.has(sessionKey),
}));

const { chatHandlers } = await import("./chat.js");
const { sessionsHandlers } = await import("./sessions.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { recordExternalUserActivity, setChatCatalogDbPathForTests, closeChatCatalogDbForTests } =
  await import("../../chat-catalog/store.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { updateSessionStoreEntry } = await import("../../config/sessions/store.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { createGatewayBoundSessionInputRuntime } = await import("../session-input-runtime.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { readChatHistoryPage } = await import("./chat-history-page.js");
const { createApiKey } = await import("../api-keys-store.js");
const { closeRoutingStore, setAgentsMayAskOutsideRouting, setModelNotRoutable, setRoutingDbPathForTests } =
  await import("../../agents/routing/store.js");

type SubagentRunParams = import("../../plugins/runtime/types.js").SubagentRunParams;

const KEY = "ak_laptop";
const OWN = "agent:research:aa:own-chat";
const THEIRS = "agent:research:aa:operators-chat";
const MODEL = "anthropic/claude-sonnet-5-5";
const SET_LINE = `Model set to ${MODEL} for this chat.`;

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;
let runs: SubagentRunParams[];
let context: GatewayRequestContext;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => [
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "anthropic", contextWindow: 200_000 },
    ],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function harnessClient(scopes: string[]) {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.write"],
      client: { id: "gateway-client", displayName: "Claude Code (laptop)" },
    },
    internal: {
      apiKeyCaller: {
        keyId: KEY,
        contactId: "contact_laptop",
        displayName: "Claude Code (laptop)",
        scopes,
        allowedMethods: new Set(["chat.send", "sessions.create"]),
      },
    },
  };
}

type Answer = { ok: boolean; payload?: Record<string, unknown>; error?: { message?: string } };

async function send(message: string, options: { chat?: string; scopes?: string[] } = {}): Promise<Answer> {
  let answer: Answer | undefined;
  await chatHandlers["chat.send"]({
    params: { sessionKey: options.chat ?? OWN, message, idempotencyKey: `send-${Math.random()}` },
    respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
      answer = { ok, payload, error };
    }) as never,
    req: { type: "req", id: "1", method: "chat.send" },
    client: harnessClient(options.scopes ?? ["mcp.chat", "mcp.model"]) as never,
    isWebchatConnect: () => false,
    context,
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

/** The chat's visible rows as text, so a line shows or does not. */
function chatText(chat: string): string {
  const page = readChatHistoryPage({ sessionKey: chat });
  return page.ok ? JSON.stringify(page.payload.messages) : "";
}

function pinOf(chat: string): string | undefined {
  const entry = loadSessionEntry(chat).entry;
  return entry?.modelOverride ? `${entry.providerOverride}/${entry.modelOverride}` : undefined;
}

async function seedChat(chat: string, startedBy?: string): Promise<void> {
  await recordExternalUserActivity({ sessionKey: chat, agentId: "research" });
  await ensureSessionInputTarget({ sessionKey: chat });
  if (startedBy) {
    const { storePath } = loadSessionEntry(chat);
    await updateSessionStoreEntry({ storePath, sessionKey: chat, update: async () => ({ startedBy }) });
  }
}

beforeEach(async () => {
  env = createA2aTestEnvironment("mcp-harness-model-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  setRoutingDbPathForTests(":memory:");
  runs = [];
  context = createContext();
  doubles.publicChats.clear();
  doubles.dispatchInboundMessage.mockReset();
  doubles.steerIntoActiveRun.mockReset();
  doubles.steerIntoActiveRun.mockImplementation(() => false);
  // The operator's pin path: the real handler, as the loopback call reaches it.
  doubles.callGateway.mockReset();
  doubles.callGateway.mockImplementation(async (opts: { method: string; params: Record<string, unknown> }) => {
    expect(opts.method).toBe("sessions.patch");
    let answer: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
    await sessionsHandlers["sessions.patch"]({
      params: opts.params,
      respond: ((ok: boolean, payload?: unknown, error?: { message?: string }) => {
        answer = { ok, payload, error };
      }) as never,
      req: { type: "req", id: "2", method: "sessions.patch" },
      client: null,
      isWebchatConnect: () => false,
      context,
    });
    if (!answer?.ok) {
      throw new Error(answer?.error?.message ?? "sessions.patch failed");
    }
    return answer.payload;
  });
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
  await seedChat(OWN, `mcp:${KEY}`);
  await seedChat(THEIRS);
});

afterEach(() => {
  service?.stop();
  service = undefined;
  closeOrchestrationDb();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

function lineCount(chat: string, line: string): number {
  return chatText(chat).split(line).length - 1;
}

describe("a harness with the model scope, in a chat it started", () => {
  it("pins the model, shows one line, and sends the agent nothing", async () => {
    const answer = await send(`/model ${MODEL}`);
    await settle();

    expect(answer).toMatchObject({ ok: true, payload: { status: "handled", sessionKey: OWN, notice: SET_LINE } });
    expect(pinOf(OWN)).toBe(MODEL);
    expect(lineCount(OWN, SET_LINE)).toBe(1);
    expect(runs).toHaveLength(0);
    expect(doubles.dispatchInboundMessage).not.toHaveBeenCalled();
  });

  it("reads the current model with /model alone", async () => {
    await send(`/model ${MODEL}`);
    const answer = await send("/model");
    expect(answer.payload).toMatchObject({ status: "handled", notice: `This chat's model is pinned to ${MODEL}.` });
    expect(pinOf(OWN)).toBe(MODEL);
  });

  it("refuses a model the catalogue does not carry, with one line and no pin", async () => {
    const answer = await send("/model anthropic/claude-nonesuch");
    expect(answer.payload).toMatchObject({ status: "handled" });
    expect(String(answer.payload?.notice)).toMatch(/not in this instance's catalogue/);
    expect(pinOf(OWN)).toBeUndefined();
    expect(lineCount(OWN, "not in this instance's catalogue")).toBe(1);
    expect(chatText(OWN)).not.toContain("nonesuch");
  });

  it("lets an mcp.owner key pin an outside-routing model through the in-process operator path while refusing non-owner keys", async () => {
    setModelNotRoutable(MODEL, true);
    setAgentsMayAskOutsideRouting(false);

    const nonOwner = await send(`/model ${MODEL}`);
    expect(nonOwner.payload).toMatchObject({ status: "handled" });
    expect(String(nonOwner.payload?.notice)).toContain("only the operator can pin it");
    expect(pinOf(OWN)).toBeUndefined();

    const { record } = createApiKey({
      name: "Owner harness",
      contactId: "contact_owner",
      scopes: ["mcp.chat", "mcp.model", "mcp.owner"],
    });
    const ownerChat = "agent:research:aa:owner-harness-chat";
    await seedChat(ownerChat, `mcp:${record.id}`);
    let answer: Answer | undefined;
    await chatHandlers["chat.send"]({
      params: { sessionKey: ownerChat, message: `/model ${MODEL}`, idempotencyKey: "send-owner-model" },
      respond: ((ok: boolean, payload?: Record<string, unknown>, error?: Answer["error"]) => {
        answer = { ok, payload, error };
      }) as never,
      req: { type: "req", id: "1", method: "chat.send" },
      client: {
        connect: {
          role: "operator",
          scopes: ["operator.write"],
          client: { id: "gateway-client", displayName: "Owner harness" },
        },
        internal: {
          apiKeyCaller: {
            keyId: record.id,
            contactId: "contact_owner",
            displayName: "Owner harness",
            scopes: ["mcp.chat", "mcp.model", "mcp.owner"],
            allowedMethods: new Set(["chat.send", "sessions.create"]),
          },
        },
      } as never,
      isWebchatConnect: () => false,
      context,
    });
    await settle();
    expect(answer).toMatchObject({ ok: true, payload: { status: "handled", sessionKey: ownerChat, notice: SET_LINE } });
    expect(pinOf(ownerChat)).toBe(MODEL);
    expect(loadSessionEntry(ownerChat).entry?.modelInitiatedBy).toBeUndefined();
  });
});

describe("a harness without the scope", () => {
  it("gets the refusal line, no pin, and no turn", async () => {
    const answer = await send(`/model ${MODEL}`, { scopes: ["mcp.chat"] });
    await settle();
    expect(answer.payload).toMatchObject({ status: "handled" });
    expect(String(answer.payload?.notice)).toMatch(/may not change a chat's model/);
    expect(chatText(OWN)).toContain("may not change a chat's model");
    expect(pinOf(OWN)).toBeUndefined();
    expect(doubles.callGateway).not.toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });
});

describe("a chat that is not the harness's", () => {
  it("refuses a chat it only could post into, with the scope on", async () => {
    const answer = await send(`/model ${MODEL}`, { chat: THEIRS });
    await settle();
    expect(String(answer.payload?.notice)).toMatch(/only of a chat it started or was given/);
    // Told to the harness alone: a key writes no line into a chat that is not its own.
    expect(chatText(THEIRS)).not.toContain("Model not changed");
    expect(pinOf(THEIRS)).toBeUndefined();
    expect(doubles.callGateway).not.toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });

  it("refuses a chat another key started", async () => {
    await seedChat("agent:research:aa:desktops-chat", "mcp:ak_desktop");
    const answer = await send(`/model ${MODEL}`, { chat: "agent:research:aa:desktops-chat" });
    expect(String(answer.payload?.notice)).toMatch(/only of a chat it started or was given/);
    expect(pinOf("agent:research:aa:desktops-chat")).toBeUndefined();
  });
});

describe("a public chat", () => {
  it("is never honoured, even one the harness started, with the scope on", async () => {
    doubles.publicChats.add(OWN);
    const answer = await send(`/model ${MODEL}`);
    expect(String(answer.payload?.notice)).toMatch(/public chat/);
    expect(pinOf(OWN)).toBeUndefined();
    expect(doubles.callGateway).not.toHaveBeenCalled();
  });
});

describe("every other command from a harness stays text", () => {
  it("delivers each as the harness's words, in a chat it started, and changes nothing", async () => {
    const texts = [
      "/think high",
      "/new",
      "/reset",
      "/elevated full",
      `/model ${MODEL} and then fix the build`,
      `please /model ${MODEL}`,
    ];
    for (const [index, text] of texts.entries()) {
      const chat = `agent:research:aa:text-${index}`;
      await seedChat(chat, `mcp:${KEY}`);
      const answer = await send(text, { chat });
      await settle();
      expect(answer.ok, text).toBe(true);
      expect(answer.payload?.status, text).not.toBe("handled");
      expect(pinOf(chat), text).toBeUndefined();
    }
    expect(runs.map((run) => run.message).toSorted()).toEqual([...texts].toSorted());
    expect(doubles.callGateway).not.toHaveBeenCalled();
  });
});
