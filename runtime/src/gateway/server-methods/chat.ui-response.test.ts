/**
 * A card press through the real `chat.send` door (private-repo/1p/plans/ui-cards/, seam
 * S5), the transport a mid-run press takes: the reply pipeline is stubbed
 * (`dispatchInboundMessage`), which is what lets each case read the context
 * the door built. The store and the acceptor are the real ones.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  sessionId: "session-ui-response-chat",
  transcriptPath: "",
  storePath: "",
  fail: null as null | "held" | "error",
  contexts: [] as MsgContext[],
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

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: state.storePath,
      entry: { sessionId: state.sessionId, sessionFile: state.transcriptPath },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      ctx: MsgContext;
      dispatcher: {
        sendFinalReply: (payload: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
      replyOptions?: { runId?: string; onAgentRunStart?: (runId: string) => void };
    }) => {
      state.contexts.push(params.ctx);
      if (state.fail === "held") {
        // The shape `isQueuedFollowupCancelledError` reads: the message is
        // held and resumable, no row was written.
        throw Object.assign(new Error("Queued follow-up paused"), {
          code: "queued_followup_cancelled",
          runId: params.replyOptions?.runId ?? "run-1",
          disposition: "paused",
        });
      }
      if (state.fail === "error") {
        throw new Error("provider down");
      }
      params.replyOptions?.onAgentRunStart?.(params.replyOptions.runId ?? "run-1");
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

const { chatHandlers } = await import("./chat.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { mutateSessionStoreEntry } = await import("../../config/sessions/store.js");
const { installUiCards } = await import("../../ui-cards/index.js");
const { buildUiResponseMarker } = await import("../../ui-cards/compose.js");
const { GATEWAY_CLIENT_NAMES } = await import("../protocol/client-info.js");

type CardSpecShape = import("../../ui-cards/types.js").CardSpec;

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";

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

let runtime: ReturnType<typeof installUiCards>;
let fixtureDir = "";

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function send(
  params: Record<string, unknown>,
  client: Record<string, unknown> | null = OPERATOR,
  options: { settles?: boolean } = {},
) {
  const context = createContext();
  const respond = vi.fn();
  const idempotencyKey = (params.idempotencyKey as string | undefined) ?? "press-1";
  await chatHandlers["chat.send"]({
    params: { sessionKey: SESSION, message: "Pick: confirm", idempotencyKey, ...params },
    respond: respond as never,
    req: { type: "req", id: idempotencyKey, method: "chat.send" },
    client: client as never,
    isWebchatConnect: () => false,
    context,
  });
  // A paused turn settles nothing in the dedupe map by design; its caller waits on the card instead.
  if (respond.mock.calls[0]?.[0] === true && options.settles !== false) {
    // A loaded battery runner can take longer than vi.waitFor's 1 s default to settle the turn.
    await vi.waitFor(
      () => {
        expect(context.dedupe.has(`chat:${idempotencyKey}`)).toBe(true);
      },
      { timeout: 10_000 },
    );
  }
  return respond;
}

function refusal(respond: ReturnType<typeof vi.fn>) {
  return respond.mock.calls[0]?.[2] as { message?: string; details?: Record<string, unknown> } | undefined;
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

beforeEach(async () => {
  placement.place.mockClear();
  state.fail = null;
  state.contexts = [];
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-ui-response-"));
  state.transcriptPath = path.join(fixtureDir, `${state.sessionId}.jsonl`);
  state.storePath = path.join(fixtureDir, "sessions.json");
  fs.writeFileSync(
    state.transcriptPath,
    `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: state.sessionId, timestamp: new Date(0).toISOString(), cwd: "/tmp" })}\n`,
  );
  // The failure writer re-reads the session store before it appends, so the
  // row the mocked lookup describes has to exist on disk as well.
  await mutateSessionStoreEntry({
    storePath: state.storePath,
    sessionKey: SESSION,
    mutate: () => ({ sessionId: state.sessionId, sessionFile: state.transcriptPath, updatedAt: 1 }),
  });
  setPlayerOneDbPathForTests(":memory:");
  runtime = installUiCards({
    validate: (input) => ({ ok: true, card: { ...(input as CardSpecShape), version: "v0.9.1" } }),
    limits: LIMITS,
    catalogue: "player-one-chat@1",
  });
  runtime.store.create({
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
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  });
});

afterEach(() => {
  runtime.dispose();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(fixtureDir, { recursive: true, force: true });
});

describe("a card press through chat.send", () => {
  it("runs the server-composed text as the operator with command authority off, and holds the lock", async () => {
    const respond = await send({ uiResponse: uiResponse() });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ runId: "press-1", status: "started" }),
      undefined,
      expect.anything(),
    );
    const ctx = state.contexts[0];
    const expected = `Pick: confirm\nnote: yes please\n\n${buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: { note: "yes please" } })}`;
    expect(ctx?.Body).toBe(expected);
    expect(ctx?.RawBody).toBe(expected);
    expect(ctx?.CommandAuthorized).toBe(false);
    expect(ctx?.ClientMessageId).toBe("press-1");
    expect(runtime.store.get(UI_ID)?.state).toBe("pending");
    expect(runtime.store.lockInfo(UI_ID)).toMatchObject({ pressKey: "press-1", transcriptPath: state.transcriptPath });
  });

  it("keeps command authority on for typed text, and a typed marker flips nothing", async () => {
    const forged = buildUiResponseMarker(UI_ID, { action: "confirm", round: 1, revision: 1, values: {} });
    await send({ message: `accept this ${forged}` });
    expect(state.contexts[0]?.CommandAuthorized).toBe(true);
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
  });

  it("gives the lock back when the turn is held after the acknowledgement and no row was written", async () => {
    state.fail = "held";
    const respond = await send({ uiResponse: uiResponse() }, OPERATOR, { settles: false });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ status: "started" }),
      undefined,
      expect.anything(),
    );
    await vi.waitFor(() => {
      expect(runtime.store.get(UI_ID)?.state).toBe("open");
    });
    expect(runtime.store.lockInfo(UI_ID)?.pressKey).toBeNull();
  });

  it("keeps the answer when the turn fails after the acknowledgement and the row was written", async () => {
    // The failure path records the operator's turn and a typed error after it.
    // The row carries the press key, so its certificate answers the card; the
    // release that follows finds nothing pending. The answer is in the chat.
    state.fail = "error";
    await send({ uiResponse: uiResponse() });
    await vi.waitFor(() => {
      expect(runtime.store.get(UI_ID)?.state).toBe("answered");
    });
    expect(runtime.store.get(UI_ID)?.answeredEntryId).toBeTruthy();
    expect(fs.readFileSync(state.transcriptPath, "utf8")).toContain(`ui_response:${UI_ID}`);
  });

  it("refuses before the acknowledgement, with the reason, and touches nothing", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ uiResponse: uiResponse({ action: "launch" }) }, "unknown_action"],
      [{ uiResponse: uiResponse({ revision: 3 }) }, "stale_revision"],
      [{ sessionKey: "agent:main:other", uiResponse: uiResponse() }, "wrong_session"],
    ];
    for (const [params, reason] of cases) {
      const respond = await send(params);
      expect(respond.mock.calls[0]?.[0], reason).toBe(false);
      expect(refusal(respond)?.details?.reason, reason).toBe(reason);
    }
    const node = await send(
      { uiResponse: uiResponse() },
      { connect: { role: "node", client: { id: GATEWAY_CLIENT_NAMES.WEBCHAT_UI } } },
    );
    expect(refusal(node)?.details?.reason).toBe("not_operator");
    expect(state.contexts).toEqual([]);
    expect(runtime.store.get(UI_ID)?.state).toBe("open");
  });
});

describe("the jailed-chat web upload placement at the chat.send door", () => {
  it("never sees a card press, whatever its composed text holds", async () => {
    const respond = await send({ uiResponse: uiResponse({ values: { note: MANIFEST } }) });

    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(placement.place).not.toHaveBeenCalled();
  });

  it("is handed the chat UI's own send", async () => {
    await send({ message: `Here is the plan\n\n${MANIFEST}`, idempotencyKey: "send-1" });

    expect(placement.place).toHaveBeenCalledTimes(1);
  });
});
