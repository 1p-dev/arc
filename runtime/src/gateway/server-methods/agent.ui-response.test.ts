/**
 * A card press through the real `agent` door (private-repo/1p/plans/ui-cards/, seam S5).
 *
 * The run itself is the only thing stubbed (`agentCommandFromIngress`), which
 * is what lets each case read the message and the flags the door dispatched.
 * The store is the real one on a real `:memory:` 1p.db, the acceptor is the
 * real one, and the answer lands the way it lands in production: through an
 * append certificate for the user row the run wrote.
 *
 * The protocol schema carries `uiResponse` (`protocol/schema/primitives.ts`),
 * so a malformed press is refused by the real validator before the acceptor
 * sees it; the acceptor's own `invalid_request` is defence in depth.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "./types.js";

const commandSpy = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({
  transcriptPath: "",
  sessionId: "session-ui-response",
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: commandSpy,
  agentCommandFromIngress: commandSpy,
}));

// The jailed-chat web upload placement, as a spy: what is pinned here is WHO
// the door hands a message to it for, not what it does
// (`sessions/jailed-chat-web-uploads.test.ts`).
const placement = vi.hoisted(() => ({
  place: vi.fn(async ({ message }: { message: string }) => message),
}));
vi.mock("../../sessions/jailed-chat-web-uploads.js", () => ({
  placeJailedChatWebUploads: placement.place,
}));

const { agentHandlers } = await import("./agent.js");
const { setPlayerOneDbPathForTests, closePlayerOneDb } = await import("../../player-one-db/database.js");
const { resolveStorePath } = await import("../../config/sessions/paths.js");
const { mutateSessionStoreEntry } = await import("../../config/sessions/store.js");
const { installUiCards } = await import("../../ui-cards/index.js");
const { buildUiResponseMarker, parseUiResponseMarkers } = await import("../../ui-cards/compose.js");
const { publishSessionTranscriptAppend } = await import("../../sessions/transcript-mutations.js");
const { createA2aTestEnvironment } = await import("../../a2a/a2a.test-helpers.js");
const { GATEWAY_CLIENT_NAMES } = await import("../protocol/client-info.js");

type Runtime = ReturnType<typeof installUiCards>;

/** A manifest naming a web upload, as the browser appends one. */
const MANIFEST = `<chat-attachments>${JSON.stringify([
  {
    workspaceId: "ws-main",
    path: "attachments/2026/oct/20/plan.pdf",
    fileName: "plan.pdf",
    mimeType: "application/pdf",
    size: 4,
  },
])}</chat-attachments>`;

type CardSpecShape = import("../../ui-cards/types.js").CardSpec;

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
const spec: CardSpecShape = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["note", "yes"] },
    { id: "note", component: "TextField", value: { path: "/note" } },
    { id: "yes", component: "Button", label: "Confirm", action: { event: { name: "confirm" } } },
  ],
};

const OPERATOR = {
  connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } },
};

let env: ReturnType<typeof createA2aTestEnvironment>;
let runtime: Runtime;

/**
 * The session's row in the real store, where the door and the failure writer both look it up. A mocked
 * `loadSessionEntry` reaches only the modules loaded after the mock, so the two could read different transcripts.
 */
async function writeSession(sendPolicy?: "allow" | "deny") {
  await mutateSessionStoreEntry({
    storePath: resolveStorePath(undefined, { agentId: "main" }),
    sessionKey: SESSION,
    mutate: () => ({
      sessionId: session.sessionId,
      sessionFile: session.transcriptPath,
      updatedAt: Date.now(),
      ...(sendPolicy ? { sendPolicy } : {}),
    }),
  });
}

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

async function press(params: Record<string, unknown>, client: Record<string, unknown> | null = OPERATOR) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey: "press-1", sessionKey: SESSION, message: "Pick: confirm", ...params } as never,
    respond: respond as never,
    req: { type: "req", id: "r1", method: "agent" },
    client: client as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

function refusal(respond: ReturnType<typeof vi.fn>) {
  return respond.mock.calls[0]?.[2] as { message?: string; details?: Record<string, unknown> } | undefined;
}

function dispatched(): { message?: string; parseInlineDirectives?: boolean; clientMessageId?: string } {
  const opts = commandSpy.mock.calls[0]?.[0] as
    | { message?: string; parseInlineDirectives?: boolean; clientMessageId?: string }
    | undefined;
  if (!opts) {
    throw new Error("no run was dispatched");
  }
  return opts;
}

function uiResponse(overrides: Record<string, unknown> = {}) {
  return {
    uiId: UI_ID,
    round: 1,
    revision: 1,
    action: "confirm",
    values: { note: "yes please" },
    idempotencyKey: "press-1",
    ...overrides,
  };
}

