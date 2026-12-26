import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../../test/helpers/models.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { GatewayRequestContext } from "./types.js";

const state = vi.hoisted(() => ({
  sessionId: "session-acp-reply",
  acp: undefined as Record<string, unknown> | undefined,
  transcriptPath: "",
  /** The turn's own writer wrote it (`dispatch-acp.ts`), and a failure's final followed its streamed answer. */
  writerWrote: false,
  /** The harness refused the message: Arc's sentence is the whole reply. */
  refused: false,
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
        ...(state.acp ? { acp: state.acp } : {}),
      },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      ctx: MsgContext;
      replyOptions?: { onAcpTurnWritten?: () => void };
      dispatcher: {
        sendFinalReply: (payload: { text: string; isHarnessRefusal?: true }) => boolean;
        sendBlockReply: (payload: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
    }) => {
      if (state.refused) {
        params.dispatcher.sendFinalReply({ text: "Codex was not started.", isHarnessRefusal: true });
        params.dispatcher.markComplete();
        await params.dispatcher.waitForIdle();
        return { ok: true };
      }
      // As an ACP harness's turn reaches the dispatcher (`dispatch-acp.ts`): its answer in blocks, no final.
      (params.dispatcher as unknown as { sendBlockReply: (payload: { text: string }) => boolean }).sendBlockReply({
        text: "pong",
      });
      if (state.writerWrote) {
        params.replyOptions?.onAcpTurnWritten?.();
        params.dispatcher.sendFinalReply({ text: "The harness's turn failed: adapter exited." });
      }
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

async function send(idempotencyKey: string, sessionKey: string): Promise<void> {
  const context = createContext();
  await chatHandlers["chat.send"]({
    params: {
      sessionKey,
      message: "Reply with the single word pong and nothing else.",
      idempotencyKey,
    },
    respond: vi.fn() as never,
    req: { type: "req", id: idempotencyKey, method: "chat.send" },
    client: null,
    isWebchatConnect: () => false,
    context,
  });
  await vi.waitFor(() => {
    expect(context.dedupe.has(`chat:${idempotencyKey}`)).toBe(true);
  });
}

function assistantTexts(): string[] {
  return fs
    .readFileSync(state.transcriptPath, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } })
    .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
    .map((entry) => JSON.stringify(entry.message?.content));
}

function assistantRows(): Array<{ provider?: string; model?: string }> {
  return fs
    .readFileSync(state.transcriptPath, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map(
      (line) => JSON.parse(line) as { type?: string; message?: { role?: string; provider?: string; model?: string } },
    )
    .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
    .map((entry) => ({ provider: entry.message?.provider, model: entry.message?.model }));
}

describe("chat.send to an ACP harness's chat", () => {
  let fixtureDir = "";

  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-acp-reply-"));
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
    state.acp = undefined;
    state.writerWrote = false;
    state.refused = false;
    if (fixtureDir) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = "";
    }
  });

  // instance.example.com, 21 Nov 2026: a harness answered "pong", and the chat's history held only the question.
  it("writes the harness's streamed answer into the transcript", async () => {
    state.acp = { backend: "arc", agent: "claude", mode: "persistent", state: "idle", lastActivityAt: 0 };
    await send("acp-reply-1", "agent:claude:acp:11111111-2222-3333-4444-555555555555");
    expect(assistantTexts().join("\n")).toContain("pong");
  });

  // instance.example.com, 21 Nov 2026: a harness reply's footer read "acp runtime", a placeholder, where its model belongs.
  it("names the model the harness ran the turn on, as the session records it, in the answer's row", async () => {
    // A row of Claude Code's provider that it knows by a name of its own, as its session records the model it runs.
    const provider = harnessDefinition("claude").provider;
    const named = realCatalogue.where(
      "a row Claude Code names",
      (row) => row.provider === provider && !!row.harnessNames?.claude,
    );
    state.acp = {
      backend: "arc",
      agent: "claude",
      mode: "persistent",
      state: "idle",
      lastActivityAt: 0,
      currentModel: named.row.harnessNames?.claude,
    };
    await send("acp-reply-3", "agent:claude:acp:11111111-2222-3333-4444-555555555555");
    expect(assistantRows()).toEqual([expect.objectContaining({ provider, model: named.id })]);
  });

  // Lane M's live check, 22 Nov 2026: the turn is now written by its own writer (`dispatch-acp.ts`), steps included.
  it("leaves a turn its writer wrote to it: neither its message nor its streamed answer again, only a final it did not stream", async () => {
    state.acp = { backend: "arc", agent: "claude", mode: "persistent", state: "idle", lastActivityAt: 0 };
    state.writerWrote = true;
    await send("acp-reply-4", "agent:claude:acp:11111111-2222-3333-4444-555555555555");
    const rows = fs
      .readFileSync(state.transcriptPath, "utf-8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
      .filter((entry) => entry.type === "message");
    expect(rows.filter((entry) => entry.message?.role === "user")).toEqual([]);
    expect(assistantTexts()).toEqual([expect.stringContaining("adapter exited")]);
    expect(assistantTexts().join("\n")).not.toContain("pong");
  });

  it("marks the row of a refused message, and no other", async () => {
    state.acp = { backend: "arc", agent: "claude", mode: "persistent", state: "idle", lastActivityAt: 0 };
    const key = "agent:claude:acp:11111111-2222-3333-4444-555555555555";
    await send("acp-reply-5", key);
    state.refused = true;
    await send("acp-reply-6", key);
    const marks = fs
      .readFileSync(state.transcriptPath, "utf-8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { message?: Record<string, unknown> })
      .filter((entry) => entry.message?.role === "assistant")
      .map((entry) => entry.message?.playerOneHarnessRefusal);
    expect(marks).toEqual([undefined, true]);
  });

  it("writes no blocks for a session that is not a harness's, whose run writes its own", async () => {
    await send("acp-reply-2", "agent:main:main");
    expect(assistantTexts()).toEqual([]);
  });
});
