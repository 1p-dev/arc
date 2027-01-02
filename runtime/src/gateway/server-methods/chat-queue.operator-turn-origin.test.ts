import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnOriginRun } from "../../agents/turn-origin.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { MessageOrigin } from "../../sessions/message-origin.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * The turn a queued composer message starts has the origin of whoever queued it.
 *
 * A message sent while a chat is busy goes through `chat.queue.enqueue`, and the queue runs it later on the runtime's
 * own client, where the sender's connection is gone. In a chat with no owner stamp (a helper's, which another agent
 * started) nothing then said the message was the operator's, and their own words ran as an API client's.
 *
 * End to end in-process: the real `chat.queue.enqueue`, the real queue and its store, the dispatch the gateway wires
 * (`runGatewaySubagentFromSessionInput`), the real `agent` method and session store. Only the run is doubled, and what
 * it was given is read as a run reads it (`readTurnOrigin`) and asked of the tool gate.
 */

const agentCommand = vi.hoisted(() => vi.fn());

vi.mock("../../commands/agent.js", () => ({ agentCommand, agentCommandFromIngress: agentCommand }));

const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { createGatewaySessionInputDeliveryService } = await import("../../agents/session-input/gateway.js");
const { createSessionInputQueueStore } = await import("../../agents/session-input/store.js");
const { checkOutsideTurnToolCall } = await import("../../agents/tools/policy/outside-turn-gate.js");
const { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } = await import("../../agents/turn-origin.js");
const { closeChatCatalogDbForTests, recordExternalUserActivity, setChatCatalogDbPathForTests } =
  await import("../../chat-catalog/store.js");
const { SessionStore } = await import("../../config/sessions.js");
const { closeSessionsDb, setSessionsDbPathForTests } = await import("../../config/sessions/sessions-db.js");
const { getPlayerOneDb } = await import("../../player-one-db/database.js");
const { closeOrchestrationDb } = await import("../../player-one-db/orchestration-store.js");
const { clearGatewayComposerQueueService, setGatewayComposerQueueService } =
  await import("../composer-queue-runtime.js");
const { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } = await import("../method-scopes.js");
const { runGatewaySubagentFromSessionInput, setFallbackGatewayContext } = await import("../server-plugins.js");
const { ensureSessionInputTarget } = await import("../session-input-target.js");
const { loadSessionEntry } = await import("../session-utils.js");
const { chatQueueHandlers } = await import("./chat-queue.js");

/** A helper another agent started: its row records the operator's origin and carries no owner stamp. */
const HELPER = "agent:research:subagent:queued-origin-helper";

let env: ReturnType<typeof createA2aTestEnvironment>;
let service: ReturnType<typeof createGatewaySessionInputDeliveryService> | undefined;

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
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** The dashboard's connection, admin-scoped at connect unless the case says otherwise. */
function browserClient(scopes = [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE], internal?: Record<string, unknown>) {
  return {
    connId: "conn-browser",
    connect: { role: "operator", scopes, client: { id: "player-one-control-ui", mode: "webchat" } },
    ...(internal ? { internal } : {}),
  };
}

async function patchHelper(patch: Partial<SessionEntry>): Promise<void> {
  const { storePath, entry } = loadSessionEntry(HELPER);
  if (!entry) {
    throw new Error("the helper has no row");
  }
  await SessionStore.upsert(storePath, HELPER, { ...entry, ...patch });
}

/** A plugin route's client as `plugins-http.ts` makes it: admin scope, the runtime's backend id, no `internal`. */
function backendClient() {
  return {
    connect: {
      role: "operator",
      scopes: [READ_SCOPE, WRITE_SCOPE, ADMIN_SCOPE],
      client: { id: "gateway-client", mode: "backend", version: "internal", platform: "node" },
    },
  };
}

async function call(method: "chat.queue.enqueue" | "chat.queue.edit", client: unknown, extra: Record<string, unknown>) {
  const params = { sessionKey: HELPER, idempotencyKey: "queued-1", ...extra };
  const respond = vi.fn();
  await chatQueueHandlers[method]({
    req: { id: "req-1", type: "req", method, params },
    params,
    client: client as never,
    isWebchatConnect: () => true,
    respond,
    context: createContext(),
  });
  expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0])).toBe(true);
}

/** Queues one message as `client`, edits it as `editor` if there is one, lets the queue run it, and reads its turn. */
async function queuedTurn(client: unknown, editor?: unknown) {
  await call("chat.queue.enqueue", client, { kind: "message", text: "resume" });
  if (editor) {
    await call("chat.queue.edit", editor, { text: "resume, then report" });
  }
  service?.start();
  await service?.drainNow();
  await service?.waitForIdle();
  expect(agentCommand).toHaveBeenCalledTimes(1);
  const run = agentCommand.mock.calls[0]?.[0] as TurnOriginRun;
  const turn = readTurnOrigin({ ...run, sessionKey: HELPER, trigger: "user" });
  const release = holdRunTurnOrigin("run-queued", turn, HELPER);
  const refused = ["exec", "sessions_list", "timer"].filter(
    (toolName) => !checkOutsideTurnToolCall({ toolName, runId: "run-queued", sessionKey: HELPER }).allowed,
  );
  release();
  return { run, turn, refused };
}