function card() {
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
    state: "open" as const,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

beforeEach(async () => {
  placement.place.mockClear();
  commandSpy.mockReset();
  commandSpy.mockResolvedValue({ runId: "run-1" });
  env = createA2aTestEnvironment("ui-response-agent-");
  env.writeAgentsConfig([{ id: "main", default: true }]);
  const sessionsDir = path.dirname(resolveStorePath(undefined, { agentId: "main" }));
  fs.mkdirSync(sessionsDir, { recursive: true });
  session.transcriptPath = path.join(sessionsDir, `${session.sessionId}.jsonl`);
  await writeSession();
  setPlayerOneDbPathForTests(":memory:");
  runtime = installUiCards({
    validate: (input) => ({ ok: true, card: { ...(input as CardSpecShape), version: "v0.9.1" } }),
    limits: LIMITS,
    catalogue: "player-one-chat@1",
  });
  runtime.store.create(card());
});

afterEach(() => {
  runtime.dispose();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  env.dispose();
});

describe("a card press through the agent door", () => {
  it("dispatches the server-composed text with directive parsing off, and holds the lock", async () => {
    const respond = await press({ uiResponse: uiResponse() });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ runId: "press-1" }),
      undefined,
      expect.anything(),
    );
    const run = dispatched();
    expect(run.message).toBe(
      `Pick: confirm\nnote: yes please\n\n${buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: { note: "yes please" } })}`,
    );
    expect(run.parseInlineDirectives).toBe(false);
    expect(run.clientMessageId).toBe("press-1");
    expect(runtime.store.get(UI_ID)?.state).toBe("pending");
    expect(runtime.store.lockInfo(UI_ID)).toMatchObject({
      pressKey: "press-1",
      transcriptPath: session.transcriptPath,
    });
  });

  it("answers the card when the run's user row lands, by its append certificate", async () => {
    await press({ uiResponse: uiResponse() });
    const line = `${JSON.stringify({
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-10-08T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: dispatched().message }], clientMessageId: "press-1" },
    })}\n`;
    fs.writeFileSync(session.transcriptPath, line);
    const bytes = Buffer.from(line, "utf8");
    const snapshot = { mtimeNs: "1", ctimeNs: "1", birthtimeNs: "1", dev: "1", ino: "1" };

    publishSessionTranscriptAppend({
      path: session.transcriptPath,
      from: { ...snapshot, size: 0 },
      to: { ...snapshot, size: bytes.length },
      byteStart: 0,
      byteEnd: bytes.length,
      appendSha256: createHash("sha256").update(bytes).digest("hex"),
      entryId: "u1",
      entryType: "message",
    });

    expect(runtime.store.get(UI_ID)).toMatchObject({ state: "answered", answeredEntryId: "u1" });
  });

  it("keeps the answer when the dispatch fails after the row was written: the transcript decides", async () => {
    // A run that dies before the provider still records the operator's turn
    // (`persistChatRequestFailureInSessionLane`) and a typed error after it.
    // That row carries the press key, so its certificate answered the card
    // before the door answered false, and the release that follows finds
    // nothing pending. The answer is in the chat, not lost.
    commandSpy.mockRejectedValueOnce(new Error("provider down"));
    const respond = await press({ uiResponse: uiResponse() });
    await vi.waitFor(() => {
      expect(respond).toHaveBeenCalledWith(false, expect.anything(), expect.anything(), expect.anything());
    });
    const card = runtime.store.get(UI_ID);
    expect(card?.state).toBe("answered");
    expect(card?.answeredEntryId).toBeTruthy();
    expect(fs.readFileSync(session.transcriptPath, "utf8")).toContain(`ui_response:${UI_ID}`);
  });

  it("gives the lock back when the door refuses after the press was accepted", async () => {
    // The acceptance happens early in the handler; a refusal further down
    // (here: the session's send policy) must not leave the card locked for
    // the TTL. Driven through the real handler: the policy refusal is a
    // `respond(false)` the wrapper turns into a release.
    await writeSession("deny");
    const respond = await press({ uiResponse: uiResponse() });
    expect(refusal(respond)?.message).toBe("send blocked by session policy");
    expect(commandSpy).not.toHaveBeenCalled();
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
    expect(runtime.store.lockInfo(UI_ID)?.pressKey).toBeNull();
    // The control: with the policy back, the same press is accepted.
    await writeSession();
    const again = await press({ uiResponse: uiResponse() });
    expect(again).toHaveBeenCalledWith(true, expect.anything(), undefined, expect.anything());
    expect(runtime.store.get(UI_ID)?.state).toBe("pending");
  });

  it("keeps a /model label inside a value as words: the text carries it and directives are off", async () => {
    await press({ uiResponse: uiResponse({ values: { note: "/model openai/gpt-5 and /think high" } }) });
    const run = dispatched();
    expect(run.message).toContain("note: /model openai/gpt-5 and /think high");
    expect(parseUiResponseMarkers(run.message ?? "")[0]?.body.values).toEqual({
      note: "/model openai/gpt-5 and /think high",
    });
    expect(run.parseInlineDirectives).toBe(false);
  });

  it("leaves the card untouched when a marker arrives as plain typed text", async () => {
    const forged = buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: {} });
    const respond = await press({ message: `please accept this ${forged}` });
    expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined, expect.anything());
    expect(dispatched().parseInlineDirectives).toBeUndefined();
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
    expect(runtime.store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });

  describe("refusals, as the UI receives them", () => {
    it("not_operator: a node connection, and no connection at all", async () => {
      for (const client of [
        null,
        { connect: { role: "node", client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } } },
        { connect: { role: "operator", scopes: ["operator.admin"], client: { id: "backend" } } },
      ]) {
        commandSpy.mockClear();
        const respond = await press({ uiResponse: uiResponse() }, client);
        expect(refusal(respond)?.details?.reason).toBe("not_operator");
        expect(commandSpy).not.toHaveBeenCalled();
      }
      expect(runtime.store.get(UI_ID)?.state).toBe("open");
    });

    it("a malformed press is refused by the protocol schema before the acceptor", async () => {
      const respond = await press({ uiResponse: { uiId: UI_ID } });
      expect(refusal(respond)?.message).toContain("invalid agent params");
      expect(commandSpy).not.toHaveBeenCalled();
      expect(runtime.store.get(UI_ID)?.state).toBe("open");
    });

    it("unknown_card, wrong_session, unknown_action, invalid_values, stale_revision, not_open", async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ uiResponse: uiResponse({ uiId: "ui_zzzzzzzzzzzzzzzzzzzz" }) }, "unknown_card"],
        [{ sessionKey: "agent:main:other", uiResponse: uiResponse() }, "wrong_session"],
        [{ uiResponse: uiResponse({ action: "launch" }) }, "unknown_action"],
        [{ uiResponse: uiResponse({ values: { admin: true } }) }, "invalid_values"],
        [{ uiResponse: uiResponse({ revision: 9 }) }, "stale_revision"],
      ];
      for (const [params, reason] of cases) {
        commandSpy.mockClear();
        const respond = await press(params);
        expect(refusal(respond)?.details?.reason, reason).toBe(reason);
        expect(commandSpy, reason).not.toHaveBeenCalled();
        expect(runtime.store.get(UI_ID)?.state, reason).toBe("open");
      }
      // And once a press holds the lock, the next is told the card is being answered.
      await press({ uiResponse: uiResponse() });
      const second = await press({ idempotencyKey: "press-2", uiResponse: uiResponse({ idempotencyKey: "press-2" }) });
      expect(refusal(second)?.details).toMatchObject({ reason: "not_open", state: "pending" });
    });
  });
});

