/**
 * Cards on Telegram, end to end through the gateway (private-repo/1p/plans/ui-cards/ slice
 * 6): the real `ui_show`, the real store and acceptor (`installUiCardsAtBoot`
 * over `:memory:` 1p.db), the real `crd` handler reached through the real
 * core interactive dispatch, the real gateway host's press connection and
 * parameters, and the real `agent` door. Stubbed: the model run (it appends
 * the user turn through the real session manager and guard, as the doors
 * lane's e2e does, so the row's certificate answers the card), and the
 * channel transport (sends and edits are recorded).
 *
 *   ui_show in a Telegram turn -> one message, title and body, Cancel and Confirm as `crd` buttons
 *   a press -> the agent door: composed text, stamp, press key, reply routed to the chat
 *           -> pending, then answered by the row; `ui.cards.changed` fires both moves
 *           -> the presser is told, the message is settled with the answer
 *   a second press -> told how the card ended, nothing dispatched
 *   an agent's update -> the message re-drawn at the new revision; the old button refused
 *   a presser who may not answer, a message the card was not sent to -> refused
 *   a web answer -> the Telegram message settled with the web's answer
 *   a value typed into the chat (`inbound_claim`, as Teams sends a press) -> answered the same way
 *   a peer who is not the operator -> answers as an external user
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";

const session = vi.hoisted(() => ({ storePath: "", transcriptPath: "", sessionId: "session-e2e-card-channels" }));
const run = vi.hoisted(() => ({ dispatched: [] as Array<Record<string, unknown>> }));

vi.mock("../../gateway/session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../gateway/session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: session.storePath,
      entry: { sessionId: session.sessionId, sessionFile: session.transcriptPath },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../commands/agent.js", async () => {
  const { installSessionTranscriptSeqTracker } = await import("../../sessions/transcript-seq.js");
  const { guardSessionManager } = await import("../../agents/session-tool-result-guard-wrapper.js");
  const persistTurn = async (opts: Record<string, unknown>) => {
    run.dispatched.push(opts);
    const manager = SessionManager.open(session.transcriptPath);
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
    return { runId: "run-e2e" };
  };
  return { agentCommand: persistTurn, agentCommandFromIngress: persistTurn };
});

const { agentHandlers } = await import("../../gateway/server-methods/agent.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { installUiCardsAtBoot } = await import("../boot.js");
type UiCardsRuntime = import("../index.js").UiCardsRuntime;
const { buildUiResponseMarker } = await import("../compose.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { GATEWAY_CLIENT_IDS, GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } =
  await import("../../gateway/protocol/client-info.js");
const { configureCardChannelHost } = await import("./channels.js");
const { createCardChannelGatewayHost } = await import("../../gateway/server/ui-cards-channels.js");
const { claimCardChoiceInbound, registerCardChoiceHandlers } = await import("./press-entry.js");
const { clearCoreInteractiveHandlersForTests, dispatchPluginInteractiveHandler } =
  await import("../../plugins/interactive.js");
const { onUiCardsChanged } = await import("../events.js");
const { recipeShowArgs } = await import("../recipes/recipes.test-helpers.js");

/** The yes-or-no recipe as an agent adapts it for a channel: its own title and line, no preview field, its own labels. */
function confirmCard(title: string, summary?: string, labels: { cancel?: string; confirm?: string } = {}) {
  const base = recipeShowArgs("yes-or-no");
  const components = (base.components as Array<Record<string, unknown>>)
    .filter((component) => component.id !== "message")
    .map((component) =>
      component.id === "root"
        ? { ...component, children: ["actions"] }
        : component.id === "cancel"
          ? { ...component, label: labels.cancel ?? "Cancel" }
          : component.id === "confirm"
            ? { ...component, label: labels.confirm ?? "Confirm" }
            : component,
    );
  return { title, ...(summary ? { summary } : {}), components, finalActions: base.finalActions };
}

/** The one-tap recipe as an agent adapts it: its own title and options. */
function questionCard(title: string, options: Array<{ value: string; title: string }>) {
  const base = recipeShowArgs("one-tap");
  const components = (base.components as Array<Record<string, unknown>>).map((component) =>
    component.component === "ChoiceCards" ? { ...component, options } : component,
  );
  return { title, components, finalActions: base.finalActions };
}

const SESSION = "agent:main:main";
/** The operator's Telegram id, which is also their direct chat's id. */
const OPERATOR_ID = "5550001";
const CHAT = OPERATOR_ID;
const WEB_OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};

