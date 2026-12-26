/**
 * A card answered while its chat is busy, end to end in-process: the answer waits in the chat's queue and reaches the
 * agent once, and the card is answered by the row it wrote.
 *
 * Both ways into the queue are driven: `chat.queue.enqueue`, which the page uses while a reply runs, and the `agent`
 * method, which hands a send to the queue when a turn has just started. The queue and its store, the dispatch the
 * gateway wires (`runGatewaySubagentFromSessionInput`), the `agent` door, the card store and its transcript watcher
 * are the real ones. The one thing stubbed is the model run, which appends the user turn as the run does.
 *
 * And what may happen to an answer while it waits: a second answer, a restart, a long reply, a try that fails, a card
 * that is changed, closed or answered meanwhile, and the person taking the answer back.
 */

import fs from "node:fs";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";

const run = vi.hoisted(() => ({ dispatched: [] as Array<Record<string, unknown>>, transcriptPath: "" }));

vi.mock("../commands/agent.js", async () => {
  const { installSessionTranscriptSeqTracker } = await import("../sessions/transcript-seq.js");
  const { guardSessionManager } = await import("../agents/session-tool-result-guard-wrapper.js");
  const persistTurn = async (opts: Record<string, unknown>) => {
    run.dispatched.push(opts);
    const manager = SessionManager.open(run.transcriptPath);
    installSessionTranscriptSeqTracker(manager);
    const guarded = guardSessionManager(manager, {
      agentId: "main",
      sessionKey: opts.sessionKey as string,
      clientMessageId: opts.clientMessageId as string | undefined,
      uiResponse: opts.uiResponse as never,
      inputProvenance: opts.inputProvenance as never,
    });
    guarded.appendMessage({
      role: "user",
      content: [{ type: "text", text: opts.message as string }],
      timestamp: Date.now(),
    } as never);
    return { payloads: [] };
  };
  return { agentCommand: persistTurn, agentCommandFromIngress: persistTurn };
});

const { createA2aTestEnvironment } = await import("../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../agents/session-input/gateway.js");
const { createSessionInputQueueStore, dropQueuedSessionInputsForSession } =
  await import("../agents/session-input/store.js");
const { finalizeSystemMessagesForModel, prepareSystemMessagesForModel } =
  await import("../agents/system-message-context.js");
const { recordExternalUserActivity } = await import("../chat-catalog/store.js");
const { SessionStore } = await import("../config/sessions.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../config/sessions/sessions-db.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../gateway/composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../gateway/method-scopes.js");
const { agentHandlers } = await import("../gateway/server-methods/agent.js");
const { chatQueueHandlers } = await import("../gateway/server-methods/chat-queue.js");
const { runGatewaySubagentFromSessionInput, setFallbackGatewayContext } = await import("../gateway/server-plugins.js");
const { ensureSessionInputTarget } = await import("../gateway/session-input-target.js");
const { loadSessionEntry } = await import("../gateway/session-utils.js");
const { getPlayerOneDb } = await import("../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../player-one-db/orchestration-store.js");
const { buildUiResponseMarker } = await import("./compose.js");
const { installUiCards, locateSessionTranscript, uiCardsHandlers } = await import("./index.js");
const { readTranscriptEntriesSync } = await import("./transcript-entries.js");
type CardRecord = import("./types.js").CardRecord;
type CardSpec = import("./types.js").CardSpec;

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";
const LIMITS = {
  maxComponents: 120,
  maxDepth: 12,
  maxRenderedNodes: 400,
  maxListItems: 100,
  maxVaultFields: 4,
  maxActionNames: 20,
  maxDataBytes: 32768,
  maxTextChars: 4000,
  maxLabelChars: 80,
  maxFieldLabelChars: 80,
};

const spec: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["note", "yes", "more"] },
    { id: "note", component: "TextField", value: { path: "/note" } },
    { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
    { id: "more", component: "Button", label: "More", action: { event: { name: "load_more" } } },
  ],
};

