import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  sessionId: "session-command-turn",
  transcriptPath: "",
}));

// Spread the real store and override only the call this suite observes.
// A bare-object factory blanked the whole module, and `trash/chat-trash.ts`
// binds `getChatCatalogDb` at module scope (`const getDb = getChatCatalogDb`),
// so the import threw at collection the moment chunk 09's move gave the chat
// handlers that dependency. The real `getChatCatalogDb` returns `getPlayerOneDb()`,
// which `beforeEach` already points at `:memory:`, so nothing else is needed.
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
      storePath: path.join(path.dirname(state.transcriptPath), "sessions.json"),
      entry: {
        sessionId: state.sessionId,
        sessionFile: state.transcriptPath,
      },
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
    }) => {
      params.dispatcher.sendFinalReply({ text: "status ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

const { chatHandlers } = await import("./chat.js");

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

async function sendStatus(
  idempotencyKey: string,
  sessionKey: string,
  options?: { expectDuplicate?: boolean },
): Promise<void> {
  const context = createContext();
  const respond = vi.fn();
  await chatHandlers["chat.send"]({
    params: {
      sessionKey,
      message: "/status",
      idempotencyKey,
    },
    respond: respond as never,
    req: { type: "req", id: idempotencyKey, method: "chat.send" },
    client: null,
    isWebchatConnect: () => false,
    context,
  });
  if (options?.expectDuplicate) {
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        details: { reason: "duplicate_message_id" },
      }),
    );
    return;
  }
  await vi.waitFor(() => {
    expect(context.dedupe.has(`chat:${idempotencyKey}`)).toBe(true);
  });
}

function readRawCommandMessages(): Array<Record<string, unknown>> {
  return fs
    .readFileSync(state.transcriptPath, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; message?: Record<string, unknown> })
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message ?? {})
    .filter((message) => message.role === "user" && message.content === "/status");
}

describe("chat.send command turn stamping", () => {
  let fixtureDir = "";

  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-command-turn-"));
    state.transcriptPath = path.join(fixtureDir, "session.jsonl");
    fs.writeFileSync(
      state.transcriptPath,
      `${JSON.stringify({
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: state.sessionId,
        timestamp: new Date(0).toISOString(),
        cwd: "/tmp",
      })}\n`,
      "utf-8",
    );
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
    if (fixtureDir) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = "";
    }
  });

  it("stamps /status once without advancing the turn for a retried client identity", async () => {
    const sessionKey = "agent:main:command-turn-regression";

    await sendStatus("status-delivery-1", sessionKey);
    await sendStatus("status-delivery-1", sessionKey, { expectDuplicate: true });
    await sendStatus("status-delivery-2", sessionKey);

    const commandMessages = readRawCommandMessages();
    expect(commandMessages).toHaveLength(2);
    expect(
      commandMessages.map((message) => ({
        idempotencyKey: message.idempotencyKey,
        playerOneTurn: message.playerOneTurn,
      })),
    ).toEqual([
      { idempotencyKey: "status-delivery-1", playerOneTurn: 1 },
      { idempotencyKey: "status-delivery-2", playerOneTurn: 2 },
    ]);
  });
});