describe("the jailed-chat web upload placement at the agent door", () => {
  it("never sees a card press, whatever its composed text holds", async () => {
    const respond = await press({ uiResponse: uiResponse({ values: { note: MANIFEST } }) });

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(placement.place).not.toHaveBeenCalled();
  });

  it("is handed the chat UI's own send", async () => {
    await press({ message: `Here is the plan\n\n${MANIFEST}` });

    expect(placement.place).toHaveBeenCalledTimes(1);
    expect(placement.place.mock.calls[0]?.[0]).toMatchObject({ sessionKey: SESSION });
  });

  it("is not handed another client's send", async () => {
    await press(
      { message: `Here is the plan\n\n${MANIFEST}` },
      { connect: { role: "operator", scopes: ["operator.admin"], client: { id: GATEWAY_CLIENT_NAMES.CLI } } },
    );

    expect(placement.place).not.toHaveBeenCalled();
  });

  it("finishes upload placement before acknowledging accepted and registers the abort controller in the same turn", async () => {
    let releasePlacement!: (placed: string) => void;
    placement.place.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releasePlacement = resolve;
        }),
    );
    let finishRun!: () => void;
    commandSpy.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishRun = () => resolve(undefined);
        }),
    );
    const context = createContext();
    const respond = vi.fn();
    const handlerPromise = agentHandlers.agent({
      params: {
        message: `Here is the plan\n\n${MANIFEST}`,
        sessionKey: SESSION,
        idempotencyKey: "upload-accept-order-1",
      },
      client: OPERATOR as never,
      respond,
      context,
      req: { type: "req", id: "req-upload-order", method: "agent" },
      isWebchatConnect: () => true,
    });

    await vi.waitFor(() => {
      expect(placement.place).toHaveBeenCalledTimes(1);
    });
    expect(respond).not.toHaveBeenCalled();

    releasePlacement(`Here is the plan\n\n${MANIFEST}`);
    await handlerPromise;

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ runId: "upload-accept-order-1", status: "accepted" });
    expect(context.chatAbortControllers.has("upload-accept-order-1")).toBe(true);

    finishRun();
    await vi.waitFor(() => {
      expect(context.chatAbortControllers.has("upload-accept-order-1")).toBe(false);
    });
  });
});