function card(): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: UI_ID,
    sessionKey: SESSION,
    projectId: null,
    title: "Pick",
    spec,
    data: { note: "" },
    finalActions: ["confirm"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-10-08T00:00:00.000Z",
    updatedAt: "2026-10-08T00:00:00.000Z",
    answeredEntryId: null,
  };
}

/** The operator's own chat page. */
const PAGE = {
  connId: "conn-page",
  connect: {
    role: "operator",
    scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
    client: { id: "player-one-control-ui", mode: "webchat" },
  },
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let cards: ReturnType<typeof installUiCards>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService>;
/** Whether a reply is running in the chat. */
let replyRuns = false;
/** How far the cards' clock is from the real one. */
let clockSkewMs = 0;
/** How many of the queue's next tries the chat refuses after the card's door has accepted the answer. */
let failingTries = 0;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    broadcastToConnIds: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(replyRuns ? [["run-before", { sessionKey: SESSION }]] : []),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    removeChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function answer(overrides: Record<string, unknown> = {}) {
  return { uiId: UI_ID, round: 1, revision: 1, action: "confirm", values: { note: "yes please" }, ...overrides };
}

type Way = "chat.queue.enqueue" | "agent";
const WAYS: Way[] = ["chat.queue.enqueue", "agent"];

/** Sends a card press the way the page does while the chat is busy; both ways end in the chat's queue. */
async function press(way: Way, key: string, uiResponse: Record<string, unknown> = answer(), client: unknown = PAGE) {
  const respond = vi.fn();
  const text = "Pick: confirm";
  const params =
    way === "agent"
      ? { sessionKey: SESSION, idempotencyKey: key, message: text, uiResponse }
      : { sessionKey: SESSION, idempotencyKey: key, kind: "message", text, uiResponse };
  const handler = way === "agent" ? agentHandlers.agent : chatQueueHandlers["chat.queue.enqueue"];
  await handler({
    req: { id: `req-${key}`, type: "req", method: way, params },
    params: params as never,
    client: client as never,
    isWebchatConnect: () => true,
    respond: respond as never,
    context: createContext(),
  });
  const [ok, payload, error] = respond.mock.calls[0] ?? [];
  return { ok, payload, error } as {
    ok: boolean;
    payload?: Record<string, unknown>;
    error?: { message?: string; details?: Record<string, unknown> };
  };
}

/** The reply ends and the queue goes on. */
async function replyEnds() {
  replyRuns = false;
  service.notifySessionTurnEnded(SESSION);
  await service.drainNow();
  await service.waitForIdle();
}

function answerRows() {
  return (readTranscriptEntriesSync(run.transcriptPath) ?? []).filter(
    (entry) => (entry.message as { uiResponse?: unknown } | undefined)?.uiResponse !== undefined,
  );
}

async function setSendPolicy(sendPolicy: "deny" | undefined) {
  const { storePath, entry } = loadSessionEntry(SESSION);
  await SessionStore.upsert(storePath, SESSION, { ...entry, sendPolicy } as never);
}

function installCards() {
  cards = installUiCards({
    validate: (input) => ({ ok: true, card: { ...(input as CardSpec), version: "v0.9.1" } }),
    limits: LIMITS,
    catalogue: "player-one-chat@1",
    now: () => Date.now() + clockSkewMs,
  });
}

/** What the page is told of the card. */
async function readCard() {
  const respond = vi.fn();
  await uiCardsHandlers["ui.cards.get"]({
    params: { uiId: UI_ID, sessionKey: SESSION },
    respond: respond as never,
    req: { type: "req", id: "get", method: "ui.cards.get" },
    client: PAGE as never,
    isWebchatConnect: () => true,
    context: createContext(),
  });
  const payload = respond.mock.calls[0]?.[1] as { card: (CardRecord & { answerWaits?: boolean }) | null } | undefined;
  return payload?.card ?? null;
}

async function queueCall(
  method: "chat.queue.enqueue" | "chat.queue.edit" | "chat.queue.remove" | "chat.queue.clear" | "chat.queue.resume",
  extra: Record<string, unknown>,
) {
  const params = { sessionKey: SESSION, ...extra };
  const respond = vi.fn();
  await chatQueueHandlers[method]({
    req: { id: `req-${method}`, type: "req", method, params },
    params: params as never,
    client: PAGE as never,
    isWebchatConnect: () => true,
    respond: respond as never,
    context: createContext(),
  });
  return respond.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
}

/** What a Stop does to the queue (`settleComposerQueueOnStop`). The reply it ends lets go of the chat a little later. */
function stopReply() {
  service.pauseComposerQueue({ sessionKey: SESSION, pauseReason: "user", revertUnread: true, unannounced: true });
  service.resumeComposerQueue({ sessionKey: SESSION, keepFailed: true });
}

/** What reached the agent, in order, by the key each was sent with. */
const arrived = () => run.dispatched.map((opts) => opts.clientMessageId);

/** The lines in the chat that say an answer did not arrive. */
function notices() {
  return (readTranscriptEntriesSync(run.transcriptPath) ?? []).flatMap((entry) => {
    const message = entry.message as
      | { content?: unknown; playerOneSystem?: { data?: Record<string, unknown> } }
      | undefined;
    return message?.playerOneSystem?.data?.source === "card-answer" ? [message] : [];
  });
}

async function expectAnsweredOnce(key: string) {
  await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("answered"), { timeout: 8000 });
  expect(run.dispatched.map((opts) => opts.clientMessageId)).toEqual([key]);
  expect(answerRows()).toHaveLength(1);
}