type Sent = { channel: string; to: string; accountId?: string; threadId?: string; text: string; interactive?: unknown };
type Edit = {
  channel: string;
  accountId?: string;
  conversationId: string;
  messageId: string;
  text: string;
  interactive?: unknown;
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let runtime: UiCardsRuntime;
let fixtureDir = "";
let transport: { sent: Sent[]; edits: Edit[]; nextMessageId: number };
let moves: Array<{ uiId: string; state: string; revision: number }>;
let stopMoves: () => void;
let callbackSeq = 0;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

/** Runs the real `agent` handler on the connection the host built, as the gateway's request dispatch does. */
async function dispatchToAgentDoor(method: string, params: Record<string, unknown>, client: unknown) {
  expect(method).toBe("agent");
  const respond = vi.fn();
  await agentHandlers.agent({
    params: params as never,
    respond: respond as never,
    req: { type: "req", id: String(params.idempotencyKey), method },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  await vi.waitFor(() => {
    expect(respond).toHaveBeenCalled();
  });
  const [ok, , error] = respond.mock.calls[0] as [
    boolean,
    unknown,
    { message?: string; details?: unknown } | undefined,
  ];
  return { ok, ...(error ? { error } : {}) };
}

function installHost(): void {
  const real = createCardChannelGatewayHost({
    getConfig: () => ({}) as never,
    channelHasButtons: () => true,
    dispatch: dispatchToAgentDoor,
    warn: () => {},
  });
  configureCardChannelHost({
    ...real,
    textLimit: () => 4000,
    deliver: async (params) => {
      transport.sent.push(params);
      return [{ conversationId: params.to.replace(/^telegram:/, ""), messageId: String(transport.nextMessageId++) }];
    },
    editMessage: async (params) => {
      transport.edits.push(params);
      return true;
    },
    isOperatorSender: ({ senderId }) => senderId === OPERATOR_ID,
    webLink: () => "https://player-one.example/chat/agent/main/main",
  });
}

type ShowContext = { requesterSenderId?: string; messageTo?: string; groupId?: string };

async function showOnTelegram(args: Record<string, unknown>, ctx: ShowContext = {}) {
  const uiShow = runtime.tools.uiShow({
    sessionKey: SESSION,
    agentId: "main",
    messageChannel: "telegram",
    messageTo: ctx.messageTo ?? `telegram:${CHAT}`,
    requesterSenderId: ctx.requesterSenderId ?? OPERATOR_ID,
    ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
  });
  const out = await uiShow.execute("call-show", args);
  const shown = JSON.parse(out.content[0]?.text ?? "{}") as { uiId: string; status: string; error?: string };
  expect(shown.error, JSON.stringify(shown)).toBeUndefined();
  await vi.waitFor(() => {
    expect(transport.sent.length).toBeGreaterThan(0);
  });
  return { uiId: shown.uiId, details: out.details, message: transport.sent.at(-1) as Sent };
}

function buttonsOf(sent: Sent | Edit | undefined): Array<{ label: string; value: string; style?: string }> {
  const interactive = sent?.interactive as
    | { blocks?: Array<{ buttons?: Array<{ label: string; value: string; style?: string }> }> }
    | undefined;
  return interactive?.blocks?.[0]?.buttons ?? [];
}

async function telegramPress(
  value: string,
  opts: { senderId?: string; messageId?: number; chatId?: string; isGroup?: boolean } = {},
) {
  callbackSeq += 1;
  const callbackId = `cb-${callbackSeq}`;
  const acknowledge = vi.fn(async (_params?: { text?: string }) => {});
  const chatId = opts.chatId ?? CHAT;
  const result = await dispatchPluginInteractiveHandler({
    channel: "telegram",
    data: value,
    callbackId,
    ctx: {
      accountId: "default",
      callbackId,
      conversationId: chatId,
      senderId: opts.senderId ?? OPERATOR_ID,
      isGroup: opts.isGroup ?? false,
      isForum: false,
      auth: { isAuthorizedSender: true },
      callbackMessage: { messageId: opts.messageId ?? 100, chatId, messageText: "card" },
    },
    respond: {
      reply: vi.fn(async () => {}),
      editMessage: vi.fn(async () => {}),
      editButtons: vi.fn(async () => {}),
      clearButtons: vi.fn(async () => {}),
      deleteMessage: vi.fn(async () => {}),
      acknowledge,
    },
  });
  return { result, callbackId, notices: () => acknowledge.mock.calls.map((call) => call[0]?.text) };
}

function card(uiId: string) {
  return runtime.store.get(uiId);
}

beforeEach(() => {
  run.dispatched = [];
  transport = { sent: [], edits: [], nextMessageId: 100 };
  env = createA2aTestEnvironment("ui-cards-channels-e2e-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-ui-cards-channels-"));
  session.storePath = path.join(fixtureDir, "sessions.json");
  session.transcriptPath = path.join(fixtureDir, `${session.sessionId}.jsonl`);
  fs.writeFileSync(
    session.transcriptPath,
    `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: session.sessionId, timestamp: new Date(0).toISOString(), cwd: fixtureDir })}\n`,
  );
  setPlayerOneDbPathForTests(":memory:");
  runtime = installUiCardsAtBoot();
  clearCoreInteractiveHandlersForTests();
  registerCardChoiceHandlers("ui-cards-test");
  installHost();
  moves = [];
  stopMoves = onUiCardsChanged((change) =>
    moves.push({ uiId: change.uiId, state: change.state, revision: change.revision }),
  );
});

afterEach(() => {
  stopMoves();
  configureCardChannelHost(null);
  clearCoreInteractiveHandlersForTests();
  runtime.dispose();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(fixtureDir, { recursive: true, force: true });
  env.dispose();
});

describe("a card shown in a Telegram turn", () => {
  it("goes to the chat as one message with its buttons, and a press there answers it through the agent door", async () => {
    const { uiId, details, message } = await showOnTelegram(confirmCard("Send the report?", "To the board, now."));

    // The projection: the head (title, then its line) as text, Cancel and Confirm as crd buttons, to the turn's chat.
    expect(message).toEqual({
      channel: "telegram",
      to: `telegram:${CHAT}`,
      text: "**Send the report?**\nTo the board, now.",
      interactive: {
        blocks: [
          {
            type: "buttons",
            buttons: [
              { label: "Cancel", value: `crd:${uiId}:1:0` },
              { label: "Confirm", value: `crd:${uiId}:1:1`, style: "primary" },
            ],
          },
        ],
      },
    });
    // Who may answer from the chat: the operator, and the direct chat's own peer. Kept beside the result for a rebuild.
    expect(card(uiId)?.allowedSenders).toEqual(["operator", `telegram:${OPERATOR_ID}`]);
    expect(details).toMatchObject({
      channel: { name: "telegram", allowedSenders: ["operator", `telegram:${OPERATOR_ID}`] },
    });

    // The press.
    const pressed = await telegramPress(`crd:${uiId}:1:1`);
    expect(pressed.result).toEqual({ matched: true, handled: true, duplicate: false });
    expect(run.dispatched).toHaveLength(1);
    const dispatched = run.dispatched[0];
    // The door's own text and marker, directive parsing off, the press key as the row's id, the stamp.
    expect(dispatched.message).toBe(
      `Send the report?: confirm\n\n${buildUiResponseMarker(uiId, { action: "confirm", round: 1, revision: 1, values: {} })}`,
    );
    expect(dispatched).toMatchObject({
      parseInlineDirectives: false,
      clientMessageId: `crd-telegram-${pressed.callbackId}`,
      uiResponse: { uiId, round: 1, revision: 1, action: "confirm" },
      // The reply goes back to the chat, as a turn on Telegram.
      deliver: true,
      channel: "telegram",
      to: `telegram:${CHAT}`,
      messageChannel: "telegram",
    });

    // The row landed and answered the card; the page's event saw both moves.
    await vi.waitFor(() => {
      expect(card(uiId)?.state).toBe("answered");
    });
    expect(moves.filter((move) => move.uiId === uiId).map((move) => move.state)).toEqual(["pending", "answered"]);

    // The presser is told, and the message is settled with the answer, buttons gone.
    expect(pressed.notices()).toEqual(["✅ Confirm"]);
    await vi.waitFor(() => {
      expect(transport.edits).toHaveLength(1);
    });
    expect(transport.edits[0]).toEqual({
      channel: "telegram",
      conversationId: CHAT,
      messageId: "100",
      text: "**Send the report?**\nTo the board, now.\n\n✅ Confirm",
    });

    // A second press is one answer too many: told how the card ended, nothing dispatched or edited.
    const again = await telegramPress(`crd:${uiId}:1:0`);
    expect(again.notices()).toEqual(["✅ Confirm"]);
    expect(run.dispatched).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transport.edits).toHaveLength(1);
  });

  it("re-draws the message when the agent updates the card, and refuses the button the presser saw before", async () => {
    const { uiId } = await showOnTelegram(
      questionCard("Which room?", [
        { value: "harbour", title: "Harbour view" },
        { value: "garden", title: "Garden room" },
      ]),
    );
    const update = runtime.tools.uiUpdate({ sessionKey: SESSION, agentId: "main", messageChannel: "telegram" });
    const updated = JSON.parse(
      (await update.execute("call-update", { uiId, patches: [{ op: "set", path: "/prompt", value: "Two nights." }] }))
        .content[0]?.text ?? "{}",
    );
    expect(updated).toMatchObject({ uiId, state: "open", revision: 2 });
    await vi.waitFor(() => {
      expect(transport.edits).toHaveLength(1);
    });
    // Edited in place: the same message, the new revision on every button.
    expect(transport.edits[0]?.messageId).toBe("100");
    expect(buttonsOf(transport.edits[0]).map((button) => button.value)).toEqual([`crd:${uiId}:2:0`, `crd:${uiId}:2:1`]);

    const stale = await telegramPress(`crd:${uiId}:1:0`);
    expect(stale.notices()).toEqual(["⌛"]);
    expect(run.dispatched).toHaveLength(0);
    expect(card(uiId)?.state).toBe("open");

    const current = await telegramPress(`crd:${uiId}:2:1`);
    expect(current.notices()).toEqual(["✅ Garden room"]);
    expect(run.dispatched).toHaveLength(1);
    expect((run.dispatched[0] as { message: string }).message).toBe(
      `Which room?: choose\nselection: garden\n\n${buildUiResponseMarker(uiId, { action: "choose", round: 1, revision: 2, values: { selection: ["garden"] } })}`,
    );
    await vi.waitFor(() => {
      expect(card(uiId)?.state).toBe("answered");
    });
    expect(card(uiId)?.data.selection).toEqual(["garden"]);
  });

  it("refuses a presser who may not answer, and a press on a message the card was not sent to", async () => {
    const { uiId } = await showOnTelegram(confirmCard("Go?"));

    const stranger = await telegramPress(`crd:${uiId}:1:1`, { senderId: "999" });
    expect(stranger.notices()).toEqual(["⛔"]);
    const elsewhere = await telegramPress(`crd:${uiId}:1:1`, { messageId: 555 });
    expect(elsewhere.notices()).toEqual(["⛔"]);
    const otherChat = await telegramPress(`crd:${uiId}:1:1`, { chatId: "-100777" });
    expect(otherChat.notices()).toEqual(["⛔"]);
    expect(run.dispatched).toHaveLength(0);
    expect(card(uiId)?.state).toBe("open");
    expect(moves.filter((move) => move.uiId === uiId)).toEqual([]);

    // Control: the operator's own press on the card's own message answers.
    const operator = await telegramPress(`crd:${uiId}:1:1`);
    expect(operator.notices()).toEqual(["✅ Confirm"]);
    expect(run.dispatched).toHaveLength(1);
  });

  it("lets only the operator answer in a group", async () => {
    const { uiId } = await showOnTelegram(confirmCard("Deploy?"), {
      requesterSenderId: "7770001",
      messageTo: "telegram:-100555",
      groupId: "-100555",
    });
    expect(card(uiId)?.allowedSenders).toEqual(["operator"]);
    const member = await telegramPress(`crd:${uiId}:1:1`, { senderId: "7770001", chatId: "-100555", isGroup: true });
    expect(member.notices()).toEqual(["⛔"]);
    expect(run.dispatched).toHaveLength(0);
    const operator = await telegramPress(`crd:${uiId}:1:1`, { chatId: "-100555", isGroup: true });
    expect(operator.notices()).toEqual(["✅ Confirm"]);
    expect(run.dispatched).toHaveLength(1);
  });

  it("is settled by an answer made in the web card, which wins", async () => {
    const { uiId } = await showOnTelegram(confirmCard("Send the report?", undefined, { cancel: "Not now" }));

    const respond = vi.fn();
    await agentHandlers.agent({
      params: {
        idempotencyKey: "web-press-1",
        sessionKey: SESSION,
        message: "typed text the server replaces",
        uiResponse: { uiId, round: 1, revision: 1, action: "cancel", values: {} },
      } as never,
      respond: respond as never,
      req: { type: "req", id: "web-press-1", method: "agent" },
      client: WEB_OPERATOR as never,
      isWebchatConnect: () => false,
      context: createContext(),
    });
    await vi.waitFor(() => {
      expect(card(uiId)?.state).toBe("answered");
    });
    await vi.waitFor(() => {
      expect(transport.edits).toHaveLength(1);
    });
    expect(transport.edits[0]).toEqual({
      channel: "telegram",
      conversationId: CHAT,
      messageId: "100",
      text: "**Send the report?**\n\n✅ Not now",
    });
    // The Telegram button pressed afterwards is told the web's answer.
    const late = await telegramPress(`crd:${uiId}:1:1`);
    expect(late.notices()).toEqual(["✅ Not now"]);
    expect(run.dispatched).toHaveLength(1);
  });

  it("answers a value that arrives as the chat's text, as a channel without a press handler sends it", async () => {
    const { uiId } = await showOnTelegram(confirmCard("Go?"));
    expect(
      await claimCardChoiceInbound({
        channel: "telegram",
        content: "just words",
        conversationId: CHAT,
        senderId: OPERATOR_ID,
        messageId: "in-0",
        isGroup: false,
      }),
    ).toBe(false);

    const claimed = await claimCardChoiceInbound({
      channel: "telegram",
      content: `crd:${uiId}:1:1`,
      conversationId: `telegram:${CHAT}`,
      senderId: OPERATOR_ID,
      messageId: "in-1",
      isGroup: false,
    });
    expect(claimed).toBe(true);
    expect(run.dispatched).toHaveLength(1);
    expect(run.dispatched[0]).toMatchObject({
      clientMessageId: "crd-telegram-in-1",
      uiResponse: { uiId, action: "confirm" },
    });
    // No press answer of its own on such a channel: the mark goes into the chat.
    expect(transport.sent.at(-1)).toMatchObject({ channel: "telegram", to: `telegram:${CHAT}`, text: "✅ Confirm" });
    await vi.waitFor(() => {
      expect(card(uiId)?.state).toBe("answered");
    });

    // A stranger's typed value is claimed and answers nothing.
    expect(
      await claimCardChoiceInbound({
        channel: "telegram",
        content: `crd:${uiId}:1:0`,
        conversationId: CHAT,
        senderId: "999",
        messageId: "in-2",
        isGroup: false,
      }),
    ).toBe(true);
    expect(run.dispatched).toHaveLength(1);
  });

  it("refuses a press on a backend connection unless the runtime marked it for that very card", async () => {
    const { uiId } = await showOnTelegram(confirmCard("Go?"));
    const backend = (internal?: unknown) => ({
      connect: {
        role: "operator",
        scopes: ["operator.write"],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: GATEWAY_CLIENT_MODES.BACKEND },
      },
      ...(internal ? { internal } : {}),
    });
    const forged = [
      backend(),
      backend({ uiCardChannelPress: { uiId: "ui_zzzzzzzzzzzzzzzzzzzz", channel: "telegram", senderId: OPERATOR_ID } }),
    ];
    for (const [index, client] of forged.entries()) {
      const result = await dispatchToAgentDoor(
        "agent",
        {
          sessionKey: SESSION,
          message: "x",
          idempotencyKey: `forged-${index}`,
          uiResponse: { uiId, round: 1, revision: 1, action: "confirm", values: {} },
        },
        client,
      );
      expect(result.ok).toBe(false);
      expect((result.error?.details as { reason?: string } | undefined)?.reason).toBe("not_operator");
    }
    expect(run.dispatched).toHaveLength(0);
    expect(card(uiId)?.state).toBe("open");
  });

  it("lets the direct chat's own peer answer, as who they are, never with the session's owner authority", async () => {
    const PEER = "7770001";
    const { uiId } = await showOnTelegram(confirmCard("Book it?"), {
      requesterSenderId: PEER,
      messageTo: `telegram:${PEER}`,
    });
    expect(card(uiId)?.allowedSenders).toEqual(["operator", `telegram:${PEER}`]);

    const pressed = await telegramPress(`crd:${uiId}:1:1`, { senderId: PEER, chatId: PEER });
    expect(pressed.notices()).toEqual(["✅ Confirm"]);
    expect(run.dispatched).toHaveLength(1);
    expect(run.dispatched[0]).toMatchObject({
      inputProvenance: { kind: "external_user", sourceChannel: "telegram" },
      senderIsOwner: false,
      to: `telegram:${PEER}`,
    });
  });
});