beforeEach(async () => {
  env = createA2aTestEnvironment("queued-turn-origin-");
  env.writeAgentsConfig([{ id: "main", default: true }, { id: "research" }]);
  setSessionsDbPathForTests(path.join(env.directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(env.directory, "catalog.db"));
  agentCommand.mockReset();
  agentCommand.mockResolvedValue({ payloads: [] });
  setFallbackGatewayContext(createContext());
  service = createGatewaySessionInputDeliveryService({
    store: createSessionInputQueueStore(getPlayerOneDb()),
    logger: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
    subagent: { waitForRun: vi.fn(async () => ({ status: "ok" as const })) },
    runFromStoredAuthority: runGatewaySubagentFromSessionInput,
  });
  setGatewayComposerQueueService(service);
  await recordExternalUserActivity({ sessionKey: HELPER, agentId: "research" });
  await ensureSessionInputTarget({ sessionKey: HELPER });
  await patchHelper({ messageOrigin: "operator" });
});

afterEach(() => {
  clearGatewayComposerQueueService();
  service?.stop();
  service = undefined;
  resetRunTurnOriginsForTest();
  closeOrchestrationDb();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  env.dispose();
});

describe("the turn a queued composer message starts", () => {
  it("is the operator's when the operator's own connection queued it, and keeps the helper's tools", async () => {
    const { run, turn, refused } = await queuedTurn(browserClient());
    expect(turn).toMatchObject({ origin: "operator", passedOn: false });
    expect(refused).toEqual([]);
    // Primary owner's queued message carries queued-owner authority for this turn without stamping the chat.
    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "queued-owner", primaryOperatorTurn: true });
    expect(loadSessionEntry(HELPER).entry?.ownerAuthority).toBeUndefined();
  });

  it("uses queued-owner authority when the primary owner's message waits on a chat with the owner stamp", async () => {
    await patchHelper({ ownerAuthority: true });
    const { run, turn } = await queuedTurn(browserClient());
    expect(turn.origin).toBe("operator");
    expect(run).toMatchObject({ senderIsOwner: true, ownerAuthoritySource: "queued-owner", primaryOperatorTurn: true });
  });

  it("keeps a write-only connection non-owner and stamped api even when the chat carries the owner stamp", async () => {
    await patchHelper({ ownerAuthority: true });
    const { run, turn, refused } = await queuedTurn(browserClient([READ_SCOPE, WRITE_SCOPE]));
    expect(turn.origin).toBe("api");
    expect(refused).toEqual(["exec", "sessions_list", "timer"]);
    expect(run).toMatchObject({ senderIsOwner: false, ownerAuthoritySource: "none" });
  });

  const outsideApp = { source: "workspace", name: "org-map", scopeProjectId: "p-1", credential: "cred-1" };
  const others: Array<[string, () => unknown]> = [
    ["a write-only connection", () => browserClient([READ_SCOPE, WRITE_SCOPE])],
    ["an app that does not act as the owner", () => browserClient(undefined, { app: outsideApp })],
    ["a connection the runtime marked", () => browserClient(undefined, { allowMessageOrigin: true })],
    ["a runtime backend client with admin scope", () => backendClient()],
  ];
  for (const [name, client] of others) {
    it(`stays an API client's when ${name} queued it`, async () => {
      const { run, turn, refused } = await queuedTurn(client());
      expect(turn.origin).toBe("api");
      expect(refused).toEqual(["exec", "sessions_list", "timer"]);
      expect(run.senderIsOwner).toBe(false);
    });
  }

  it("stays an API client's when a backend client rewrote the operator's message", async () => {
    const { turn } = await queuedTurn(browserClient(), backendClient());
    expect(turn.origin).toBe("api");
  });

  it("is the operator's when the operator rewrote a backend client's message", async () => {
    const { turn } = await queuedTurn(backendClient(), browserClient());
    expect(turn.origin).toBe("operator");
  });

  it.each<MessageOrigin>(["contact", "remote", "hook"])(
    "never widens a helper whose row records a %s started it",
    async (messageOrigin) => {
      await patchHelper({ messageOrigin });
      const { turn, refused } = await queuedTurn(browserClient());
      expect(turn.origin).toBe(messageOrigin);
      expect(refused).toEqual(["exec", "sessions_list", "timer"]);
    },
  );

  it("forwards harnessReplyNote from runGatewaySubagentFromSessionInput through the agent method to agentCommand", async () => {
    const note = '[Inbox Entry req-1]\nTitle: Approve invoice?\n\nThe attached file "plan.pdf" is no longer there.';
    await runGatewaySubagentFromSessionInput(
      {
        sessionKey: HELPER,
        message: "Please check this",
        deliver: false,
        idempotencyKey: "run-inbox-note-1",
        clientMessageId: "msg-inbox-note-1",
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      note,
    );
    expect(agentCommand).toHaveBeenCalledTimes(1);
    const firstOpts = agentCommand.mock.calls[0]?.[0] as { message?: string; harnessReplyNote?: string };
    expect(firstOpts.message).toBe("Please check this");
    expect(firstOpts.harnessReplyNote).toBe(note);

    // Without harnessReplyNote, agentCommand receives no note.
    await runGatewaySubagentFromSessionInput({
      sessionKey: HELPER,
      message: "Plain follow-up",
      deliver: false,
      idempotencyKey: "run-plain-1",
      clientMessageId: "msg-plain-1",
    });
    expect(agentCommand).toHaveBeenCalledTimes(2);
    const secondOpts = agentCommand.mock.calls[1]?.[0] as { message?: string; harnessReplyNote?: string };
    expect(secondOpts.harnessReplyNote).toBeUndefined();
  });
});