function startQueue() {
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: async (...args) => {
      const fails = failingTries > 0;
      if (fails) {
        failingTries -= 1;
        await setSendPolicy("deny");
      }
      try {
        return await runGatewaySubagentFromSessionInput(...args);
      } finally {
        if (fails) {
          await setSendPolicy(undefined);
        }
      }
    },
    isComposerSessionBusy: () => replyRuns,
    retryDelayMs: () => 1,
  });
  setGatewayComposerQueueService(service);
  service.start();
}

beforeEach(async () => {
  replyRuns = true;
  clockSkewMs = 0;
  failingTries = 0;
  run.dispatched = [];
  env = createA2aTestEnvironment("queued-card-press-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setFallbackGatewayContext({ ...createContext(), chatAbortControllers: new Map() });
  await recordExternalUserActivity({ sessionKey: SESSION, agentId: "main" });
  const { sessionId } = await ensureSessionInputTarget({ sessionKey: SESSION });
  const transcriptPath = locateSessionTranscript(SESSION);
  if (!transcriptPath) {
    throw new Error("the chat has no transcript");
  }
  run.transcriptPath = transcriptPath;
  if (!fs.existsSync(transcriptPath)) {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const header = {
      type: "session",
      version: CURRENT_SESSION_VERSION,
      id: sessionId,
      timestamp: new Date(0).toISOString(),
      cwd: env.directory,
    };
    fs.writeFileSync(transcriptPath, `${JSON.stringify(header)}\n`);
  }
  installCards();
  cards.store.create(card());
  startQueue();
});

afterEach(() => {
  clearGatewayComposerQueueService();
  service.stop();
  cards.dispose();
  closeOrchestrationDb();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("a card answered while its chat is busy", () => {
  it.each(WAYS)("reaches the agent once when the reply has ended, and answers the card (%s)", async (way) => {
    expect(await press(way, "press-1")).toMatchObject({ ok: true });
    await replyEnds();

    await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("answered"));
    expect(run.dispatched).toHaveLength(1);
    expect(run.dispatched[0]?.message).toContain(
      `Pick: confirm\nnote: yes please\n\n${buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: { note: "yes please" } })}`,
    );
    expect(run.dispatched[0]?.clientMessageId).toBe("press-1");
    expect(answerRows()).toHaveLength(1);
    expect(cards.store.get(UI_ID)).toMatchObject({
      answeredEntryId: answerRows()[0]?.id,
      data: { note: "yes please" },
    });
    expect(service.getComposerQueueSnapshot(SESSION)).toMatchObject({ paused: false, items: [] });
  });

  it.each(WAYS)("says that it waits, and takes no other answer while it does (%s)", async (way) => {
    await press(way, "press-1");
    expect(await readCard()).toMatchObject({ state: "pending", answerWaits: true });
    for (const [other, key] of [
      ["chat.queue.enqueue", "press-2"],
      ["agent", "press-3"],
    ] as const) {
      const second = await press(other, key, answer({ values: { note: "no, wait" } }));
      expect(second).toMatchObject({ ok: false, error: { details: { reason: "not_open", state: "pending" } } });
    }
    // The page sends the same answer once more, after a lost connection.
    expect((await press(way, "press-1")).ok).toBe(false);
    await replyEnds();
    await expectAnsweredOnce("press-1");
    expect(await readCard()).not.toHaveProperty("answerWaits");
  });

  it("keeps its card through a reply longer than two minutes", async () => {
    clockSkewMs = -5 * 60_000;
    await press("chat.queue.enqueue", "press-1");
    clockSkewMs = 0;
    expect(await readCard()).toMatchObject({ state: "pending", answerWaits: true });
    expect((await press("chat.queue.enqueue", "press-2")).error?.details).toMatchObject({ reason: "not_open" });
    await replyEnds();
    await expectAnsweredOnce("press-1");
  });

  it("keeps its card, and arrives once, when the runtime restarts while it waits", async () => {
    await press("chat.queue.enqueue", "press-1");
    // The queue has looked at it and put it back: the reply still runs when the runtime stops.
    await service.drainNow();
    await service.waitForIdle();
    clearGatewayComposerQueueService();
    service.stop();
    cards.dispose();
    env.restart();
    installCards();
    startQueue();
    expect(await readCard()).toMatchObject({ state: "pending", answerWaits: true });
    await replyEnds();
    await expectAnsweredOnce("press-1");
  });

  it("keeps its card when a try fails, and arrives with the next", async () => {
    await press("chat.queue.enqueue", "press-1");
    failingTries = 1;
    await replyEnds();
    expect((await press("chat.queue.enqueue", "press-2")).ok).toBe(false);
    await expectAnsweredOnce("press-1");
    expect(notices()).toHaveLength(0);
  });

  it("goes first after a Stop, before what an agent sent, once the stopped reply has let go of the chat", async () => {
    await press("chat.queue.enqueue", "press-1");
    // The queue has looked at it and put it back for some seconds: the reply still runs.
    await service.drainNow();
    await service.waitForIdle();
    await queueCall("chat.queue.enqueue", { idempotencyKey: "after-1", kind: "message", text: "And then this" });
    void service.deliver({
      sessionKey: SESSION,
      idempotencyKey: "from-an-agent",
      input: {
        kind: "user",
        text: "A word from an agent",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:other" },
      },
      steerMode: "defer",
    });
    stopReply();
    for (let looks = 0; looks < 3; looks += 1) {
      await service.drainNow();
      await service.waitForIdle();
    }
    expect(arrived()).toEqual([]);
    expect(await readCard()).toMatchObject({ state: "pending", answerWaits: true });

    replyRuns = false;
    await vi.waitFor(() => expect(arrived()).toEqual(["press-1", "after-1", "from-an-agent"]), { timeout: 8000 });
    await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("answered"));
    expect(answerRows()).toHaveLength(1);
  });

  it.each([
    ["the row's x", () => queueCall("chat.queue.remove", { idempotencyKey: "press-1" })],
    ["Discard", () => queueCall("chat.queue.clear", {})],
  ])(
    "can be taken back with %s after a Stop, while the stopped reply still holds the chat",
    async (_name, takeBack) => {
      await press("chat.queue.enqueue", "press-1");
      await service.drainNow();
      await service.waitForIdle();
      stopReply();
      await service.drainNow();
      await service.waitForIdle();
      await takeBack();
      expect(await readCard()).toMatchObject({ state: "open" });
      await replyEnds();
      expect(arrived()).toEqual([]);
    },
  );

  describe("and failing at every try", () => {
    beforeEach(async () => {
      await press("chat.queue.enqueue", "press-1");
      await queueCall("chat.queue.enqueue", { idempotencyKey: "after-1", kind: "message", text: "And then this" });
      failingTries = 3;
      await replyEnds();
      // It is held alone: what the person wrote after it goes on.
      await vi.waitFor(() => expect(arrived()).toEqual(["after-1"]), { timeout: 8000 });
      await service.waitForIdle();
      const queue = service.getComposerQueueSnapshot(SESSION);
      expect(queue.paused).toBe(false);
      expect(queue.items).toHaveLength(1);
      expect(queue.items[0]).toMatchObject({
        idempotencyKey: "press-1",
        state: "failed",
        editable: false,
        cancellable: true,
      });
      expect(cards.store.get(UI_ID)?.state).toBe("pending");
      expect((await press("chat.queue.enqueue", "press-2")).error?.details).toMatchObject({ reason: "not_open" });
    });

    it("arrives once with Try again", async () => {
      await queueCall("chat.queue.resume", {});
      await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("answered"), { timeout: 8000 });
      expect(arrived()).toEqual(["after-1", "press-1"]);
      expect(answerRows()).toHaveLength(1);
    });

    it.each([
      ["the row's x", () => queueCall("chat.queue.remove", { idempotencyKey: "press-1" })],
      ["Discard", () => queueCall("chat.queue.clear", {})],
    ])("opens its card with %s, and the next answer arrives", async (_name, takeBack) => {
      await takeBack();
      expect(await readCard()).toMatchObject({ state: "open" });
      expect((await press("chat.queue.enqueue", "press-3")).ok).toBe(true);
      await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("answered"), { timeout: 8000 });
      expect(arrived()).toEqual(["after-1", "press-3"]);
      expect(answerRows()).toHaveLength(1);
    });
  });

  describe("and refused in the end", () => {
    const changes: Array<[string, () => unknown, string, string]> = [
      [
        "changed",
        () => cards.store.transition(UI_ID, "pending", "pending", { expectRevision: 1, revision: 2 }),
        "open",
        "The agent didn't get your answer to “Pick”: the card was changed while your answer was waiting. Check the card and answer again.",
      ],
      [
        "closed",
        () => cards.store.transition(UI_ID, "pending", "closed", { expectRevision: 1, revision: 2 }),
        "closed",
        "The agent didn't get your answer to “Pick”: the card was closed while your answer was waiting. If it still matters, write it in a message.",
      ],
      [
        "answered elsewhere",
        () => cards.store.transition(UI_ID, "pending", "answered", { pressKey: "press-other", pendingSince: null }),
        "answered",
        "The agent didn't get your answer to “Pick”: the card had been answered already. If your answer was different, write it in a message.",
      ],
      [
        "gone",
        () => cards.store.deleteBySession(SESSION),
        "gone",
        "The agent didn't get your answer to a card: the card is no longer in this chat. Write your answer in a message.",
      ],
    ];
    it.each(changes)("because the card was %s: the person reads why, and the next message goes on", async (...row) => {
      const [, change, state, words] = row;
      await press("chat.queue.enqueue", "press-1", answer({ values: { note: "first line\nsecond line" } }));
      await queueCall("chat.queue.enqueue", { idempotencyKey: "after-1", kind: "message", text: "And then this" });
      expect(change()).toBeTruthy();
      await replyEnds();

      await vi.waitFor(() => expect(run.dispatched).toHaveLength(1), { timeout: 8000 });
      expect(run.dispatched[0]?.message).toContain("And then this");
      expect(answerRows()).toHaveLength(0);
      expect(cards.store.get(UI_ID)?.state ?? "gone").toBe(state);
      expect(service.getComposerQueueSnapshot(SESSION)).toMatchObject({ paused: false, items: [] });

      const [notice, ...more] = notices();
      expect(more).toHaveLength(0);
      expect(JSON.stringify(notice?.content)).toContain(words);
      // The person has their words back, whole; the agent, which must not act on them, never reads them.
      expect(notice?.playerOneSystem?.data?.answer).toContain("first line\nsecond line");
      const read = finalizeSystemMessagesForModel(prepareSystemMessagesForModel([notice as never]));
      expect(JSON.stringify(read)).toContain("didn't get your answer");
      expect(JSON.stringify(read)).not.toContain("second line");
    });
  });

  describe("and taken back by the person", () => {
    const ways: Array<[string, () => unknown]> = [
      ["the row's x", () => queueCall("chat.queue.remove", { idempotencyKey: "press-1" })],
      ["Discard", () => queueCall("chat.queue.clear", {})],
      [
        "a halt",
        () => dropQueuedSessionInputsForSession(getPlayerOneDb(), SESSION, { queuedBefore: Date.now() + 60_000 }),
      ],
    ];
    it.each(ways)("with %s: the card opens at once and can be answered again", async (_name, takeBack) => {
      await press("chat.queue.enqueue", "press-1");
      // The queue has looked at it and put it back: the reply still runs.
      await service.drainNow();
      await service.waitForIdle();
      await takeBack();
      expect(await readCard()).toMatchObject({ state: "open" });
      expect(await readCard()).not.toHaveProperty("answerWaits");
      expect((await press("chat.queue.enqueue", "press-2")).ok).toBe(true);
      await replyEnds();
      await expectAnsweredOnce("press-2");
    });

    it.each(WAYS)("an answer given afterwards, with nothing running, arrives from a paused queue (%s)", async (way) => {
      await press("chat.queue.enqueue", "press-1");
      service.pauseComposerQueue({ sessionKey: SESSION, pauseReason: "error" });
      await service.waitForIdle();
      await queueCall("chat.queue.clear", {});
      expect(service.getComposerQueueSnapshot(SESSION)).toMatchObject({ paused: true, items: [] });
      replyRuns = false;
      expect((await press(way, "press-2")).ok).toBe(true);
      await expectAnsweredOnce("press-2");
    });
  });

  it("is never rewritten: an edit of its row is refused", async () => {
    await press("chat.queue.enqueue", "press-1");
    const edited = await queueCall("chat.queue.edit", { idempotencyKey: "press-1", text: "Pick: something else" });
    expect(edited).toMatchObject({ ok: false, reason: "card_answer" });
    expect(service.getComposerQueueSnapshot(SESSION).items[0]).toMatchObject({ editable: false, cancellable: true });
    await replyEnds();
    await expectAnsweredOnce("press-1");
    expect(run.dispatched[0]?.message).not.toContain("something else");
  });

  it("is refused at once from a connection that is not the operator's chat, with nothing queued", async () => {
    const backend = {
      connect: {
        role: "operator",
        scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
        client: { id: "gateway-client", mode: "backend" },
      },
    };
    const refused = await press("chat.queue.enqueue", "press-1", answer(), backend);
    expect(refused).toMatchObject({ ok: false, error: { details: { reason: "not_operator" } } });
    expect(service.getComposerQueueSnapshot(SESSION).items).toEqual([]);
    expect(cards.store.get(UI_ID)?.state).toBe("open");
  });

  it("does not pass from a row the card's door never accepted", async () => {
    createSessionInputQueueStore(getPlayerOneDb()).enqueueComposerMessage({
      delivery: {
        sessionKey: SESSION,
        idempotencyKey: "press-1",
        input: { kind: "user", text: "Pick: confirm", uiResponse: answer() },
      },
      steerMode: "defer",
    });
    await replyEnds();
    await vi.waitFor(() => expect(service.getComposerQueueSnapshot(SESSION).items[0]?.state).toBe("failed"), {
      timeout: 8000,
    });
    expect(run.dispatched).toHaveLength(0);
    expect(cards.store.get(UI_ID)?.state).toBe("open");
  });

  it("closes the card on a dismiss, and runs a repeatable action, when they are sent on and not before", async () => {
    await press("chat.queue.enqueue", "press-1", answer({ action: "load_more", values: {} }));
    await press("chat.queue.enqueue", "press-2", answer({ action: "dismiss", values: {} }));
    expect(cards.store.get(UI_ID)?.state).toBe("open");
    await replyEnds();
    await vi.waitFor(() => expect(cards.store.get(UI_ID)?.state).toBe("closed"), { timeout: 8000 });
    expect(run.dispatched.map((opts) => opts.clientMessageId)).toEqual(["press-1", "press-2"]);
  });
});
